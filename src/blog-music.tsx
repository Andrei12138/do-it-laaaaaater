import { resumeMusic, useUpdateActivity } from './pwa'
import { useDialog } from './dialog'
import { Listening, ListeningOptions, Sleeve, nextIndex, useListening, useLyricBrowse, useQueue } from './listening'
import { BlogAmbientBackdrop } from './components/blog/BlogAmbientBackdrop'
import { accentRoles } from './blog-ambient'
import { playbackEngine, seekGesture, type Playback } from './music-playback'
import { loadLyrics } from './blog-api'
import {
  lazy,
  Suspense,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { errorMessage } from './api-error'
import {
  AUDIO_ANALYSER_FFT_SIZE,
  AUDIO_ANALYSER_MAX_DB,
  AUDIO_ANALYSER_MIN_DB,
  AUDIO_ANALYSER_SMOOTHING,
  AudioFrameAnalyzer,
  DEFAULT_AMBIENT_PALETTE,
  extractCoverPalette,
  getAmbientEffectMeta,
  normalizeTrackVisualConfig,
  readAmbientMode,
  saveAmbientMode,
  trackVisualConfigEquals,
  type AudioAnalysisFrame,
  type BlogAmbientEffectId,
  type BlogAmbientMode,
  type BlogAmbientPalette
} from './blog-ambient'
import './blog-ambient.css'
import { fetchBlogMusicTracks, updateBlogMusicTrack } from './blog-api'
import type { BlogMusicTrack, BlogPostMusic, BlogTrackVisualConfig } from './blog-types'
import { AppIcon } from './components/AppIcon'
import { showToast } from './components/Toast'

export type {
  AudioAnalysisFrame,
  BlogAmbientEffectId,
  BlogAmbientMode,
  BlogAmbientPalette,
  BlogTrackVisualConfig
} from './blog-ambient'

/** Lightweight compatibility view of the current {@link AudioAnalysisFrame}. */
export interface AudioEnergy {
  bass: number
  mid: number
  level: number
}

export interface LrcLine {
  time: number
  text: string
}

export interface BlogMusicProgressValue {
  buffered: [number, number][]
  lyrics: ReturnType<typeof parseLrc>
  source: string
  currentTime: number
  duration: number
  currentLyricLine: string
}

export interface BlogMusicActionsContextValue {
  playback: Playback
  tracks: BlogMusicTrack[]
  loading: boolean
  currentTrack: BlogPostMusic | null
  isPlaying: boolean
  muted: boolean
  volume: number
  setVolume: (vol: number) => void
  ambientMode: BlogAmbientMode
  setAmbientMode: (mode: BlogAmbientMode) => void
  palette: BlogAmbientPalette | null
  getAudioEnergy: () => AudioEnergy
  /** Zero-allocation DSP frame (same object every call — read synchronously per RAF). */
  getAudioFrame: (frameTime?: number) => AudioAnalysisFrame
  immersionOpen: boolean
  openImmersion: () => void
  closeImmersion: () => void
  refreshTracks: () => Promise<void>
  playTrack: (track: BlogPostMusic) => void
  togglePlay: () => void
  toggleMute: () => void
  nextTrack: () => void
  prevTrack: () => void
  seekTo: (seconds: number) => void
  openDrawer: () => void
  openManager: () => void
  /** Effective visual tuning of the loaded track (live tuner preview overrides the saved config). */
  activeVisualConfig: BlogTrackVisualConfig
  /** Live preview while the owner drags tuner sliders; `null` reverts to the track's saved config. */
  setLiveVisualConfig: (next: BlogTrackVisualConfig | null) => void
  tunerOpen: boolean
  /** Owner only: selects (and plays) `trackId` if given, then opens the floating live tuner. */
  openTuner: (trackId?: string) => void
  closeTuner: () => void
  /** Owner upload draft live preview session (zero-wait local blob: or R2 audio + 60fps shader preview). */
  draftPreviewActive: boolean
  startDraftPreview: (draft: {
    audioUrl: string
    title: string
    artist: string
    coverUrl?: string | null
    visualConfig: BlogTrackVisualConfig
  }) => void
  updateDraftPreview: (
    patch: Partial<{
      audioUrl: string
      title: string
      artist: string
      coverUrl: string | null
      visualConfig: BlogTrackVisualConfig
    }>
  ) => void
  stopDraftPreview: () => void
}

export type BlogMusicStableValue = BlogMusicActionsContextValue

export interface BlogMusicContextValue
  extends BlogMusicActionsContextValue,
    BlogMusicProgressValue {}

const DEFAULT_MUSIC_PROGRESS: BlogMusicProgressValue = {
  currentTime: 0,
  duration: 0,
  buffered: [], lyrics: [], source: '',
  currentLyricLine: ''
}

const BLOG_VOLUME_STORAGE_KEY = 'do-it-laaaaaater.blog.volume.v1'
const DEFAULT_BLOG_VOLUME = 0.85

export const MusicCardContext = createContext<{
  id?: string | null, url?: string, playing: boolean, play: (track: BlogPostMusic) => void, toggle: () => void
} | null>(null)
export const BlogMusicContext = createContext<BlogMusicActionsContextValue | null>(null)
export const BlogMusicProgressContext =
  createContext<BlogMusicProgressValue>(DEFAULT_MUSIC_PROGRESS)

const LRC_TIMESTAMP_GLOBAL_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const LRC_TIMESTAMP_STRIP_RE = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g

export function parseLrc(lrcText: string): Array<{ time: number; text: string }> {
  if (!lrcText || typeof lrcText !== 'string') return []

  const offset = Number(lrcText.match(/\[offset:\s*([+-]?\d+)\]/i)?.[1] ?? 0)
  const normalized = lrcText.replace(/\[offset:\s*[+-]?\d+\]/gi, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const entries: Array<{ time: number; text: string }> = []

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim()
    if (!trimmedLine) continue

    const timestamps: number[] = []
    LRC_TIMESTAMP_GLOBAL_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LRC_TIMESTAMP_GLOBAL_RE.exec(trimmedLine)) !== null) {
      const minutes = Number(match[1])
      const seconds = Number(match[2])
      const fracPart = match[3] ? Number(`0.${match[3]}`) : 0
      if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || !Number.isFinite(fracPart)) {
        continue
      }
      const totalSeconds = Math.round((minutes * 60 + seconds + fracPart) * 1000) / 1000
      if (totalSeconds >= 0) {
        timestamps.push(totalSeconds)
      }
    }

    if (timestamps.length === 0) continue

    const lyricText = trimmedLine.replace(LRC_TIMESTAMP_STRIP_RE, '').trim()
    if (!lyricText) continue

    for (const time of timestamps) {
      entries.push({ time: Math.max(0, Math.round(time * 1000 - offset) / 1000), text: lyricText })
    }
  }

  entries.sort((a, b) => a.time - b.time)
  return entries
}

export function useBlogMusicProgress(): BlogMusicProgressValue {
  return useContext(BlogMusicProgressContext)
}

function lyricAt(parsedLyrics: ReturnType<typeof parseLrc>, targetTime: number) {
  if (parsedLyrics.length === 0) return -1
  let lo = 0
  let hi = parsedLyrics.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (parsedLyrics[mid].time <= targetTime) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

export function MusicSeekBar(props: { duration: number; onSeek: (seconds: number) => void; label: string }) {
  const progress = useBlogMusicProgress()
  return <SeekInput key={progress.source} {...props} progress={progress} />
}

function SeekInput({ duration, onSeek, label, progress }: {
  duration: number
  onSeek: (seconds: number) => void
  label: string
  progress: BlogMusicProgressValue
}) {
  const [gesture] = useState(seekGesture)
  const [preview, setPreview] = useState<number | null>(null)
  const value = Math.min(duration, preview ?? progress.currentTime)
  const percent = (time: number) => duration > 0 ? Math.min(100, 100 * time / duration) + '%' : '0%'
  const line = preview === null ? '' : progress.lyrics[lyricAt(progress.lyrics, preview)]?.text
  return (
    <span className="music-seek">
      <span className="music-seek-track" aria-hidden="true">
        {progress.buffered.map(([start, end]) => (
          <i key={start} style={{ left: percent(start), width: percent(end - start) }} />
        ))}
        <b style={{ width: percent(value) }} />
      </span>
      <input type="range" min={0} max={duration || 1} step={0.1} disabled={duration <= 0}
        aria-label={label} aria-valuetext={formatAudioTime(value)} value={value}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return
          gesture.start(event.pointerId)
          event.currentTarget.setPointerCapture(event.pointerId)
          setPreview(value)
        }}
        onChange={event => {
          const time = event.currentTarget.valueAsNumber
          if (gesture.dragging()) setPreview(time)
          else onSeek(time)
        }}
        onPointerUp={event => {
          if (!gesture.finish(event.pointerId)) return
          onSeek(event.currentTarget.valueAsNumber)
          setPreview(null)
        }}
        onLostPointerCapture={event => { if (gesture.finish(event.pointerId)) setPreview(null) }}
        onPointerCancel={event => { if (gesture.finish(event.pointerId)) setPreview(null) }}
      />
      {preview !== null && <output>{formatAudioTime(value)} {line}</output>}
    </span>
  )
}

export function useOptionalBlogMusicActions(): BlogMusicActionsContextValue | null {
  return useContext(BlogMusicContext)
}

export function useBlogMusicActions(): BlogMusicActionsContextValue {
  const ctx = useContext(BlogMusicContext)
  if (!ctx) {
    throw new Error('useBlogMusicActions must be used within a BlogMusicProvider')
  }
  return ctx
}

export function useOptionalBlogMusic(): BlogMusicContextValue | null {
  const stable = useContext(BlogMusicContext)
  const progress = useContext(BlogMusicProgressContext)
  return useMemo(() => (stable ? { ...stable, ...progress } : null), [stable, progress])
}

export function useBlogMusic(): BlogMusicContextValue {
  const stable = useContext(BlogMusicContext)
  const progress = useContext(BlogMusicProgressContext)
  if (!stable) {
    throw new Error('useBlogMusic must be used within a BlogMusicProvider')
  }
  return useMemo(() => ({ ...stable, ...progress }), [stable, progress])
}

function readInitialVolume(): number {
  try {
    const raw = globalThis.localStorage?.getItem(BLOG_VOLUME_STORAGE_KEY)
    if (raw !== null && raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
        return Math.round(parsed * 100) / 100
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return DEFAULT_BLOG_VOLUME
}

function persistVolume(vol: number): void {
  try {
    globalThis.localStorage?.setItem(BLOG_VOLUME_STORAGE_KEY, String(vol))
  } catch {
    // Ignore storage write errors.
  }
}

export function getErrorMessage(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (err instanceof Error && err.message) return errorMessage(err)
  return fallback
}

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function createInitialMusicPicker() {
  // StrictMode may repeat the initializer or updater for the same provider.
  let sample: number | undefined
  return (tracks: BlogMusicTrack[]) => {
    if (!tracks.length) return null
    const id = resumeMusic()?.track
    const restored = id && tracks.find(item => item.id === id)
    if (restored) return trackToPostMusic(restored)
    sample ??= Math.random()
    return trackToPostMusic(tracks[Math.floor(sample * tracks.length)])
  }
}

function trackToPostMusic(track: BlogMusicTrack): BlogPostMusic {
  return {
    trackId: track.id,
    title: track.title,
    artist: track.artist || '',
    coverUrl: track.coverUrl,
    audioUrl: track.audioUrl,
    lrc: track.lrcText || undefined,
    visualConfig: track.visualConfig ?? null
  }
}

function readCurrentBlogTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const rootTheme = document.querySelector<HTMLElement>('.blog-root')?.getAttribute('data-blog-theme')
    if (rootTheme === 'dark' || rootTheme === 'light') return rootTheme
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage.getItem('do-it-laaaaaater.blog.theme.v1')
      if (stored === 'dark') return 'dark'
      if (stored === 'light') return 'light'
    } catch {
      // Ignore storage access errors.
    }
    try {
      if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark'
    } catch {
      // Ignore matchMedia errors.
    }
  }
  return 'light'
}

function useSyncedBlogTheme(active: boolean): 'light' | 'dark' {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => readCurrentBlogTheme())

  useEffect(() => {
    if (!active || typeof document === 'undefined') return
    const sync = () => setTheme(readCurrentBlogTheme())
    sync()

    const rootEl = document.querySelector<HTMLElement>('.blog-root')
    if (!rootEl || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(rootEl, { attributes: true, attributeFilter: ['data-blog-theme'] })
    return () => observer.disconnect()
  }, [active])

  return theme
}

interface BlogMusicImmersionModalProps {
  open: boolean
  managerOpen: boolean
  isOwner: boolean
  track: BlogPostMusic
  tracks: BlogMusicTrack[]
  isPlaying: boolean
  muted: boolean
  volume: number
  currentTime: number
  effectiveDuration: number
  parsedLyrics: LrcLine[]
  activeLyricIndex: number
  ambientMode: BlogAmbientMode
  palette: BlogAmbientPalette | null
  onClose: () => void
  onSetAmbientMode: (mode: BlogAmbientMode) => void
  onTogglePlay: () => void
  onPrev: () => void
  onNext: () => void
  onSeek: (seconds: number) => void
  onSetVolume: (vol: number) => void
  onToggleMute: () => void
  onPlayTrack: (track: BlogMusicTrack) => void
  onOpenManager: () => void
}

type AnalyserByteArray = Parameters<AnalyserNode['getByteFrequencyData']>[0]

function isSameOriginAudioUrl(rawUrl: string): boolean {
  const cleaned = rawUrl.trim()
  if (!cleaned || typeof window === 'undefined') return false
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return true
  if (cleaned.startsWith('blob:') || cleaned.startsWith('data:')) return true
  try {
    const parsed = new URL(cleaned, window.location.origin)
    return parsed.origin === window.location.origin
  } catch {
    return false
  }
}

const AMBIENT_MODE_OPTIONS: ReadonlyArray<{ mode: BlogAmbientMode; label: string }> = [
  { mode: 'active', label: '动态特效' },
  { mode: 'minimal', label: '纯白极简' }
]

function BlogMusicImmersionModal({
  open,
  managerOpen,
  isOwner,
  track,
  tracks,
  isPlaying,
  muted,
  volume,
  currentTime,
  effectiveDuration,
  parsedLyrics,
  activeLyricIndex,
  ambientMode,
  palette,
  onClose,
  onSetAmbientMode,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onSetVolume,
  onToggleMute,
  onPlayTrack,
  onOpenManager
}: BlogMusicImmersionModalProps) {
  const browse = useLyricBrowse(track.audioUrl)
  const [cover, setCover] = useState(true)
  const { getAudioFrame, activeVisualConfig } = useBlogMusicActions()
  const [showPlaylist, setShowPlaylist] = useState(false)
  const queue = useQueue(showPlaylist ? tracks : [])
  const lrcScrollRef = useRef<HTMLDivElement | null>(null)
  const activeLineRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) {
      setShowPlaylist(false)
    }
  }, [open])

  const dialog = useDialog(onClose)
  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (managerOpen) return
      if (event.key === ' ' || event.code === 'Space') {
        const target = event.target as HTMLElement | null
        const tag = target?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') {
          return
        }
        event.preventDefault()
        onTogglePlay()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, managerOpen, onClose, onTogglePlay])

  // Keep active lyric centered inside .blog-immersion-lrc
  useEffect(() => {
    if (!open || showPlaylist || browse.paused) return
    const container = lrcScrollRef.current
    const activeEl = activeLineRef.current
    if (!container || !activeEl) return

    const targetTop =
      activeEl.offsetTop - container.clientHeight / 2 + activeEl.clientHeight / 2
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: reducedMotion ? 'auto' : 'smooth'
    })
  }, [open, showPlaylist, browse.paused, cover, activeLyricIndex, track.audioUrl])

  if (!open || typeof document === 'undefined') return null

  const effectivePalette = palette ?? DEFAULT_AMBIENT_PALETTE
  const matchedLibraryTrack = tracks.find(
    (item) => (track.trackId && item.id === track.trackId) || item.audioUrl === track.audioUrl
  )
  const albumLabel = matchedLibraryTrack?.album?.trim() || ''

  const stageStyle = {
    ...accentRoles(effectivePalette, true),
    '--immersion-glow-a': effectivePalette.glowA,
    '--immersion-glow-b': effectivePalette.glowB,
    '--immersion-glow-c': effectivePalette.glowC
  } as CSSProperties

  const bgImageStyle: CSSProperties | undefined = track.coverUrl
    ? { backgroundImage: `url("${track.coverUrl.replace(/"/g, '\\"')}")` }
    : undefined

  const displayVol = muted ? 0 : volume
  const volPercent = Math.round(displayVol * 100)

  return createPortal(
    <div
      className={`blog-immersion-stage${isPlaying ? ' is-playing' : ''}`}
      style={stageStyle}
      ref={dialog} role="dialog"
      aria-modal="true"
      aria-label="全屏沉浸音乐舞台"
    >
      {/* Dynamic Blurred Rotating Cover Wallpaper */}
      <div className="blog-immersion-bg" aria-hidden="true">
        <div className="blog-immersion-bg-layer blog-immersion-bg-a" style={bgImageStyle} />
        <div className="blog-immersion-bg-layer blog-immersion-bg-b" style={bgImageStyle} />
        <BlogAmbientBackdrop immersive mode={ambientMode} active={isPlaying} darkMode palette={palette} getAudioFrame={getAudioFrame} visualConfig={activeVisualConfig} />
        <div className="blog-immersion-bg-scrim" />
      </div>

      {/* Top Bar: Ambient Mode Switcher Pills + Close */}
      <header className="blog-immersion-topbar">
        <div className="blog-immersion-mode-pills" role="group" aria-label="背景氛围模式">
          {AMBIENT_MODE_OPTIONS.map((opt) => (
            <button
              key={opt.mode}
              type="button"
              className={`blog-immersion-mode-pill${ambientMode === opt.mode ? ' is-active' : ''}`}
              aria-pressed={ambientMode === opt.mode}
              onClick={() => onSetAmbientMode(opt.mode)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <ListeningOptions />
        <div className="blog-immersion-top-actions">
          {isOwner && (
            <button
              type="button"
              className="blog-immersion-close-btn"
              onClick={onOpenManager}
              title="管理歌单"
            >
              <AppIcon name="settings" size={14} />
              <span>管理歌单</span>
            </button>
          )}
          <button
            type="button"
            className="blog-immersion-close-btn"
            onClick={onClose}
            aria-label="关闭全屏歌词"
          >
            <span className="blog-immersion-esc-kbd">Esc</span>
            <AppIcon name="close" size={15} />
          </button>
        </div>
      </header>

      {/* Main 2-Column Stage: Floating Album Art (Left) + Large Scrolling LRC (Right) */}
      <button className="stage-view" onClick={() => { setCover(!cover); setShowPlaylist(false) }}>{cover ? '查看歌词' : '查看封面'}</button>
      <div className="blog-immersion-main" data-cover={cover && !showPlaylist}>
        <div className="blog-immersion-art-col">
          <div className={`blog-immersion-artwork${isPlaying ? ' is-playing' : ''}`}>
            {track.coverUrl ? (
              <Sleeve src={track.coverUrl} title={track.title} />
            ) : (
              <AppIcon name="music" size={64} />
            )}
          </div>

          <div className="blog-immersion-track-info">
            <h2 className="blog-immersion-title" title={track.title}>
              {track.title}
            </h2>
            <p className="blog-immersion-artist">
              {track.artist || '未知歌手'}
              {albumLabel ? ` · ${albumLabel}` : ''}
            </p>
          </div>
        </div>

        <div className="blog-immersion-lyrics-col">
          {showPlaylist && tracks.length > 0 ? (
            <div className="blog-immersion-playlist-panel" aria-label="播放列表">
              <div className="blog-immersion-playlist-head">
                <span>播放列表（{tracks.length} 首）</span>
                <button
                  type="button"
                  className="blog-immersion-mode-pill"
                  onClick={() => setShowPlaylist(false)}
                >
                  返回歌词
                </button>
              </div>
              {queue.tools}
              {queue.list.map((item, idx) => {
                const active =
                  track.trackId === item.id || track.audioUrl === item.audioUrl
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`blog-immersion-playlist-item${active ? ' is-active' : ''}`}
                    onClick={() => {
                      if (active) onTogglePlay()
                      else onPlayTrack(item)
                    }}
                  >
                    <span
                      style={{
                        width: 24,
                        fontFamily: 'var(--blog-font-mono, monospace)',
                        fontSize: 12,
                        opacity: 0.72
                      }}
                    >
                      {active && isPlaying ? '♪' : String(idx + 1).padStart(2, '0')}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {item.title}
                    </span>
                    <span
                      style={{
                        maxWidth: 160,
                        fontSize: 12.5,
                        opacity: 0.68,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {item.artist || '未知歌手'}
                    </span>
                    {item.durationSec ? (
                      <span
                        style={{
                          fontFamily: 'var(--blog-font-mono, monospace)',
                          fontSize: 11.5,
                          opacity: 0.65
                        }}
                      >
                        {formatAudioTime(item.durationSec)}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          ) : (
            <div {...browse.events} ref={lrcScrollRef} className="blog-immersion-lrc" aria-live="off" aria-label="沉浸式同步歌词">
              {parsedLyrics.length === 0 ? (
                <div className="blog-immersion-lrc-empty">
                  <AppIcon name="music" size={28} />
                  <span>{track.title} · {track.artist || albumLabel || "纯音乐"}</span>
                </div>
              ) : (
                parsedLyrics.map((line, idx) => {
                  const isActive = idx === activeLyricIndex
                  const distance =
                    activeLyricIndex >= 0 ? Math.abs(idx - activeLyricIndex) : idx + 1
                  const tierClass = isActive
                    ? 'is-active'
                    : distance <= 2
                      ? 'is-near'
                      : 'is-far'

                  return (
                    <button
                      key={`${line.time}-${idx}`}
                      ref={isActive ? activeLineRef : null}
                      type="button"
                      className={`blog-immersion-lrc-line ${tierClass}`}
                      onClick={() => {
                        onSeek(line.time)
                        if (!isPlaying) onTogglePlay()
                      }}
                    >
                      {line.text}
                    </button>
                  )
                })
              )}
            </div>
          )}
          {!showPlaylist && browse.button}
        </div>
      </div>

      {/* Bottom Frosted Glass Transport Bar */}
      <footer className="blog-immersion-bottombar">
        <div className="blog-immersion-scrubber-row">
          <span className="blog-immersion-time">{formatAudioTime(currentTime)}</span>
          <MusicSeekBar duration={effectiveDuration} onSeek={onSeek} label="播放进度" />
          <span className="blog-immersion-time is-end">{formatAudioTime(effectiveDuration)}</span>
        </div>

        <div className="blog-immersion-controls-row">
          <div className="blog-volume-row blog-immersion-vol-wrap">
            <button
              type="button"
              className="blog-volume-mute-btn"
              onClick={onToggleMute}
              title={muted || volume === 0 ? '取消静音' : '静音'}
              aria-label={muted || volume === 0 ? '取消静音' : '静音'}
            >
              <AppIcon name={muted || volume === 0 ? 'volumeOff' : 'volume'} size={16} />
            </button>
            <input
              type="range"
              className="blog-volume-slider"
              min={0}
              max={1}
              step={0.01}
              value={displayVol}
              style={{ '--vol-pct': `${volPercent}%` } as CSSProperties}
              onChange={(e) => onSetVolume(Number(e.target.value))}
              aria-label="音量调节"
            />
          </div>

          <div className="blog-immersion-transport">
            <button
              type="button"
              className="blog-immersion-ctrl-btn"
              onClick={onPrev}
              title="上一首"
              aria-label="上一首"
            >
              <AppIcon name="skipBack" size={18} />
            </button>
            <button
              type="button"
              className="blog-immersion-play-btn"
              onClick={onTogglePlay}
              title={isPlaying ? '暂停' : '播放'}
              aria-label={isPlaying ? '暂停' : '播放'}
            >
              <AppIcon name={isPlaying ? 'pause' : 'play'} size={20} />
            </button>
            <button
              type="button"
              className="blog-immersion-ctrl-btn"
              onClick={onNext}
              title="下一首"
              aria-label="下一首"
            >
              <AppIcon name="skipForward" size={18} />
            </button>
          </div>

          <div className="blog-immersion-right-tools">
            {tracks.length > 0 && (
              <button
                type="button"
                className={`blog-immersion-playlist-btn${showPlaylist ? ' is-active' : ''}`}
                aria-pressed={showPlaylist}
                onClick={() => setShowPlaylist((prev) => !prev)}
              >
                <AppIcon name="list" size={14} />
                <span>歌单 {tracks.length}</span>
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>,
    document.body
  )
}

const BlogMusicManagerModal = lazy(() => import('./MusicTools').then(m => ({ default: m.BlogMusicManagerModal })))
const BlogVisualTunerPanel = lazy(() => import('./MusicTools').then(m => ({ default: m.BlogVisualTunerPanel })))

interface DraftPreviewState {
  audioUrl: string
  title: string
  artist: string
  coverUrl: string | null
  visualConfig: BlogTrackVisualConfig
}

interface DraftPreviewSnapshot {
  prevTrack: BlogPostMusic | null
  prevTime: number
  prevWasPlaying: boolean
  prevAmbientMode: BlogAmbientMode
}

export function BlogMusicProvider({
  isOwner,
  hasBottomBar = false,
  desktopRailActive = false,
  initialTracks,
  deferInitialFetch = false,
  children
}: {
  isOwner: boolean
  hasBottomBar?: boolean
  desktopRailActive?: boolean
  initialTracks?: BlogMusicTrack[]
  deferInitialFetch?: boolean
  children: ReactNode
}) {
  const [tracks, setTracks] = useState<BlogMusicTrack[]>(() =>
    Array.isArray(initialTracks) ? initialTracks : []
  )
  const [loading, setLoading] = useState<boolean>(() => !Array.isArray(initialTracks))
  const [initialMusic] = useState(createInitialMusicPicker)
  const [currentTrack, setCurrentTrack] = useState<BlogPostMusic | null>(() => initialMusic(tracks))
  const [playback, setPlayback] = useState<Playback>({ state: 'idle' })
  const [engine] = useState(() => playbackEngine(setPlayback))
  const isPlaying = playback.state === 'playing' || playback.state === 'buffering'
  const [buffered, setBuffered] = useState<[number, number][]>([])
  const updateBuffer = (el: HTMLAudioElement) => {
    const ranges = el.buffered
    setBuffered(Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]))
  }
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [muted, setMuted] = useState(false)
  const [volume, setVolumeState] = useState<number>(() => readInitialVolume())
  const [ambientMode, setAmbientModeState] = useState<BlogAmbientMode>(() => readAmbientMode())
  const [palette, setPalette] = useState<BlogAmbientPalette | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [immersionOpen, setImmersionOpen] = useState(false)
  const listening = useListening(immersionOpen)
  const queue = useQueue(drawerOpen ? tracks : [])
  const browse = useLyricBrowse(currentTrack?.audioUrl)
  const [managerOpen, setManagerOpen] = useState(false)
  const [tunerOpen, setTunerOpen] = useState(false)
  const [liveVisualConfig, setLiveVisualConfigState] = useState<BlogTrackVisualConfig | null>(null)
  const [savingVisualConfig, setSavingVisualConfig] = useState(false)
  const [draftPreview, setDraftPreview] = useState<DraftPreviewState | null>(null)

  const draftPreviewRef = useRef<DraftPreviewState | null>(null)
  draftPreviewRef.current = draftPreview
  const draftSnapshotRef = useRef<DraftPreviewSnapshot | null>(null)
  const pendingRestoreTimeRef = useRef<number | null>(null)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null)
  const freqDataRef = useRef<AnalyserByteArray | null>(null)
  const timeDataRef = useRef<AnalyserByteArray | null>(null)
  const frameAnalyzerRef = useRef<AudioFrameAnalyzer | null>(null)
  const lastFrameAtRef = useRef(0)
  const lastRafTimeRef = useRef<number | undefined>(undefined)
  const corsBlockedUrlsRef = useRef<Set<string>>(new Set())
  const audioGraphFailedRef = useRef(false)
  const lrcBoxRef = useRef<HTMLDivElement | null>(null)
  const activeLrcLineRef = useRef<HTMLButtonElement | null>(null)
  const userInitiatedRef = useRef(false)
  const hydratedInitialRef = useRef<boolean>(Array.isArray(initialTracks))
  const manualRefreshCountRef = useRef(0)
  const durationRef = useRef(0)
  durationRef.current = duration
  const lastNonZeroVolumeRef = useRef<number>(volume > 0 ? volume : DEFAULT_BLOG_VOLUME)

  // Per-track visual tuning: library config wins over a (possibly stale) post-card snapshot;
  // the owner's live tuner preview overrides both until the track changes.
  const currentLibraryTrack = useMemo(() => {
    if (!currentTrack) return null
    return (
      tracks.find(
        (item) =>
          (currentTrack.trackId && item.id === currentTrack.trackId) ||
          item.audioUrl === currentTrack.audioUrl
      ) ?? null
    )
  }, [currentTrack, tracks])
  const savedVisualConfig = useMemo(
    () => normalizeTrackVisualConfig(currentLibraryTrack?.visualConfig ?? currentTrack?.visualConfig ?? null),
    [currentLibraryTrack?.visualConfig, currentTrack?.visualConfig]
  )
  const draftPreviewActive = Boolean(draftPreview)
  const activeVisualConfig = draftPreview
    ? draftPreview.visualConfig
    : liveVisualConfig ?? savedVisualConfig
  // Read by getAudioFrame() every analysis frame → DSP gains apply on the very next RAF
  const visualConfigRef = useRef<BlogTrackVisualConfig>(activeVisualConfig)
  visualConfigRef.current = activeVisualConfig

  useUpdateActivity('playing', isPlaying)
  const restore = useRef(resumeMusic())
  const currentTrackKey = currentTrack ? currentTrack.trackId || currentTrack.audioUrl : ''
  useEffect(() => {
    setLiveVisualConfigState(null)
  }, [currentTrackKey])

  const setLiveVisualConfig = useCallback((next: BlogTrackVisualConfig | null) => {
    setLiveVisualConfigState(next ? normalizeTrackVisualConfig(next) : null)
  }, [])

  useEffect(() => {
    return () => {
      const ctx = audioCtxRef.current
      audioCtxRef.current = null
      analyserRef.current = null
      sourceNodeRef.current = null
      freqDataRef.current = null
      timeDataRef.current = null
      if (ctx && ctx.state !== 'closed') {
        void ctx.close().catch(() => {
          // Ignore AudioContext close errors on unmount.
        })
      }
    }
  }, [])

  /** Must be invoked synchronously inside user gestures (play / track click) for autoplay policies. */
  const resumeAudioContext = useCallback(() => {
    const ctx = audioCtxRef.current
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {
        // Audio playback itself must never fail if WebAudio resume is blocked.
      })
    }
  }, [])

  // Browsers may (re)suspend the context (autoplay policy, iOS interruptions, device switches):
  // resume on the next genuine user gesture while music is playing so analysis never silently dies.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onGesture = () => {
      const ctx = audioCtxRef.current
      const audio = audioRef.current
      if (ctx && ctx.state === 'suspended' && audio && !audio.paused) {
        void ctx.resume().catch(() => {
          // Ignore resume rejections; the next gesture retries.
        })
      }
    }
    document.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
    document.addEventListener('keydown', onGesture, { capture: true })
    return () => {
      document.removeEventListener('pointerdown', onGesture, { capture: true })
      document.removeEventListener('keydown', onGesture, { capture: true })
    }
  }, [])

  const ensureAudioAnalyser = useCallback(() => {
    const audio = audioRef.current
    if (!audio || audioGraphFailedRef.current || typeof window === 'undefined') return

    if (audioCtxRef.current) {
      resumeAudioContext()
      return
    }
    if (sourceNodeRef.current) return

    const activeSrc = audio.currentSrc || audio.getAttribute('src') || audio.src || ''
    if (!activeSrc) return

    // A MediaElementSource fed by a non-CORS cross-origin response outputs pure silence
    // (tainted media) — only build the graph once the element is provably capturable.
    const canCapture = isSameOriginAudioUrl(activeSrc) || audio.crossOrigin === 'anonymous'
    if (!canCapture) return

    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtxCtor) return

      const ctx = new AudioCtxCtor()
      const analyser = ctx.createAnalyser()
      // 2048-point FFT (~21.5 Hz bins @ 44.1 kHz) — enough resolution for real kick / bass /
      // vocal / cymbal separation (the old 128-point FFT lumped 0–1.7 kHz into "bass").
      analyser.fftSize = AUDIO_ANALYSER_FFT_SIZE
      analyser.smoothingTimeConstant = AUDIO_ANALYSER_SMOOTHING
      analyser.maxDecibels = AUDIO_ANALYSER_MAX_DB
      analyser.minDecibels = AUDIO_ANALYSER_MIN_DB

      const source = ctx.createMediaElementSource(audio)
      source.connect(analyser)
      analyser.connect(ctx.destination)

      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {
          // Ignore suspended state errors; gesture listener retries.
        })
      }

      audioCtxRef.current = ctx
      analyserRef.current = analyser
      sourceNodeRef.current = source
      freqDataRef.current = new Uint8Array(analyser.frequencyBinCount) as AnalyserByteArray
      timeDataRef.current = new Uint8Array(analyser.fftSize) as AnalyserByteArray
      frameAnalyzerRef.current?.reset()
    } catch {
      audioGraphFailedRef.current = true
    }
  }, [resumeAudioContext])

  const getAudioFrame = useCallback((frameTime?: number): AudioAnalysisFrame => {
    const engine = frameAnalyzerRef.current ?? (frameAnalyzerRef.current = new AudioFrameAnalyzer())
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const last = lastFrameAtRef.current
    if (frameTime !== undefined && lastRafTimeRef.current === frameTime) return engine.frame
    if (frameTime === undefined && last > 0 && now - last < 4) return engine.frame
    const dt = last > 0 ? (now - last) / 1000 : 1 / 60
    lastFrameAtRef.current = now
    lastRafTimeRef.current = frameTime

    const audio = audioRef.current
    const ctx = audioCtxRef.current
    const analyser = analyserRef.current
    const freqData = freqDataRef.current
    const timeData = timeDataRef.current
    const sampleRate = ctx?.sampleRate ?? 48000
    const tuning = visualConfigRef.current

    if (
      !audio ||
      audio.paused ||
      audio.ended ||
      audio.muted ||
      audio.volume <= 0 ||
      !ctx ||
      ctx.state !== 'running' ||
      !analyser ||
      !freqData ||
      !timeData
    ) {
      return engine.process(null, null, sampleRate, dt, 1, tuning)
    }

    const activeSrc = audio.currentSrc || audio.getAttribute('src') || audio.src || ''
    if (!activeSrc || (!isSameOriginAudioUrl(activeSrc) && audio.crossOrigin !== 'anonymous')) {
      return engine.process(null, null, sampleRate, dt, 1, tuning)
    }

    try {
      analyser.getByteFrequencyData(freqData)
      analyser.getByteTimeDomainData(timeData)
      return engine.process(freqData, timeData, sampleRate, dt, audio.volume, tuning)
    } catch {
      return engine.process(null, null, sampleRate, dt, 1, tuning)
    }
  }, [])

  const getAudioEnergy = useCallback((): AudioEnergy => {
    const frame = getAudioFrame()
    return { bass: frame.bass, mid: frame.mid, level: frame.level }
  }, [getAudioFrame])

  const showFloatingUi =
    tracks.length > 0 ||
    currentTrack !== null ||
    draftPreviewActive ||
    drawerOpen ||
    immersionOpen ||
    managerOpen
  const blogTheme = useSyncedBlogTheme(showFloatingUi)

  // Extract WCAG-safe cover palette whenever active cover changes (draft preview overrides currentTrack)
  const activeCoverUrl = draftPreview ? draftPreview.coverUrl : currentTrack?.coverUrl || null
  useEffect(() => {
    const initialPalette = draftPreviewActive ? DEFAULT_AMBIENT_PALETTE : null
    if (!activeCoverUrl) {
      setPalette(initialPalette)
      return
    }
    let cancelled = false
    void extractCoverPalette(activeCoverUrl).then((extracted) => {
      if (!cancelled) {
        setPalette(extracted ?? initialPalette)
      }
    })
    return () => {
      cancelled = true
    }
  }, [activeCoverUrl, draftPreviewActive])

  // Sync audio.volume on mount and whenever volume changes
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume
    }
    if (volume > 0) {
      lastNonZeroVolumeRef.current = volume
    }
  }, [volume])

  const setVolume = useCallback((rawVol: number) => {
    const safe = Number.isFinite(rawVol) ? Math.max(0, Math.min(1, rawVol)) : DEFAULT_BLOG_VOLUME
    const rounded = Math.round(safe * 100) / 100
    setVolumeState(rounded)
    persistVolume(rounded)
    if (rounded > 0) {
      lastNonZeroVolumeRef.current = rounded
      setMuted(false)
      if (audioRef.current) {
        audioRef.current.volume = rounded
        audioRef.current.muted = false
      }
    } else if (audioRef.current) {
      audioRef.current.volume = 0
    }
  }, [])

  const setAmbientMode = useCallback((mode: BlogAmbientMode) => {
    setAmbientModeState(mode)
    saveAmbientMode(mode)
  }, [])

  const openImmersion = useCallback(() => {
    setDrawerOpen(false)
    setImmersionOpen(true)
  }, [])

  const closeImmersion = useCallback(() => {
    setImmersionOpen(false)
  }, [])

  const fetchAndApplyTracks = useCallback(async (isManual: boolean) => {
    if (isManual) {
      manualRefreshCountRef.current += 1
    }
    hydratedInitialRef.current = true
    try {
      const res = await fetchBlogMusicTracks()
      const nextTracks = Array.isArray(res.tracks) ? res.tracks : []
      setTracks(nextTracks)

      setCurrentTrack((prev) => {
        if (!prev) {
          return initialMusic(nextTracks)
        }
        if (prev.trackId) {
          const matched = nextTracks.find((item) => item.id === prev.trackId)
          if (matched) {
            return trackToPostMusic(matched)
          }
          if (audioRef.current) {
            audioRef.current.pause()
          }
          engine.transition('paused')
          return nextTracks.length > 0 ? trackToPostMusic(nextTracks[0]) : null
        }
        return prev
      })
    } catch {
      // Fail silently on background bootstrap so visitor pages never error out.
    } finally {
      setLoading(false)
    }
  }, [initialMusic, engine])

  const refreshTracks = useCallback(async () => {
    await fetchAndApplyTracks(true)
  }, [fetchAndApplyTracks])

  useEffect(() => {
    if (Array.isArray(initialTracks)) {
      if (manualRefreshCountRef.current === 0) {
        hydratedInitialRef.current = true
        setTracks(initialTracks)
        setCurrentTrack((prev) => {
          if (prev) return prev
          return initialMusic(initialTracks)
        })
        setLoading(false)
      }
      return
    }
    if (deferInitialFetch || hydratedInitialRef.current) {
      return
    }
    void fetchAndApplyTracks(false)
  }, [initialTracks, deferInitialFetch, fetchAndApplyTracks, initialMusic])

  // Enrich standalone Moment music card tracks with playlist LRC/cover if matching audioUrl or trackId
  const resolveTrackWithLibrary = useCallback(
    (incoming: BlogPostMusic): BlogPostMusic => {
      const match = tracks.find(
        (t) =>
          (incoming.trackId && t.id === incoming.trackId) || t.audioUrl === incoming.audioUrl
      )
      if (!match) return incoming
      return {
        trackId: incoming.trackId || match.id,
        title: incoming.title || match.title,
        artist: incoming.artist || match.artist,
        coverUrl: incoming.coverUrl ?? match.coverUrl,
        audioUrl: incoming.audioUrl || match.audioUrl,
        lrc: incoming.lrc || match.lrcText || undefined,
        visualConfig: match.visualConfig ?? incoming.visualConfig ?? null
      }
    },
    [tracks]
  )

  const applyAudioElementSrc = useCallback(
    (targetUrl: string) => {
      const audio = audioRef.current
      if (!audio) return
      if (targetUrl.startsWith('blob:') || targetUrl.startsWith('data:')) {
        audio.removeAttribute('crossorigin')
      } else if (corsBlockedUrlsRef.current.has(targetUrl) && !sourceNodeRef.current) {
        audio.removeAttribute('crossorigin')
      } else {
        audio.crossOrigin = 'anonymous'
      }
      engine.source()
      setBuffered([])
      audio.src = targetUrl
      frameAnalyzerRef.current?.reset()
      lastFrameAtRef.current = 0
      lastRafTimeRef.current = undefined
      audio.muted = muted
      audio.volume = volume
      audio.load()
    },
    [muted, volume]
  )

  const startDraftPreview = useCallback(
    (draft: {
      audioUrl: string
      title: string
      artist: string
      coverUrl?: string | null
      visualConfig: BlogTrackVisualConfig
    }) => {
      if (!draft.audioUrl) return
      userInitiatedRef.current = true
      resumeAudioContext()
      const audio = audioRef.current

      if (!draftPreviewRef.current) {
        draftSnapshotRef.current = {
          prevTrack: currentTrack,
          prevTime: audio ? audio.currentTime : currentTime,
          prevWasPlaying: audio ? !audio.paused && !audio.ended : isPlaying,
          prevAmbientMode: ambientMode
        }
      }

      if (tunerOpen) {
        setTunerOpen(false)
      }
      if (ambientMode === 'minimal') {
        setAmbientMode('active')
      }

      const normalizedConfig = normalizeTrackVisualConfig(draft.visualConfig)
      const nextState: DraftPreviewState = {
        audioUrl: draft.audioUrl,
        title: draft.title,
        artist: draft.artist,
        coverUrl: draft.coverUrl ?? null,
        visualConfig: normalizedConfig
      }
      visualConfigRef.current = normalizedConfig
      draftPreviewRef.current = nextState
      setDraftPreview(nextState)

      if (audio) {
        const currentAttrSrc = audio.getAttribute('src') || ''
        if (currentAttrSrc !== draft.audioUrl) {
          pendingRestoreTimeRef.current = null
          applyAudioElementSrc(draft.audioUrl)
          setCurrentTime(0)
          setDuration(0)
        }
        ensureAudioAnalyser()
        void engine.play(audio)
      }
    },
    [
      ambientMode,
      applyAudioElementSrc,
      currentTime,
      currentTrack,
      ensureAudioAnalyser,
      isPlaying,
      resumeAudioContext,
      setAmbientMode,
      tunerOpen
    ]
  )

  const updateDraftPreview = useCallback(
    (
      patch: Partial<{
        audioUrl: string
        title: string
        artist: string
        coverUrl: string | null
        visualConfig: BlogTrackVisualConfig
      }>
    ) => {
      const prev = draftPreviewRef.current
      if (!prev) return

      const nextVisual = patch.visualConfig
        ? normalizeTrackVisualConfig(patch.visualConfig)
        : prev.visualConfig
      const nextAudioUrl = patch.audioUrl !== undefined ? patch.audioUrl : prev.audioUrl
      const nextTitle = patch.title !== undefined ? patch.title : prev.title
      const nextArtist = patch.artist !== undefined ? patch.artist : prev.artist
      const nextCoverUrl = patch.coverUrl !== undefined ? patch.coverUrl : prev.coverUrl

      if (
        nextAudioUrl === prev.audioUrl &&
        nextTitle === prev.title &&
        nextArtist === prev.artist &&
        nextCoverUrl === prev.coverUrl &&
        trackVisualConfigEquals(nextVisual, prev.visualConfig)
      ) {
        return
      }

      const nextState: DraftPreviewState = {
        audioUrl: nextAudioUrl,
        title: nextTitle,
        artist: nextArtist,
        coverUrl: nextCoverUrl,
        visualConfig: nextVisual
      }
      visualConfigRef.current = nextVisual
      draftPreviewRef.current = nextState
      setDraftPreview(nextState)

      // Only reload <audio> when audioUrl actually changed — slider drags & effect switches run 100% hiccup-free!
      if (nextAudioUrl && nextAudioUrl !== prev.audioUrl && audioRef.current) {
        pendingRestoreTimeRef.current = null
        applyAudioElementSrc(nextAudioUrl)
        setCurrentTime(0)
        setDuration(0)
        ensureAudioAnalyser()
        void engine.play(audioRef.current)
      }
    },
    [applyAudioElementSrc, ensureAudioAnalyser]
  )

  const stopDraftPreview = useCallback(
    () => {
      if (!draftPreviewRef.current) return
      const snap = draftSnapshotRef.current
      draftSnapshotRef.current = null
      draftPreviewRef.current = null
      setDraftPreview(null)

      if (snap) {
        setAmbientMode(snap.prevAmbientMode)
      }

      const audio = audioRef.current
      if (snap?.prevTrack?.audioUrl) {
        setCurrentTrack(snap.prevTrack)
        if (audio) {
          const currentAttrSrc = audio.getAttribute('src') || ''
          if (currentAttrSrc !== snap.prevTrack.audioUrl) {
            pendingRestoreTimeRef.current = snap.prevTime
            applyAudioElementSrc(snap.prevTrack.audioUrl)
          } else {
            try {
              audio.currentTime = snap.prevTime
            } catch {
              // Ignore seek before metadata errors.
            }
          }
          setCurrentTime(snap.prevTime > 0 ? snap.prevTime : 0)
          if (snap.prevWasPlaying) {
            resumeAudioContext()
            void engine.play(audio)
          } else {
            audio.pause()
            engine.transition('paused')
          }
        }
      } else {
        pendingRestoreTimeRef.current = null
        setCurrentTrack(null)
        if (audio) {
          audio.pause()
          audio.removeAttribute('src')
          audio.load()
        }
        engine.transition('idle')
        setCurrentTime(0)
        setDuration(0)
      }
    },
    [applyAudioElementSrc, resumeAudioContext, setAmbientMode]
  )

  const playTrack = useCallback(
    (incoming: BlogPostMusic) => {
      if (!incoming.audioUrl) return
      if (draftPreviewRef.current) {
        draftSnapshotRef.current = null
        draftPreviewRef.current = null
        setDraftPreview(null)
      }
      pendingRestoreTimeRef.current = null
      userInitiatedRef.current = true
      resumeAudioContext()
      const enriched = resolveTrackWithLibrary(incoming)
      const audio = audioRef.current

      setCurrentTrack(enriched)
      if (!audio) return
      if (audio.getAttribute('src') !== enriched.audioUrl) {
        applyAudioElementSrc(enriched.audioUrl)
        setCurrentTime(0)
        setDuration(0)
      }
      // Start within the original gesture, including on mobile Safari.
      void engine.play(audio)
    },
    [applyAudioElementSrc, engine, resolveTrackWithLibrary, resumeAudioContext]
  )

  // Sync <audio src> when currentTrack.audioUrl changes (paused during draftPreview session)
  useEffect(() => {
    if (draftPreviewRef.current) return
    const audio = audioRef.current
    if (!audio) return
    if (!currentTrack?.audioUrl) {
      audio.pause()
      audio.removeAttribute('src')
      engine.transition('idle')
      setCurrentTime(0)
      setDuration(0)
      return
    }

    const currentAttrSrc = audio.getAttribute('src') || ''
    if (currentAttrSrc !== currentTrack.audioUrl) {
      if (restore.current?.track && restore.current.track === currentTrack.trackId && !userInitiatedRef.current) {
        pendingRestoreTimeRef.current = restore.current.seconds
      }
      restore.current = null
      applyAudioElementSrc(currentTrack.audioUrl)
    }
  }, [applyAudioElementSrc, currentTrack?.audioUrl])

  const togglePlay = useCallback(() => {
    userInitiatedRef.current = true
    const audio = audioRef.current
    if (draftPreviewRef.current) {
      if (!audio) return
      if (audio.paused) {
        resumeAudioContext()
        ensureAudioAnalyser()
        void engine.play(audio)
      } else {
        audio.pause()
      }
      return
    }
    if (!currentTrack) {
      if (tracks.length > 0) {
        playTrack(trackToPostMusic(tracks[0]))
      }
      return
    }
    if (!audio) return
    if (audio.paused) {
      resumeAudioContext()
      void engine.play(audio)
    } else {
      audio.pause()
    }
  }, [currentTrack, ensureAudioAnalyser, playTrack, resumeAudioContext, tracks])

  const toggleMute = useCallback(() => {
    if (volume === 0) {
      const restored = lastNonZeroVolumeRef.current || DEFAULT_BLOG_VOLUME
      setVolume(restored)
      return
    }
    setMuted((prev) => {
      const next = !prev
      if (audioRef.current) {
        audioRef.current.muted = next
      }
      return next
    })
  }, [setVolume, volume])

  const findCurrentPlaylistIndex = useCallback((): number => {
    if (!currentTrack || tracks.length === 0) return -1
    return tracks.findIndex(
      (item) =>
        (currentTrack.trackId && item.id === currentTrack.trackId) ||
        item.audioUrl === currentTrack.audioUrl
    )
  }, [currentTrack, tracks])

  const upcoming = useMemo(() => nextIndex(findCurrentPlaylistIndex(), tracks.length,
    listening.mode === '随机播放'), [findCurrentPlaylistIndex, tracks.length, listening.mode])
  useEffect(() => {
    const cover = tracks[upcoming]?.coverUrl
    if (isPlaying && tracks.length > 1 && listening.mode !== '单曲循环' && cover) new Image().src = cover
  }, [upcoming, tracks, listening.mode, isPlaying])

  const nextTrack = useCallback(() => {
    userInitiatedRef.current = true
    if (tracks.length === 0) {
      if (audioRef.current && currentTrack) {
        audioRef.current.currentTime = 0
        void engine.play(audioRef.current)
      }
      return
    }
    playTrack(trackToPostMusic(tracks[upcoming]))
  }, [currentTrack, upcoming, playTrack, tracks, engine])

  const prevTrack = useCallback(() => {
    userInitiatedRef.current = true
    const audio = audioRef.current
    if (audio && audio.currentTime > 3 && tracks.length <= 1) {
      audio.currentTime = 0
      setCurrentTime(0)
      return
    }
    if (tracks.length === 0) {
      if (audio) {
        audio.currentTime = 0
        setCurrentTime(0)
      }
      return
    }
    const idx = findCurrentPlaylistIndex()
    const prevIdx = idx >= 0 ? (idx - 1 + tracks.length) % tracks.length : 0
    playTrack(trackToPostMusic(tracks[prevIdx]))
  }, [findCurrentPlaylistIndex, playTrack, tracks])

  const seekTo = useCallback((seconds: number) => {
    const audio = audioRef.current
    const maxDur = durationRef.current > 0 ? durationRef.current : audio?.duration || 0
    const clamped = Math.max(0, maxDur > 0 ? Math.min(seconds, maxDur) : seconds)
    if (audio) {
      audio.currentTime = clamped
    }
    setCurrentTime(clamped)
  }, [])

  const openDrawer = useCallback(() => setDrawerOpen(true), [])
  const openManager = useCallback(() => {
    if (!isOwner) return
    setManagerOpen(true)
  }, [isOwner])

  const openTuner = useCallback(
    (trackId?: string) => {
      if (!isOwner) return
      if (draftPreviewRef.current) {
        stopDraftPreview()
      }
      if (trackId) {
        const target = tracks.find((item) => item.id === trackId)
        const isCurrent =
          Boolean(currentTrack) &&
          (currentTrack?.trackId === trackId || (target ? currentTrack?.audioUrl === target.audioUrl : false))
        if (target && !isCurrent) {
          playTrack(trackToPostMusic(target))
        }
      }
      setManagerOpen(false)
      setDrawerOpen(false)
      if (ambientMode === 'minimal') setAmbientMode('active')
      setTunerOpen(true)
    },
    [ambientMode, currentTrack, isOwner, playTrack, setAmbientMode, stopDraftPreview, tracks]
  )

  const closeTuner = useCallback(() => setTunerOpen(false), [])

  const saveVisualConfig = useCallback(async () => {
    if (!isOwner || !currentLibraryTrack || savingVisualConfig) return
    setSavingVisualConfig(true)
    try {
      await updateBlogMusicTrack(currentLibraryTrack.id, {
        visualConfig: normalizeTrackVisualConfig(visualConfigRef.current)
      })
      await refreshTracks()
      setLiveVisualConfigState(null)
      showToast('success', '已保存本曲视觉配置')
    } catch (err) {
      showToast('error', getErrorMessage(err, '保存视觉配置失败'))
    } finally {
      setSavingVisualConfig(false)
    }
  }, [currentLibraryTrack, isOwner, refreshTracks, savingVisualConfig])

  // Close the floating tuner on Escape (only when no modal sits above it)
  useEffect(() => {
    if (!tunerOpen || managerOpen || immersionOpen || drawerOpen || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setTunerOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [tunerOpen, managerOpen, immersionOpen, drawerOpen])

  const wantsLyrics = !draftPreviewActive && (isPlaying || drawerOpen || immersionOpen || tunerOpen)
  useEffect(() => {
    if (!wantsLyrics || !currentTrack?.trackId) return
    const index = tracks.findIndex(track => track.id === currentTrack.trackId)
    if (index < 0) return
    const track = tracks[index]
    let active = true
    void loadLyrics(track).then(lrc => {
      if (!active) return
      if (track.hasLyrics) setCurrentTrack(prev => prev?.trackId === track.id && prev.lrc !== lrc ? { ...prev, lrc } : prev)
      if (tracks.length > 1) void loadLyrics(tracks[(index + 1) % tracks.length]).catch(() => {})
    }).catch(() => {
      if (active && (drawerOpen || immersionOpen)) showToast('error', '歌词加载失败，请重新展开歌词')
    })
    return () => { active = false }
  }, [currentTrack?.trackId, tracks, wantsLyrics, drawerOpen, immersionOpen])

  const parsedLyrics = useMemo(() => parseLrc(currentTrack?.lrc || ''), [currentTrack?.lrc])

  const activeLyricIndex = lyricAt(parsedLyrics, currentTime + 0.08)

  const currentLyricLine = activeLyricIndex >= 0 ? parsedLyrics[activeLyricIndex].text : ''

  useEffect(() => {
    if (!('mediaSession' in navigator) || !currentTrack || draftPreviewActive) return
    const session = navigator.mediaSession
    if (typeof MediaMetadata !== 'undefined') session.metadata = new MediaMetadata({
      title: currentTrack.title, artist: currentTrack.artist || '',
      artwork: currentTrack.coverUrl ? [{ src: currentTrack.coverUrl }] : []
    })
    session.playbackState = isPlaying ? 'playing' : 'paused'
    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
      play: () => { if (audioRef.current?.paused) togglePlay() },
      pause: () => audioRef.current?.pause(), nexttrack: nextTrack, previoustrack: prevTrack,
      seekto: event => seekTo(event.seekTime ?? 0),
      seekforward: event => seekTo((audioRef.current?.currentTime ?? 0) + (event.seekOffset ?? 10)),
      seekbackward: event => seekTo((audioRef.current?.currentTime ?? 0) - (event.seekOffset ?? 10))
    }
    const install = (clear: boolean) => {
      for (const action of Object.keys(handlers) as MediaSessionAction[]) {
        try { session.setActionHandler(action, clear ? null : handlers[action]!) } catch { /* Unsupported key */ }
      }
    }
    install(false)
    return () => { install(true); session.metadata = null; session.playbackState = 'none' }
  }, [currentTrack, draftPreviewActive, isPlaying, nextTrack, prevTrack, togglePlay, seekTo])

  // Keep active lyric centered inside .blog-p2-lrc-box when drawer is open
  useEffect(() => {
    if (!drawerOpen || browse.paused) return
    const box = lrcBoxRef.current
    const activeEl = activeLrcLineRef.current
    if (!box || !activeEl) return
    const targetScrollTop =
      activeEl.offsetTop - box.clientHeight / 2 + activeEl.clientHeight / 2
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    box.scrollTo({
      top: Math.max(0, targetScrollTop),
      behavior: reducedMotion ? 'auto' : 'smooth'
    })
  }, [activeLyricIndex, drawerOpen, browse.paused])

  const drawerDialog = useDialog(() => setDrawerOpen(false))

  const stableContextValue = useMemo<BlogMusicActionsContextValue>(
    () => ({
      playback,
      tracks,
      loading,
      currentTrack,
      isPlaying,
      muted,
      volume,
      setVolume,
      ambientMode,
      setAmbientMode,
      palette,
      getAudioEnergy,
      getAudioFrame,
      immersionOpen,
      openImmersion,
      closeImmersion,
      refreshTracks,
      playTrack,
      togglePlay,
      toggleMute,
      nextTrack,
      prevTrack,
      seekTo,
      openDrawer,
      openManager,
      activeVisualConfig,
      setLiveVisualConfig,
      tunerOpen,
      openTuner,
      closeTuner,
      draftPreviewActive,
      startDraftPreview,
      updateDraftPreview,
      stopDraftPreview
    }),
    [
      playback,
      tracks,
      loading,
      currentTrack,
      isPlaying,
      muted,
      volume,
      setVolume,
      ambientMode,
      setAmbientMode,
      palette,
      getAudioEnergy,
      getAudioFrame,
      immersionOpen,
      openImmersion,
      closeImmersion,
      refreshTracks,
      playTrack,
      togglePlay,
      toggleMute,
      nextTrack,
      prevTrack,
      seekTo,
      openDrawer,
      openManager,
      activeVisualConfig,
      setLiveVisualConfig,
      tunerOpen,
      openTuner,
      closeTuner,
      draftPreviewActive,
      startDraftPreview,
      updateDraftPreview,
      stopDraftPreview
    ]
  )

  const progressContextValue = useMemo<BlogMusicProgressValue>(
    () => ({
      currentTime,
      duration,
      currentLyricLine,
      source: draftPreview?.audioUrl ?? currentTrackKey,
      buffered,
      lyrics: draftPreviewActive ? [] : parsedLyrics
    }),
    [currentTime, duration, currentLyricLine, draftPreview?.audioUrl, currentTrackKey, buffered, draftPreviewActive, parsedLyrics]
  )

  const displayTrack =
    currentTrack || (tracks.length > 0 ? trackToPostMusic(tracks[0]) : null)
  const showPill = !drawerOpen && !immersionOpen && Boolean(displayTrack) && !draftPreviewActive
  const effectiveDuration =
    duration > 0
      ? duration
      : tracks.find((t) => t.id === displayTrack?.trackId)?.durationSec || 0
  const activeEffectMeta = getAmbientEffectMeta(activeVisualConfig.effect)

  // Sync dynamic cover accent variables onto floating portals when ambient is active
  const portalAmbientVars = useMemo<CSSProperties | undefined>(() => {
    if ((!isPlaying && !draftPreviewActive) || ambientMode === 'minimal' || !palette) return undefined
    const isDark = blogTheme === 'dark'
    return {
      ...accentRoles(palette, isDark),
      '--blog-link-hover': isDark ? palette.accentDarkHover : palette.accentLightHover,
      '--blog-link-soft': isDark ? palette.accentDarkSoft : palette.accentLightSoft,
      '--blog-link-rgb': isDark ? palette.accentDarkRgb : palette.accentLightRgb
    } as CSSProperties
  }, [isPlaying, draftPreviewActive, ambientMode, palette, blogTheme])

  const displayVol = muted ? 0 : volume
  const volPercent = Math.round(displayVol * 100)

  const card = useMemo(() => ({
    id: currentTrack?.trackId, url: currentTrack?.audioUrl, playing: isPlaying, play: playTrack, toggle: togglePlay
  }), [currentTrack?.trackId, currentTrack?.audioUrl, isPlaying, playTrack, togglePlay])

  return (
    <Listening.Provider value={listening}>
    <MusicCardContext.Provider value={card}>
    <BlogMusicContext.Provider value={stableContextValue}>
      <BlogMusicProgressContext.Provider value={progressContextValue}>
        {children}

        {/* Persistent Global Audio Element — never unmounts across SPA blog routes */}
        <audio
          data-track={draftPreviewActive ? '' : currentTrack?.trackId ?? ''}
          ref={audioRef}
          preload="metadata"
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget
            const d = el.duration
            if (Number.isFinite(d) && d > 0) setDuration(d)
            if (pendingRestoreTimeRef.current !== null) {
              const targetSeek = pendingRestoreTimeRef.current
              pendingRestoreTimeRef.current = null
              try {
                el.currentTime = Number.isFinite(d) && d > 0 ? Math.min(targetSeek, d) : targetSeek
                setCurrentTime(el.currentTime)
              } catch {
                // Ignore seek bounds errors.
              }
            }
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration
            if (Number.isFinite(d) && d > 0) setDuration(d)
          }}
          onProgress={e => updateBuffer(e.currentTarget)}
          onWaiting={e => { if (!e.currentTarget.paused) engine.transition('buffering') }}
          onStalled={e => {
            if (!e.currentTarget.paused && e.currentTarget.readyState < 3) engine.transition('buffering')
          }}
          onCanPlay={e => {
            const el = e.currentTarget
            updateBuffer(el)
            if (el.paused && playback.state === 'loading') engine.transition('paused')
            else if (!el.paused && playback.state === 'buffering') engine.transition('playing')
          }}
          onPlaying={e => {
            if (e.currentTarget.paused) return
            engine.transition('playing')
            ensureAudioAnalyser()
          }}
          onPause={e => {
            const el = e.currentTarget
            if (el.paused && !el.ended && !el.error && el.getAttribute('src') && playback.state !== 'error') engine.transition('paused')
          }}
          onEnded={e => {
            if (!e.currentTarget.ended) return
            engine.transition('ended')
            if (draftPreviewRef.current || listening.mode === "单曲循环") {
              const el = audioRef.current
              if (el) {
                el.currentTime = 0
                void engine.play(el)
              }
              return
            }
            if (tracks.length > 0) {
              nextTrack()
            }
          }}
          onError={(e) => {
            const el = e.currentTarget
            const failedSrc = el.getAttribute('src') || ''
            if (!el.error || !failedSrc) return
            // One-shot CORS fallback: a cross-origin host without Access-Control-Allow-Origin
            // rejects crossorigin="anonymous". Retry plain (no visualiser) only while no audio
            // graph exists — after that a tainted element would play pure silence.
            if (
              failedSrc &&
              el.crossOrigin === 'anonymous' &&
              !isSameOriginAudioUrl(failedSrc) &&
              !sourceNodeRef.current &&
              !corsBlockedUrlsRef.current.has(failedSrc)
            ) {
              corsBlockedUrlsRef.current.add(failedSrc)
              engine.source()
              el.removeAttribute('crossorigin')
              el.src = failedSrc
              el.load()
              if (userInitiatedRef.current) {
                void engine.play(el)
              }
              return
            }
            if (el.error.code === 1) engine.transition('paused')
            else engine.transition('error', el.error.code === 2 ? '网络中断，音频加载失败' : '音频格式不受支持或文件不可用')
          }}
        />
        {playback.state === 'error' && createPortal(
          <div className="music-playback-error" role="alert">
            {playback.reason}
            <button type="button" onClick={() => {
              const audio = audioRef.current
              if (!audio) return
              userInitiatedRef.current = true
              resumeAudioContext()
              if (audio.error) audio.load()
              void engine.play(audio)
            }}>重试</button>
          </div>, document.body
        )}

        {/* Floating Mini Music Pill (bottom-left) */}
        {showPill &&
          displayTrack &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              className="blog-root blog-p2-floating-scope"
              data-blog-theme={blogTheme}
              style={portalAmbientVars}
            >
              <div
                className={`blog-p2-music-pill${isPlaying ? ' is-playing' : ''}${
                  hasBottomBar ? ' has-bottom-bar' : ''
                }${desktopRailActive ? ' is-desktop-rail-active' : ''}`}
                role="region"
                aria-label="全局音乐播放器"
              >
                <button
                  type="button"
                  className={`blog-p2-music-disc${isPlaying ? ' is-playing' : ''}`}
                  onClick={openImmersion}
                  title="打开全屏沉浸歌词舞台"
                  aria-label="打开全屏沉浸歌词舞台"
                >
                  {displayTrack.coverUrl ? (
                    <Sleeve src={displayTrack.coverUrl} title={displayTrack.title} />
                  ) : (
                    <AppIcon name="music" size={16} />
                  )}
                </button>

                <button
                  type="button"
                  className="blog-p2-music-pill-body"
                  onClick={openDrawer}
                  title="点击查看同步歌词与歌单"
                >
                  <span className="blog-p2-music-pill-title">
                    {displayTrack.title}

                  </span>
                  <span className="blog-p2-music-pill-lyric">
                    {currentLyricLine || displayTrack.artist || '点击展开歌词与歌单'}
                  </span>
                </button>

                <i className="pill-progress" style={{transform: 'scaleX(' + Math.min(1,currentTime / (effectiveDuration || Infinity)) + ')'}} />
                <div className="blog-p2-music-pill-controls">
                  <button
                    type="button"
                    className="blog-p2-music-pill-btn is-primary"
                    onClick={togglePlay}
                    title={isPlaying ? '暂停' : '播放'}
                    aria-label={isPlaying ? '暂停' : '播放'}
                  >
                    <AppIcon name={isPlaying ? 'pause' : 'play'} size={13} />
                  </button>
                  <button
                    type="button"
                    className="blog-p2-music-pill-btn"
                    onClick={openDrawer}
                    title="展开歌单抽屉"
                    aria-label="展开歌单抽屉"
                  >
                    <AppIcon name="list" size={14} />
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}

        {/* Music & Synchronized LRC Lyrics Drawer */}
        {drawerOpen &&
          displayTrack &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              className="blog-root blog-modal-backdrop blog-p2-drawer-backdrop"
              data-blog-theme={blogTheme}
              style={{ minHeight: 0, zIndex: 1015, ...portalAmbientVars }}
              role="presentation"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) setDrawerOpen(false)
              }}
            >
              <section
                ref={drawerDialog} role="dialog"
                aria-modal="true"
                aria-label="音乐与歌词"
                className="blog-p2-music-drawer"
              >
                <header className="blog-p2-drawer-header">
                  <div className="blog-p2-drawer-now">
                    <button
                      type="button"
                      className={`blog-p2-music-disc is-large${isPlaying ? ' is-playing' : ''}`}
                      style={{ cursor: 'pointer' }}
                      onClick={openImmersion}
                      title="进入全屏沉浸歌词"
                      aria-label="进入全屏沉浸歌词"
                    >
                      {displayTrack.coverUrl ? (
                        <Sleeve src={displayTrack.coverUrl} title={displayTrack.title} />
                      ) : (
                        <AppIcon name="music" size={22} />
                      )}
                    </button>
                    <div className="blog-p2-drawer-meta">
                      <h2 className="blog-p2-drawer-title">{displayTrack.title}</h2>
                      <p className="blog-p2-drawer-artist">
                        {displayTrack.artist || '未知歌手'}
                      </p>
                    </div>
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="blog-btn blog-btn-subtle blog-btn-sm"
                      onClick={openImmersion}
                      title="打开全屏沉浸歌词舞台"
                    >
                      <AppIcon name="sparkles" size={13} />
                      <span>沉浸舞台</span>
                    </button>
                    {isOwner && (
                      <button
                        type="button"
                        className="blog-btn blog-btn-subtle blog-btn-sm"
                        onClick={() => setManagerOpen(true)}
                      >
                        <AppIcon name="settings" size={13} />
                        <span>管理歌单</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="blog-btn blog-btn-icon blog-btn-sm"
                      onClick={() => setDrawerOpen(false)}
                      aria-label="收起播放器"
                    >
                      <AppIcon name="close" size={15} />
                    </button>
                  </div>
                </header>

                {/* Progress, Transport & Sleek Volume Slider */}
                <div className="blog-p2-drawer-controls-wrap">
                  <div className="blog-p2-progress-row">
                    <span className="blog-p2-time-mono">{formatAudioTime(currentTime)}</span>
                    <MusicSeekBar duration={effectiveDuration} onSeek={seekTo} label="播放进度" />
                    <span className="blog-p2-time-mono">{formatAudioTime(effectiveDuration)}</span>
                  </div>

                  <div className="blog-p2-transport-row">
                    <button
                      type="button"
                      className="blog-btn blog-btn-ghost blog-btn-sm"
                      style={{
                        height: 26,
                        padding: '0 8px',
                        fontSize: 11.5,
                        color: ambientMode === 'minimal' ? 'var(--blog-text-muted)' : 'var(--blog-link)'
                      }}
                      onClick={() => setAmbientMode(ambientMode === 'minimal' ? 'active' : 'minimal')}
                      title="点击切换背景特效开关（特效开 / 极简）"
                    >
                      {ambientMode === 'minimal' ? '极简' : `特效 · ${activeEffectMeta.name}`}
                    </button>

                    <div className="blog-p2-transport-main">
                      <button
                        type="button"
                        className="blog-btn blog-btn-icon"
                        onClick={prevTrack}
                        title="上一首"
                        aria-label="上一首"
                      >
                        <AppIcon name="skipBack" size={16} />
                      </button>
                      <button
                        type="button"
                        className="blog-p2-play-fab"
                        onClick={togglePlay}
                        title={isPlaying ? '暂停' : '播放'}
                        aria-label={isPlaying ? '暂停' : '播放'}
                      >
                        <AppIcon name={isPlaying ? 'pause' : 'play'} size={18} />
                      </button>
                      <button
                        type="button"
                        className="blog-btn blog-btn-icon"
                        onClick={nextTrack}
                        title="下一首"
                        aria-label="下一首"
                      >
                        <AppIcon name="skipForward" size={16} />
                      </button>
                    </div>

                    <span
                      className="blog-p2-time-mono"
                      style={{ minWidth: 42, textAlign: 'right' }}
                    >
                      {tracks.length > 0 ? `${tracks.length} 首` : '单曲'}
                    </span>
                  </div>

                  <div className="blog-volume-row">
                    <button
                      type="button"
                      className="blog-volume-mute-btn"
                      onClick={toggleMute}
                      title={muted || volume === 0 ? '取消静音' : '静音'}
                      aria-label={muted || volume === 0 ? '取消静音' : '静音'}
                    >
                      <AppIcon name={muted || volume === 0 ? 'volumeOff' : 'volume'} size={15} />
                    </button>
                    <input
                      type="range"
                      className="blog-volume-slider"
                      min={0}
                      max={1}
                      step={0.01}
                      value={displayVol}
                      style={{ '--vol-pct': `${volPercent}%` } as CSSProperties}
                      onChange={(e) => setVolume(Number(e.target.value))}
                      aria-label="音量调节"
                    />
                    <span className="blog-volume-pct">{volPercent}%</span>
                  </div>
                </div>

                {/* Synchronized Scrolling LRC Panel */}
                <ListeningOptions />
                {browse.button}
                <div {...browse.events} ref={lrcBoxRef} className="blog-p2-lrc-box" aria-live="off" aria-label="同步歌词">
                  {parsedLyrics.length === 0 ? (
                    <div className="blog-p2-lrc-empty">
                      <AppIcon name="music" size={20} />
                      <span>{displayTrack.title} · {displayTrack.artist || "纯音乐"}</span>
                    </div>
                  ) : (
                    parsedLyrics.map((line, idx) => {
                      const isActive = idx === activeLyricIndex
                      return (
                        <button
                          key={`${line.time}-${idx}`}
                          ref={isActive ? activeLrcLineRef : null}
                          type="button"
                          className={`blog-p2-lrc-line${isActive ? ' is-active' : ''}`}
                          onClick={() => {
                            seekTo(line.time)
                            if (!isPlaying) togglePlay()
                          }}
                        >
                          {line.text}
                        </button>
                      )
                    })
                  )}
                </div>

                {/* Playlist Track List */}
                {tracks.length > 0 && (
                  <div className="blog-p2-drawer-playlist">
                    <div className="blog-p2-drawer-playlist-head">
                      <span>播放列表</span>
                      <span className="blog-p2-time-mono">{tracks.length} TRACKS</span>
                    </div>
                    {queue.tools}
                    <div className="blog-p2-track-list">
                      {queue.list.map((item, idx) => {
                        const active =
                          displayTrack.trackId === item.id ||
                          displayTrack.audioUrl === item.audioUrl
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`blog-p2-track-row is-clickable${active ? ' is-active' : ''}`}
                            onClick={() => {
                              if (active) togglePlay()
                              else playTrack(trackToPostMusic(item))
                            }}
                          >
                            <span className="blog-p2-track-num">
                              {active && isPlaying ? '♪' : String(idx + 1).padStart(2, '0')}
                            </span>
                            <span className="blog-p2-track-row-title">{item.title}</span>
                            <span className="blog-p2-track-row-artist">
                              {item.artist || '未知歌手'}
                            </span>
                            {item.durationSec ? (
                              <span className="blog-p2-time-mono">
                                {formatAudioTime(item.durationSec)}
                              </span>
                            ) : null}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </section>
            </div>,
            document.body
          )}

        {/* Apple Music Fullscreen Immersion Stage */}
        {immersionOpen && displayTrack && (
          <BlogMusicImmersionModal
            open={immersionOpen}
            managerOpen={managerOpen}
            isOwner={isOwner}
            track={displayTrack}
            tracks={tracks}
            isPlaying={isPlaying}
            muted={muted}
            volume={volume}
            currentTime={currentTime}
            effectiveDuration={effectiveDuration}
            parsedLyrics={parsedLyrics}
            activeLyricIndex={activeLyricIndex}
            ambientMode={ambientMode}
            palette={palette}
            onClose={closeImmersion}
            onSetAmbientMode={setAmbientMode}
            onTogglePlay={togglePlay}
            onPrev={prevTrack}
            onNext={nextTrack}
            onSeek={seekTo}
            onSetVolume={setVolume}
            onToggleMute={toggleMute}
            onPlayTrack={(track) => playTrack(trackToPostMusic(track))}
            onOpenManager={openManager}
          />
        )}

        <Suspense fallback={null}>
        {isOwner && managerOpen && (
          <BlogMusicManagerModal
            open={managerOpen}
            blogTheme={blogTheme}
            portalStyle={portalAmbientVars}
            tracks={tracks}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            draftPreviewActive={draftPreviewActive}
            getAudioFrame={getAudioFrame}
            onClose={() => setManagerOpen(false)}
            onPlayPreview={(track) => playTrack(trackToPostMusic(track))}
            onTogglePlay={togglePlay}
            onSeek={seekTo}
            onStartDraftPreview={startDraftPreview}
            onUpdateDraftPreview={updateDraftPreview}
            onStopDraftPreview={stopDraftPreview}
            onTracksChanged={refreshTracks}
            onOpenTuner={(track) => openTuner(track.id)}
          />
        )}

        {/* Owner floating live visual tuner (non-blocking, background stays visible) */}
        {isOwner && tunerOpen && currentTrack && (
          <BlogVisualTunerPanel
            key={currentTrackKey}
            blogTheme={blogTheme}
            portalStyle={portalAmbientVars}
            track={currentTrack}
            fallbackDuration={effectiveDuration}
            savable={Boolean(currentLibraryTrack)}
            saving={savingVisualConfig}
            config={activeVisualConfig}
            savedConfig={savedVisualConfig}
            ambientMode={ambientMode}
            isPlaying={isPlaying}
            getAudioFrame={getAudioFrame}
            onChange={setLiveVisualConfig}
            onSetAmbientMode={setAmbientMode}
            onTogglePlay={togglePlay}
            onSeek={seekTo}
            onSave={() => void saveVisualConfig()}
            onClose={closeTuner}
          />
        )}
        </Suspense>
      </BlogMusicProgressContext.Provider>
    </BlogMusicContext.Provider>
    </MusicCardContext.Provider>
    </Listening.Provider>
  )
}
