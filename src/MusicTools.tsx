import { useUpdateActivity } from './pwa'
import { useDialog } from './dialog'
import { fetchBlogMusicTrack } from './blog-api'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type FormEvent
} from 'react'
import { createPortal } from 'react-dom'
import {
  BLOG_AMBIENT_EFFECTS,
  DEFAULT_TRACK_VISUAL_CONFIG,
  TRACK_VISUAL_PRESETS,
  TRACK_VISUAL_RANGES,
  findMatchingVisualPreset,
  getAmbientEffectMeta,
  normalizeTrackVisualConfig,
  trackVisualConfigEquals,
  type AudioAnalysisFrame,
  type BlogAmbientEffectId,
  type BlogAmbientMode,
  type BlogTrackVisualNumericKey
} from './blog-ambient'
import './blog-ambient.css'
import {
  createBlogMusicTrack,
  deleteBlogMusicTrack,
  updateBlogMusicTrack,
  uploadBlogFile,
  uploadBlogMedia
} from './blog-api'
import { extractAudioMetadata } from './blog-audio-meta'
import type { BlogMusicTrack, BlogPostMusic, BlogTrackVisualConfig } from './blog-types'
import { AppIcon } from './components/AppIcon'
import { showToast } from './components/Toast'

import {
  useOptionalBlogMusicActions,
  type BlogMusicActionsContextValue,
  MusicSeekBar,
  useBlogMusicProgress,
  parseLrc,
  formatAudioTime,
  getErrorMessage
} from './blog-music'
function parseFilenameMeta(filename: string): { title: string; artist: string } {
  const base = filename.replace(/\.[^/.]+$/, '').trim()
  const splitIdx = base.indexOf(' - ')
  if (splitIdx > 0 && splitIdx < base.length - 3) {
    return {
      artist: base.slice(0, splitIdx).trim(),
      title: base.slice(splitIdx + 3).trim()
    }
  }
  return { title: base, artist: '' }
}

function probeLocalAudioDuration(file: File): Promise<number | null> {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    let settled = false
    const objectUrl = URL.createObjectURL(file)
    const tempAudio = new Audio()
    tempAudio.preload = 'metadata'

    const finish = (value: number | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      tempAudio.removeAttribute('src')
      URL.revokeObjectURL(objectUrl)
      resolve(value)
    }

    const timer = window.setTimeout(() => finish(null), 3500)
    tempAudio.onloadedmetadata = () => {
      const dur = tempAudio.duration
      finish(Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null)
    }
    tempAudio.onerror = () => finish(null)
    tempAudio.src = objectUrl
  })
}

function normalizeClipboardImageFile(rawFile: File): File {
  if (rawFile.name && /\.[a-z0-9]{2,5}$/i.test(rawFile.name)) {
    return rawFile
  }
  const mime = (rawFile.type || 'image/png').toLowerCase()
  const ext = mime.includes('gif')
    ? 'gif'
    : mime.includes('webp')
      ? 'webp'
      : mime.includes('jpeg') || mime.includes('jpg')
        ? 'jpg'
        : 'png'
  return new File([rawFile], `pasted-cover-${Date.now()}.${ext}`, { type: mime })
}

/* --------------------------------------------------------------------------
   Apple Music Fullscreen Immersion Stage Modal
   -------------------------------------------------------------------------- */

type VisualTunerTab = 'effects' | 'color' | 'shader' | 'audio'

interface TunerSliderSpec {
  key: BlogTrackVisualNumericKey
  label: string
  hint?: string
  unit: 'x' | 'pct'
}

const TUNER_AUDIO_SLIDERS: readonly TunerSliderSpec[] = [
  { key: 'sensitivity', label: '总敏感度', unit: 'x' },
  { key: 'bassGain', label: '低频权重', unit: 'x' },
  { key: 'midGain', label: '中频权重', unit: 'x' },
  { key: 'trebleGain', label: '高频权重', unit: 'x' },
  { key: 'beatBoost', label: '节拍冲击', unit: 'x' },
  { key: 'smoothing', label: '平滑阻尼', unit: 'pct', hint: '越高越柔和，越低越跟手' }
]

const TUNER_TABS: ReadonlyArray<{ id: VisualTunerTab; label: string }> = [
  { id: 'effects', label: '效果' },
  { id: 'color', label: '色彩' },
  { id: 'audio', label: '节奏' },
  { id: 'shader', label: '高级' }
]

const REACT_BITS_EFFECTS = BLOG_AMBIENT_EFFECTS.filter((item) => item.group === 'react-bits')
const PAPER_SHADER_EFFECTS = BLOG_AMBIENT_EFFECTS.filter((item) => item.group === 'paper')

function buildShaderSliders(effect: BlogAmbientEffectId): TunerSliderSpec[] {
  const meta = getAmbientEffectMeta(effect)
  return [
    { key: 'speed', label: '流动速度', unit: 'x' },
    { key: 'intensity', label: meta.intensityLabel, unit: 'x' },
    { key: 'scale', label: meta.scaleLabel, unit: 'x' },
    {
      key: 'audioReactivity',
      label: '音乐驱动强度',
      unit: 'x',
      hint: '0× 为纯流体静谧游走，调高则强烈跟随鼓点与旋律'
    },
    { key: 'opacity', label: '背景显色度', unit: 'pct' }
  ]
}

function formatTunerValue(spec: TunerSliderSpec, value: number): string {
  return spec.unit === 'pct' ? `${Math.round(value * 100)}%` : `${value.toFixed(2)}×`
}

function TunerSlider({
  spec,
  value,
  onChange
}: {
  spec: TunerSliderSpec
  value: number
  onChange: (key: BlogTrackVisualNumericKey, value: number) => void
}) {
  const range = TRACK_VISUAL_RANGES[spec.key]
  const span = range.max - range.min
  const pct = span > 0 ? ((value - range.min) / span) * 100 : 0
  const defaultValue = DEFAULT_TRACK_VISUAL_CONFIG[spec.key]
  const defaultPct = span > 0 ? ((defaultValue - range.min) / span) * 100 : 0
  return (
    <label className="blog-tuner-slider">
      <span className="blog-tuner-slider-head">
        <span className="blog-tuner-slider-label">{spec.label}</span>
        <span className="blog-tuner-slider-value">{formatTunerValue(spec, value)}</span>
      </span>
      <input
        type="range"
        className="blog-tuner-range"
        min={range.min}
        max={range.max}
        step={range.step}
        value={value}
        title="双击恢复默认值"
        style={
          {
            '--tuner-pct': `${pct.toFixed(2)}%`,
            '--tuner-default-pct': `${defaultPct.toFixed(2)}%`
          } as CSSProperties
        }
        onChange={(event) => onChange(spec.key, Number(event.target.value))}
        onDoubleClick={() => onChange(spec.key, defaultValue)}
      />
      {spec.hint && <span className="blog-tuner-slider-hint">{spec.hint}</span>}
    </label>
  )
}

/** 60fps 3-bar VU meter (低频 / 中频 / 高频 + beat pulse dot) — writes straight to DOM per RAF. */
function TunerVuMeter({ getAudioFrame }: { getAudioFrame: (frameTime?: number) => AudioAnalysisFrame }) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const playing = useOptionalBlogMusicActions()?.playback.state === "playing"
  const fillRefs = useRef<Array<HTMLSpanElement | null>>([])
  const beatDotRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    let rafId = 0
    const tick = (now: number) => {
      const frame = getAudioFrame(now)
      const values = [frame.bass, frame.mid, frame.treble]
      for (let i = 0; i < 3; i += 1) {
        const el = fillRefs.current[i]
        if (el) el.style.transform = `scaleY(${Math.max(0.03, Math.min(1, values[i])).toFixed(3)})`
      }
      if (beatDotRef.current) {
        const pulse = Math.max(0, Math.min(1, frame.beatPulse))
        beatDotRef.current.style.transform = `scale(${(0.76 + pulse * 0.52).toFixed(3)})`
        beatDotRef.current.style.opacity = `${(0.24 + pulse * 0.76).toFixed(3)}`
      }
      rootRef.current?.classList.toggle('is-idle', !frame.active)
      rafId = window.requestAnimationFrame(tick)
    }
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => {
      cancelAnimationFrame(rafId)
      if (playing && !document.hidden && !media.matches) rafId = requestAnimationFrame(tick)
    }
    sync()
    media.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      cancelAnimationFrame(rafId)
      media.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [getAudioFrame, playing])

  return (
    <div ref={rootRef} className="blog-tuner-vu is-idle" aria-hidden="true">
      {['低频', '中频', '高频'].map((label, i) => (
        <div key={label} className="blog-tuner-vu-col">
          <div className="blog-tuner-vu-track">
            <span
              ref={(el) => {
                fillRefs.current[i] = el
              }}
              className={`blog-tuner-vu-fill is-band-${i}`}
            />
          </div>
          <span className="blog-tuner-vu-label">{label}</span>
        </div>
      ))}
      <div className="blog-tuner-vu-col is-beat">
        <div className="blog-tuner-vu-beat-box">
          <span ref={beatDotRef} className="blog-tuner-vu-beat-dot" />
        </div>
        <span className="blog-tuner-vu-label">节拍</span>
      </div>
      <span className="blog-tuner-vu-idle-note">播放后显示实时三频能量与节拍脉冲</span>
    </div>
  )
}

/** Inline mini playback + seek scrubber subscribed ONLY to BlogMusicProgressContext. */
function TunerMiniPlayer({
  isPlaying,
  fallbackDuration = 0,
  onTogglePlay,
  onSeek,
  effectBadge
}: {
  isPlaying: boolean
  fallbackDuration?: number
  onTogglePlay: () => void
  onSeek: (seconds: number) => void
  effectBadge?: string
}) {
  const { currentTime, duration } = useBlogMusicProgress()
  const effectiveDuration = duration > 0 ? duration : fallbackDuration
  const clampedTime = effectiveDuration > 0 ? Math.min(currentTime, effectiveDuration) : 0

  return (
    <div className="blog-tuner-mini-player" role="group" aria-label="试听与进度跳转">
      <button
        type="button"
        className="blog-tuner-mini-play"
        onClick={onTogglePlay}
        title={isPlaying ? '暂停' : '播放'}
        aria-label={isPlaying ? '暂停' : '播放'}
      >
        <AppIcon name={isPlaying ? 'pause' : 'play'} size={12} />
      </button>
      <MusicSeekBar duration={effectiveDuration} onSeek={onSeek} label="播放进度跳转" />
      <span className="blog-tuner-mini-time">
        {formatAudioTime(clampedTime)} / {formatAudioTime(effectiveDuration)}
      </span>
      {effectBadge && <span className="blog-tuner-mini-badge">{effectBadge}</span>}
    </div>
  )
}

function VisualPresetChips({
  value,
  onSelect,
  disabled = false
}: {
  value: BlogTrackVisualConfig
  onSelect: (config: BlogTrackVisualConfig) => void
  disabled?: boolean
}) {
  const matched = findMatchingVisualPreset(value)
  return (
    <div className="blog-tuner-presets" role="group" aria-label="视觉预设">
      {TRACK_VISUAL_PRESETS.map((preset) => (
        <button
          key={preset.id}
          type="button"
          className={`blog-tuner-chip is-${preset.id}${matched?.id === preset.id ? ' is-active' : ''}`}
          aria-pressed={matched?.id === preset.id}
          title={preset.hint}
          disabled={disabled}
          onClick={() => onSelect(normalizeTrackVisualConfig(preset.config))}
        >
          {preset.label}
        </button>
      ))}
      {!matched && <span className="blog-tuner-chip is-custom is-static">自定义</span>}
    </div>
  )
}

function BlogVisualConfigEditor({
  value,
  onChange,
  getAudioFrame,
  tab,
  onTabChange,
  compact = false
}: {
  value: BlogTrackVisualConfig
  onChange: (next: BlogTrackVisualConfig) => void
  getAudioFrame?: (frameTime?: number) => AudioAnalysisFrame
  tab?: VisualTunerTab
  onTabChange?: (tab: VisualTunerTab) => void
  compact?: boolean
}) {
  const [innerTab, setInnerTab] = useState<VisualTunerTab>('effects')
  const activeTab = tab ?? innerTab
  const selectTab = (next: VisualTunerTab) => {
    setInnerTab(next)
    onTabChange?.(next)
  }
  const setKey = (key: BlogTrackVisualNumericKey, raw: number) => {
    onChange(normalizeTrackVisualConfig({ ...value, [key]: raw }))
  }
  const effectMeta = useMemo(() => getAmbientEffectMeta(value.effect), [value.effect])
  const shaderSliders = useMemo(() => buildShaderSliders(value.effect), [value.effect])
  const sliders = activeTab === 'audio' ? TUNER_AUDIO_SLIDERS : shaderSliders.filter(spec =>
    (activeTab === "color") === (spec.key === "opacity" || spec.key === "intensity"))

  return (
    <div className={`blog-tuner-editor${compact ? ' is-compact' : ''}`}>
      <div className="blog-tuner-tabs" role="tablist" aria-label="调参分类">
        {TUNER_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            className={`blog-tuner-tab${activeTab === item.id ? ' is-active' : ''}`}
            onClick={() => selectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="blog-tuner-tabpanel" role="tabpanel">
        {activeTab === 'effects' && (
          <>
            <div className="blog-tuner-effect-tagline">
              <div className="blog-tuner-effect-tagline-head">
                <span className="blog-tuner-effect-tagline-badge">
                  {effectMeta.group === 'paper' ? 'Paper Shaders' : 'React Bits'}
                </span>
                <strong className="blog-tuner-effect-tagline-name">
                  {effectMeta.name} · {effectMeta.enName}
                </strong>
              </div>
              <span className="blog-tuner-effect-tagline-desc">{effectMeta.tagline}</span>
            </div>

            <div className="blog-tuner-effect-group" role="radiogroup" aria-label="React Bits（7 款）">
              <div className="blog-tuner-effect-group-head">
                <span>React Bits（7 款）</span>
                <span className="blog-tuner-effect-group-sub">MIT WebGL</span>
              </div>
              <div className="blog-tuner-effect-grid">
                {REACT_BITS_EFFECTS.map((item) => {
                  const isActive = value.effect === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      className={`blog-tuner-effect-card${isActive ? ' is-active' : ''}`}
                      onClick={() =>
                        onChange(normalizeTrackVisualConfig({ ...value, effect: item.id }))
                      }
                      title={item.tagline}
                    >
                      <span className="blog-tuner-effect-card-name">{item.name}</span>
                      <span className="blog-tuner-effect-card-en">{item.enName}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="blog-tuner-effect-group" role="radiogroup" aria-label="Paper Shaders（8 款）">
              <div className="blog-tuner-effect-group-head">
                <span>Paper Shaders（8 款）</span>
                <span className="blog-tuner-effect-group-sub">Apache 2.0</span>
              </div>
              <div className="blog-tuner-effect-grid">
                {PAPER_SHADER_EFFECTS.map((item) => {
                  const isActive = value.effect === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      className={`blog-tuner-effect-card${isActive ? ' is-active' : ''}`}
                      onClick={() =>
                        onChange(normalizeTrackVisualConfig({ ...value, effect: item.id }))
                      }
                      title={item.tagline}
                    >
                      <span className="blog-tuner-effect-card-name">{item.name}</span>
                      <span className="blog-tuner-effect-card-en">{item.enName}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </>
        )}

        {activeTab !== 'effects' && (
          <>
            {activeTab === 'shader' && (
              <div className="blog-tuner-shader-meta">
                <span>
                  当前特效：<strong>{effectMeta.name}</strong>（{effectMeta.enName}）
                </span>
                <span>双击滑块恢复默认</span>
              </div>
            )}
            {activeTab === 'audio' && getAudioFrame && <TunerVuMeter getAudioFrame={getAudioFrame} />}
            <div className={`blog-tuner-sliders${compact ? ' is-two-col' : ''}`}>
              {sliders.map((spec) => (
                <TunerSlider key={spec.key} spec={spec} value={value[spec.key]} onChange={setKey} />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

interface BlogVisualTunerPanelProps {
  blogTheme: 'light' | 'dark'
  portalStyle?: CSSProperties
  track: BlogPostMusic
  fallbackDuration?: number
  savable: boolean
  saving: boolean
  config: BlogTrackVisualConfig
  savedConfig: BlogTrackVisualConfig
  ambientMode: BlogAmbientMode
  isPlaying: boolean
  getAudioFrame: (frameTime?: number) => AudioAnalysisFrame
  onChange: (next: BlogTrackVisualConfig) => void
  onSetAmbientMode: (mode: BlogAmbientMode) => void
  onTogglePlay: () => void
  onSeek: (seconds: number) => void
  onSave: () => void
  onClose: () => void
}

export function BlogVisualTunerPanel({
  blogTheme,
  portalStyle,
  track,
  fallbackDuration = 0,
  savable,
  saving,
  config,
  savedConfig,
  ambientMode,
  isPlaying,
  getAudioFrame,
  onChange,
  onSetAmbientMode,
  onTogglePlay,
  onSeek,
  onSave,
  onClose
}: BlogVisualTunerPanelProps) {
  const [expanded, expand] = useState(false)
  const [tab, setTab] = useState<VisualTunerTab>('effects')
  const dirty = !trackVisualConfigEquals(config, savedConfig)
  useUpdateActivity('editing', dirty && savable)

  if (typeof document === 'undefined') return null

  const effectMeta = getAmbientEffectMeta(config.effect)

  return createPortal(
    <div
      className="blog-root blog-p2-floating-scope blog-tuner-scope"
      data-blog-theme={blogTheme}
      style={portalStyle}
    >
      <aside data-expanded={expanded} className="blog-tuner-panel" role="dialog" aria-modal="false" aria-label="本曲实时视觉调参">
        <header className="blog-tuner-head">
          <div className="blog-tuner-track">
            <span className="blog-tuner-cover">
              {track.coverUrl ? <img src={track.coverUrl} alt="" /> : <AppIcon name="music" size={15} />}
            </span>
            <span className="blog-tuner-track-meta">
              <span className="blog-tuner-eyebrow">实时视觉调参</span>
              <strong className="blog-tuner-track-title" title={track.title}>
                {track.title}
              </strong>
            </span>
          </div>
          <div className="blog-tuner-segment" role="group" aria-label="背景特效开关">
            <button
              type="button"
              className={ambientMode === 'active' ? 'is-active' : ''}
              aria-pressed={ambientMode === 'active'}
              onClick={() => onSetAmbientMode('active')}
            >
              特效开
            </button>
            <button
              type="button"
              className={ambientMode === 'minimal' ? 'is-active' : ''}
              aria-pressed={ambientMode === 'minimal'}
              onClick={() => onSetAmbientMode('minimal')}
            >
              极简
            </button>
          </div>
          <button type="button" className="blog-tuner-close" onClick={onClose} aria-label="关闭调参面板">
            <AppIcon name="close" size={14} />
          </button>
        </header>

        <div className="blog-tuner-mini-wrap">
          <TunerMiniPlayer
            isPlaying={isPlaying}
            fallbackDuration={fallbackDuration}
            onTogglePlay={onTogglePlay}
            onSeek={onSeek}
            effectBadge={effectMeta.name}
          />
        </div>

        {(!isPlaying || ambientMode === 'minimal') && (
          <button
            type="button"
            className="blog-tuner-play-hint"
            onClick={isPlaying ? () => onSetAmbientMode('active') : onTogglePlay}
          >
            <AppIcon name={isPlaying ? 'sparkles' : 'play'} size={12} />
            <span>
              {isPlaying
                ? '当前为极简模式，点此开启背景特效预览'
                : '背景仅在播放时出现 · 点此播放实时预览'}
            </span>
          </button>
        )}

        <button className="tuner-expand" onClick={() => expand(!expanded)}>{expanded ? "收起" : "展开调参"}</button>
        <div className="blog-tuner-body">
          <VisualPresetChips value={config} onSelect={onChange} />
          <BlogVisualConfigEditor
            value={config}
            onChange={onChange}
            getAudioFrame={getAudioFrame}
            tab={tab}
            onTabChange={setTab}
          />
        </div>

        <footer className="blog-tuner-foot">
          <span className={`blog-tuner-status${dirty ? ' is-dirty' : ''}`}>
            {!savable ? '仅实时预览' : dirty ? '预览中 · 未保存' : '已保存'}
          </span>
          <button
            type="button"
            className="blog-btn blog-btn-ghost blog-btn-sm"
            onClick={() => onChange(normalizeTrackVisualConfig(DEFAULT_TRACK_VISUAL_CONFIG))}
          >
            恢复默认
          </button>
          <button
            type="button"
            className="blog-btn blog-btn-primary blog-btn-sm"
            disabled={!savable || saving || !dirty}
            onClick={onSave}
            title={savable ? '保存后所有访客播放本曲时都将使用此视觉配置' : '该曲目不在博客歌单中，仅支持实时预览'}
          >
            <AppIcon name="check" size={13} />
            <span>{saving ? '保存中…' : '保存本曲配置'}</span>
          </button>
        </footer>
        {!savable && (
          <p className="blog-tuner-note">该曲目来自动态卡片、不在博客歌单中：仅实时预览，不会保存。</p>
        )}
      </aside>
    </div>,
    document.body
  )
}

interface BlogMusicManagerModalProps {
  open: boolean
  blogTheme: 'light' | 'dark'
  portalStyle?: CSSProperties
  tracks: BlogMusicTrack[]
  currentTrack: BlogPostMusic | null
  isPlaying: boolean
  draftPreviewActive: boolean
  getAudioFrame: (frameTime?: number) => AudioAnalysisFrame
  onClose: () => void
  onPlayPreview: (track: BlogMusicTrack) => void
  onTogglePlay: () => void
  onSeek: (seconds: number) => void
  onStartDraftPreview: BlogMusicActionsContextValue['startDraftPreview']
  onUpdateDraftPreview: BlogMusicActionsContextValue['updateDraftPreview']
  onStopDraftPreview: BlogMusicActionsContextValue['stopDraftPreview']
  onTracksChanged: () => Promise<void>
  onOpenTuner: (track: BlogMusicTrack) => void
}

export function BlogMusicManagerModal({
  open,
  blogTheme,
  portalStyle,
  tracks,
  currentTrack,
  isPlaying,
  draftPreviewActive,
  getAudioFrame,
  onClose,
  onPlayPreview,
  onTogglePlay,
  onSeek,
  onStartDraftPreview,
  onUpdateDraftPreview,
  onStopDraftPreview,
  onTracksChanged,
  onOpenTuner
}: BlogMusicManagerModalProps) {
  // Add Track form states
  const [audioMediaId, setAudioMediaId] = useState('')
  const [draftAudioUrl, setDraftAudioUrl] = useState('')
  const [uploadedAudioUrl, setUploadedAudioUrl] = useState('')
  const [previewDocked, setPreviewDocked] = useState(false)
  const [newVisualConfig, setNewVisualConfig] = useState<BlogTrackVisualConfig>(() =>
    normalizeTrackVisualConfig(DEFAULT_TRACK_VISUAL_CONFIG)
  )
  const [newVisualExpanded, setNewVisualExpanded] = useState(false)
  const [audioFilename, setAudioFilename] = useState('')
  const [durationSec, setDurationSec] = useState<number | null>(null)
  const [coverMediaId, setCoverMediaId] = useState<string | null>(null)
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null)
  const [embeddedCoverFile, setEmbeddedCoverFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [artist, setArtist] = useState('')
  const [album, setAlbum] = useState('')
  const [lrcText, setLrcText] = useState('')

  const [uploadingAudio, setUploadingAudio] = useState(false)
  const [parsingMeta, setParsingMeta] = useState(false)
  const [uploadingCover, setUploadingCover] = useState(false)
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState('')

  // Existing track inline editor states
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editArtist, setEditArtist] = useState('')
  const [editAlbum, setEditAlbum] = useState('')
  const [editLrcText, setEditLrcText] = useState('')
  const [editCoverMediaId, setEditCoverMediaId] = useState<string | null>(null)
  const [editCoverUrl, setEditCoverUrl] = useState<string | null>(null)
  const [uploadingEditCover, setUploadingEditCover] = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)
  const [busyTrackId, setBusyTrackId] = useState<string | null>(null)

  const audioInputRef = useRef<HTMLInputElement | null>(null)
  const coverInputRef = useRef<HTMLInputElement | null>(null)
  const lrcFileInputRef = useRef<HTMLInputElement | null>(null)
  const editCoverInputRef = useRef<HTMLInputElement | null>(null)
  const editLrcFileInputRef = useRef<HTMLInputElement | null>(null)

  // Track object URLs created by embedded cover extraction & local audio preview so we revoke them cleanly
  const blobUrlRef = useRef<string | null>(null)
  const hasCustomCoverRef = useRef(false)
  const draftAudioBlobUrlRef = useRef<string | null>(null)
  const onStopDraftPreviewRef = useRef(onStopDraftPreview)
  onStopDraftPreviewRef.current = onStopDraftPreview

  // Remember values auto-populated from previous audio selection so selecting a new file refreshes them cleanly
  const autoPopulatedRef = useRef<{
    title: string
    artist: string
    album: string
    lrcText: string
  }>({ title: '', artist: '', album: '', lrcText: '' })

  const revokeActiveBlobUrl = useCallback(() => {
    if (blobUrlRef.current && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(blobUrlRef.current)
      } catch {
        // Ignore revoke errors.
      }
      blobUrlRef.current = null
    }
  }, [])

  const revokeDraftAudioBlobUrl = useCallback(() => {
    if (draftAudioBlobUrlRef.current && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(draftAudioBlobUrlRef.current)
      } catch {
        // Ignore revoke errors.
      }
      draftAudioBlobUrlRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      onStopDraftPreviewRef.current()
      revokeDraftAudioBlobUrl()
      revokeActiveBlobUrl()
    }
  }, [revokeActiveBlobUrl, revokeDraftAudioBlobUrl])

  const previewableAudioUrl = draftAudioUrl || uploadedAudioUrl

  const stopDockPreview = useCallback(() => {
    setPreviewDocked(false)
    onStopDraftPreview()
  }, [onStopDraftPreview])

  const handleRequestClose = useCallback(() => {
    if (previewDocked || draftPreviewActive) {
      setPreviewDocked(false)
      onStopDraftPreview()
    }
    onClose()
  }, [draftPreviewActive, onClose, onStopDraftPreview, previewDocked])

  const busy =
    uploadingAudio ||
    parsingMeta ||
    uploadingCover ||
    creating ||
    savingEdit ||
    uploadingEditCover

  useEffect(() => {
    if (!open) {
      if (previewDocked) {
        setPreviewDocked(false)
        onStopDraftPreview()
      }
      return
    }
    setFormError('')
    setEditingId(null)
  }, [open, previewDocked, onStopDraftPreview])

  // Sync live draft preview whenever docked and visual config / cover / metadata / audio URL changes
  useEffect(() => {
    if (!open || !previewDocked || !previewableAudioUrl) return
    onUpdateDraftPreview({
      audioUrl: previewableAudioUrl,
      title: title.trim() || audioFilename || '试听预览',
      artist: artist.trim() || '正在导入',
      coverUrl: coverPreviewUrl,
      visualConfig: newVisualConfig
    })
  }, [
    open,
    previewDocked,
    previewableAudioUrl,
    title,
    audioFilename,
    artist,
    coverPreviewUrl,
    newVisualConfig,
    onUpdateDraftPreview
  ])

  const handleNewVisualChange = setNewVisualConfig

  const handleToggleDockPreview = () => {
    if (previewDocked) {
      stopDockPreview()
      return
    }
    if (!previewableAudioUrl) return
    setPreviewDocked(true)
    setNewVisualExpanded(true)
    onStartDraftPreview({
      audioUrl: previewableAudioUrl,
      title: title.trim() || audioFilename || '试听预览',
      artist: artist.trim() || '正在导入',
      coverUrl: coverPreviewUrl,
      visualConfig: newVisualConfig
    })
  }

  const dialog = useDialog(() => {
    if (previewDocked) stopDockPreview()
    else if (!busy) handleRequestClose()
  }, !previewDocked)

  const uploadCoverImageFile = useCallback(
    async (rawFile: File, target: 'create' | 'edit', fromPaste = false) => {
      const normalizedFile = normalizeClipboardImageFile(rawFile)
      if (target === 'edit') {
        setUploadingEditCover(true)
        try {
          const [uploaded] = await uploadBlogMedia([normalizedFile])
          if (uploaded) {
            setEditCoverMediaId(uploaded.id)
            setEditCoverUrl(uploaded.thumbUrl || uploaded.url)
            showToast('success', fromPaste ? '已粘贴并更新封面' : '封面已上传')
          }
        } catch (err) {
          showToast('error', getErrorMessage(err, '封面上传失败'))
        } finally {
          setUploadingEditCover(false)
        }
        return
      }

      setUploadingCover(true)
      setFormError('')
      hasCustomCoverRef.current = true
      revokeActiveBlobUrl()
      const localCoverUrl = URL.createObjectURL(normalizedFile)
      blobUrlRef.current = localCoverUrl
      setCoverPreviewUrl(localCoverUrl)
      setEmbeddedCoverFile(normalizedFile)
      setCoverMediaId(null)
      try {
        const [uploaded] = await uploadBlogMedia([normalizedFile])
        if (uploaded && blobUrlRef.current === localCoverUrl) {
          setEmbeddedCoverFile(null)
          setCoverMediaId(uploaded.id)
          showToast('success', fromPaste ? '已粘贴并上传专辑封面' : '封面已上传')
        }
      } catch (err) {
        const msg = getErrorMessage(err, '封面上传失败')
        setFormError(msg)
        showToast('error', msg)
      } finally {
        setUploadingCover(false)
      }
    },
    [revokeActiveBlobUrl]
  )

  // Clipboard Ctrl+V image / GIF cover paste listener
  useEffect(() => {
    if (!open || typeof document === 'undefined') return

    const onPaste = (event: ClipboardEvent) => {
      if (busy) return
      const clipboard = event.clipboardData
      if (!clipboard) return

      let pastedImage: File | null = null
      if (clipboard.items && clipboard.items.length > 0) {
        for (let i = 0; i < clipboard.items.length; i += 1) {
          const item = clipboard.items[i]
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            pastedImage = item.getAsFile()
            if (pastedImage) break
          }
        }
      }
      if (!pastedImage && clipboard.files && clipboard.files.length > 0) {
        for (let i = 0; i < clipboard.files.length; i += 1) {
          const candidate = clipboard.files[i]
          if (candidate.type.startsWith('image/')) {
            pastedImage = candidate
            break
          }
        }
      }

      if (!pastedImage) return
      event.preventDefault()
      void uploadCoverImageFile(pastedImage, editingId ? 'edit' : 'create', true)
    }

    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [open, busy, editingId, uploadCoverImageFile])

  const resetAddForm = () => {
    if (previewDocked || draftPreviewActive) {
      setPreviewDocked(false)
      onStopDraftPreview()
    }
    revokeDraftAudioBlobUrl()
    revokeActiveBlobUrl()
    hasCustomCoverRef.current = false
    setDraftAudioUrl('')
    setUploadedAudioUrl('')
    setAudioMediaId('')
    setAudioFilename('')
    setDurationSec(null)
    setCoverMediaId(null)
    setCoverPreviewUrl(null)
    setEmbeddedCoverFile(null)
    setTitle('')
    setArtist('')
    setAlbum('')
    setLrcText('')
    setFormError('')
    setNewVisualConfig(normalizeTrackVisualConfig(DEFAULT_TRACK_VISUAL_CONFIG))
    setNewVisualExpanded(false)
    autoPopulatedRef.current = { title: '', artist: '', album: '', lrcText: '' }
  }

  const handleAudioFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const inferred = parseFilenameMeta(file.name)

    // Create local blob: URL IMMEDIATELY before awaiting R2 upload so live preview starts with zero wait!
    const prevDraftBlob = draftAudioBlobUrlRef.current
    const localUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : ''
    draftAudioBlobUrlRef.current = localUrl || null
    setDraftAudioUrl(localUrl)
    setUploadedAudioUrl('')
    setAudioMediaId('')
    setAudioFilename(file.name)
    if (previewDocked && localUrl) {
      onUpdateDraftPreview({
        audioUrl: localUrl,
        title: inferred.title || file.name
      })
    }
    if (prevDraftBlob && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(prevDraftBlob)
      } catch {
        // Ignore revoke errors.
      }
    }

    setUploadingAudio(true)
    setParsingMeta(true)
    setFormError('')

    // Start browser-side ID3 / Vorbis / MP4 tag & embedded cover extraction immediately
    const metaPromise = extractAudioMetadata(file)
      .then((extracted) => {
        const prevAuto = autoPopulatedRef.current

        const nextTitle = extracted.title || inferred.title || '未命名单曲'
        setTitle((prev) => {
          if (!prev.trim() || prev === prevAuto.title) {
            autoPopulatedRef.current.title = nextTitle
            return nextTitle
          }
          return prev
        })

        const nextArtist = extracted.artist || inferred.artist
        if (nextArtist) {
          setArtist((prev) => {
            if (!prev.trim() || prev === prevAuto.artist) {
              autoPopulatedRef.current.artist = nextArtist
              return nextArtist
            }
            return prev
          })
        }

        if (extracted.album) {
          setAlbum((prev) => {
            if (!prev.trim() || prev === prevAuto.album) {
              autoPopulatedRef.current.album = extracted.album
              return extracted.album
            }
            return prev
          })
        }

        if (extracted.lrcText) {
          setLrcText((prev) => {
            if (!prev.trim() || prev === prevAuto.lrcText) {
              autoPopulatedRef.current.lrcText = extracted.lrcText
              return extracted.lrcText
            }
            return prev
          })
        }

        if (extracted.durationSec) {
          setDurationSec(extracted.durationSec)
        }

        if (extracted.coverFile && extracted.coverPreviewUrl && !hasCustomCoverRef.current) {
          revokeActiveBlobUrl()
          blobUrlRef.current = extracted.coverPreviewUrl
          setEmbeddedCoverFile(extracted.coverFile)
          setCoverPreviewUrl(extracted.coverPreviewUrl)
        } else if (extracted.coverPreviewUrl && typeof URL !== 'undefined') {
          try {
            URL.revokeObjectURL(extracted.coverPreviewUrl)
          } catch {
            // Ignore revoke errors.
          }
        }

        return extracted
      })
      .finally(() => {
        setParsingMeta(false)
      })

    try {
      const [uploaded, detectedDuration, extracted] = await Promise.all([
        uploadBlogFile(file, 'audio'),
        probeLocalAudioDuration(file),
        metaPromise
      ])
      setAudioMediaId(uploaded.id)
      setUploadedAudioUrl(uploaded.url)
      setAudioFilename(file.name)
      setDurationSec(extracted.durationSec ?? detectedDuration)
      showToast(
        'success',
        extracted.coverFile ? '音频已上传，已自动提取内嵌封面与标签' : '音频已上传至 R2'
      )
    } catch (err) {
      const msg = getErrorMessage(err, '音频上传失败')
      setFormError(msg)
      showToast('error', msg)
    } finally {
      setUploadingAudio(false)
    }
  }

  const handleCoverFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    await uploadCoverImageFile(file, 'create', false)
  }

  const handleImportLrcFile = async (
    event: ChangeEvent<HTMLInputElement>,
    target: 'create' | 'edit'
  ) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      if (target === 'create') {
        setLrcText(text)
      } else {
        setEditLrcText(text)
      }
      const lineCount = parseLrc(text).length
      showToast('success', lineCount > 0 ? `已导入 ${lineCount} 行同步歌词` : '歌词文件已读取')
    } catch {
      showToast('error', '读取 .lrc 文件失败')
    }
  }

  const handleCreateTrack = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (!audioMediaId) {
      setFormError('请先上传音频文件')
      return
    }
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      setFormError('请填写歌曲标题')
      return
    }

    setCreating(true)
    setFormError('')
    try {
      let resolvedCoverMediaId = coverMediaId
      if (!resolvedCoverMediaId && embeddedCoverFile) {
        const [uploadedEmbedded] = await uploadBlogMedia([embeddedCoverFile])
        if (uploadedEmbedded) {
          resolvedCoverMediaId = uploadedEmbedded.id
        }
      }

      const nextSortOrder =
        tracks.length > 0 ? Math.max(...tracks.map((item) => item.sortOrder)) + 1 : 0
      await createBlogMusicTrack({
        title: cleanTitle,
        artist: artist.trim(),
        album: album.trim(),
        audioMediaId,
        coverMediaId: resolvedCoverMediaId,
        lrcText: lrcText.trim(),
        durationSec,
        sortOrder: nextSortOrder,
        visualConfig: normalizeTrackVisualConfig(newVisualConfig)
      })
      if (previewDocked || draftPreviewActive) {
        setPreviewDocked(false)
        onStopDraftPreview()
      }
      resetAddForm()
      await onTracksChanged()
      showToast('success', '已添加到博客歌单')
    } catch (err) {
      const msg = getErrorMessage(err, '创建歌曲失败')
      setFormError(msg)
      showToast('error', msg)
    } finally {
      setCreating(false)
    }
  }

  const editRequest = useRef(0)
  const startEditTrack = async (summary: BlogMusicTrack) => {
    const request = ++editRequest.current
    try {
      const track = await fetchBlogMusicTrack(summary.id)
      if (editRequest.current !== request) return
      setEditingId(track.id)
      setEditTitle(track.title)
      setEditArtist(track.artist)
      setEditAlbum(track.album)
      setEditLrcText(track.lrcText ?? '')
      setEditCoverMediaId(track.coverMediaId)
      setEditCoverUrl(track.coverUrl)
    } catch (error) {
      if (request === editRequest.current) showToast('error', getErrorMessage(error, '读取歌曲失败'))
    }
  }

  const handleEditCoverChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    await uploadCoverImageFile(file, 'edit', false)
  }

  const handleSaveEdit = async (trackId: string) => {
    if (!editTitle.trim() || savingEdit) return
    setSavingEdit(true)
    try {
      await updateBlogMusicTrack(trackId, {
        title: editTitle.trim(),
        artist: editArtist.trim(),
        album: editAlbum.trim(),
        coverMediaId: editCoverMediaId,
        lrcText: editLrcText.trim()
      })
      await onTracksChanged()
      setEditingId(null)
      showToast('success', '歌曲信息已更新')
    } catch (err) {
      showToast('error', getErrorMessage(err, '保存修改失败'))
    } finally {
      setSavingEdit(false)
    }
  }

  const handleMoveTrack = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction
    if (targetIndex < 0 || targetIndex >= tracks.length || busyTrackId) return

    const current = tracks[index]
    const neighbor = tracks[targetIndex]
    setBusyTrackId(current.id)
    try {
      const reordered = [...tracks]
      reordered[index] = neighbor
      reordered[targetIndex] = current
      await Promise.all(
        reordered.map((item, idx) =>
          item.sortOrder !== idx
            ? updateBlogMusicTrack(item.id, { sortOrder: idx })
            : Promise.resolve(item)
        )
      )
      await onTracksChanged()
    } catch (err) {
      showToast('error', getErrorMessage(err, '调整排序失败'))
    } finally {
      setBusyTrackId(null)
    }
  }

  const handleDeleteTrack = async (track: BlogMusicTrack) => {
    if (busyTrackId) return
    if (!window.confirm(`确定要从歌单删除「${track.title}」吗？`)) return

    setBusyTrackId(track.id)
    try {
      await deleteBlogMusicTrack(track.id)
      if (editingId === track.id) setEditingId(null)
      await onTracksChanged()
      showToast('success', '歌曲已删除')
    } catch (err) {
      showToast('error', getErrorMessage(err, '删除歌曲失败'))
    } finally {
      setBusyTrackId(null)
    }
  }

  if (!open || typeof document === 'undefined') return null

  const draftEffectMeta = getAmbientEffectMeta(newVisualConfig.effect)

  return createPortal(
    <div
      className={`blog-root blog-modal-backdrop blog-p2-modal-backdrop${
        previewDocked ? ' is-preview-docked' : ''
      }`}
      data-blog-theme={blogTheme}
      style={{ minHeight: 0, zIndex: 1030, ...portalStyle }}
      role="presentation"
      onMouseDown={(event) => {
        if (!previewDocked && event.target === event.currentTarget && !busy) {
          handleRequestClose()
        }
      }}
    >
      <section
        ref={dialog} data-watch-edits="" role="dialog"
        aria-modal={!previewDocked}
        aria-label={previewDocked ? '导入单曲实时预览与调参' : '管理博客歌单'}
        className={`blog-p2-manager-modal blog-p2-modal${previewDocked ? ' is-preview-docked' : ''}`}
      >
        <header className="blog-modal-header">
          <h2
            className="blog-modal-title"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}
          >
            <AppIcon name={previewDocked ? 'sparkles' : 'music'} size={17} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {previewDocked ? '实时背景调参预览' : '管理博客歌单'}
            </span>
            {!previewDocked && <span className="blog-floor-count">{tracks.length}</span>}
          </h2>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {previewDocked && (
              <button
                type="button"
                className="blog-btn blog-btn-subtle blog-btn-sm"
                onClick={stopDockPreview}
                title="退出侧边预览并返回完整管理窗口"
              >
                <span>退出实时预览</span>
              </button>
            )}
            <button
              type="button"
              className="blog-btn blog-btn-icon"
              aria-label="关闭"
              disabled={busy && !previewDocked}
              onClick={handleRequestClose}
            >
              <AppIcon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="blog-modal-body">
          {/* Add New Track Form */}
          <form className="blog-p2-manager-form" onSubmit={(e) => void handleCreateTrack(e)}>
            {previewDocked && (
              <div className="blog-tuner-dock-banner">
                <div className="blog-tuner-dock-banner-top">
                  <span className="blog-tuner-dock-live">
                    <span className="blog-tuner-dock-dot" aria-hidden="true" />
                    <span>全屏实时预览中</span>
                  </span>
                  <span className="blog-tuner-dock-r2">
                    {uploadingAudio
                      ? 'R2 后台上传中…'
                      : audioMediaId
                        ? 'R2 音频已就绪'
                        : '本地音频流'}
                  </span>
                </div>
                <TunerMiniPlayer
                  isPlaying={isPlaying}
                  fallbackDuration={durationSec ?? 0}
                  onTogglePlay={onTogglePlay}
                  onSeek={onSeek}
                  effectBadge={draftEffectMeta.name}
                />
              </div>
            )}

            {!previewDocked && (
              <div
                className="blog-p2-manager-section-title"
                style={{ justifyContent: 'space-between', width: '100%', flexWrap: 'wrap' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <AppIcon name="plus" size={14} />
                  <span>上传新单曲（R2 原生音频流 + 自动提取内嵌封面/标签）</span>
                </span>
                <span className="blog-paste-hint">支持 Ctrl+V 粘贴图片/GIF</span>
              </div>
            )}

            <div className="blog-p2-manager-upload-row">
              <div className="blog-p2-manager-cover-slot">
                {coverPreviewUrl ? (
                  <img src={coverPreviewUrl} alt="封面预览" />
                ) : (
                  <AppIcon name="music" size={22} />
                )}
              </div>

              <div className="blog-p2-manager-upload-actions">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="blog-btn blog-btn-subtle blog-btn-sm"
                    disabled={uploadingAudio || creating}
                    onClick={() => audioInputRef.current?.click()}
                  >
                    <AppIcon name="upload" size={14} />
                    <span>
                      {uploadingAudio
                        ? '上传音频中…'
                        : audioMediaId
                          ? '重新选择音频'
                          : '上传音频 *'}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="blog-btn blog-btn-subtle blog-btn-sm"
                    disabled={uploadingCover || creating}
                    onClick={() => coverInputRef.current?.click()}
                  >
                    <AppIcon name="image" size={14} />
                    <span>{uploadingCover ? '上传封面中…' : '上传封面'}</span>
                  </button>

                  {coverPreviewUrl && (
                    <button
                      type="button"
                      className="blog-btn blog-btn-ghost blog-btn-sm"
                      disabled={creating}
                      onClick={() => {
                        revokeActiveBlobUrl()
                        hasCustomCoverRef.current = false
                        setEmbeddedCoverFile(null)
                        setCoverMediaId(null)
                        setCoverPreviewUrl(null)
                      }}
                    >
                      清除封面
                    </button>
                  )}
                </div>

                {parsingMeta ? (
                  <span className="blog-audio-meta-status">
                    <AppIcon name="sparkles" size={13} />
                    <span>正在解析歌曲封面与标签…</span>
                  </span>
                ) : (
                  <span className="blog-field-hint">
                    {audioFilename
                      ? `已就绪：${audioFilename}${durationSec ? ` (${formatAudioTime(durationSec)})` : ''}${
                          embeddedCoverFile && !coverMediaId ? ' · 已提取内嵌专辑封面' : ''
                        }`
                      : '支持 MP3 / M4A / WAV / OGG / FLAC / WebM（最大 40 MB），封面支持 PNG / JPG / WebP / GIF'}
                  </span>
                )}
              </div>

              <input
                ref={audioInputRef}
                type="file"
                accept=".mp3,.m4a,.wav,.ogg,.flac,.webm,audio/*"
                hidden
                onChange={(e) => void handleAudioFileChange(e)}
              />
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                hidden
                onChange={(e) => void handleCoverFileChange(e)}
              />
            </div>

            <div className="blog-composer-grid">
              <label className="blog-field">
                <span className="blog-field-label">歌曲标题 *</span>
                <input
                  type="text"
                  className="blog-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="上传音频后自动填充"
                />
              </label>

              <label className="blog-field">
                <span className="blog-field-label">歌手 / 创作者</span>
                <input
                  type="text"
                  className="blog-input"
                  value={artist}
                  onChange={(e) => setArtist(e.target.value)}
                  placeholder="例如：坂本龙一"
                />
              </label>
            </div>

            <label className="blog-field">
              <span className="blog-field-label">所属专辑（选填）</span>
              <input
                type="text"
                className="blog-input"
                value={album}
                onChange={(e) => setAlbum(e.target.value)}
                placeholder="例如：Merry Christmas Mr. Lawrence"
              />
            </label>

            <div className="blog-field">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8
                }}
              >
                <span className="blog-field-label">LRC 同步歌词（选填）</span>
                <button
                  type="button"
                  className="blog-btn blog-btn-ghost blog-btn-sm"
                  disabled={creating}
                  onClick={() => lrcFileInputRef.current?.click()}
                >
                  <AppIcon name="upload" size={13} />
                  <span>导入 .lrc 文件</span>
                </button>
                <input
                  ref={lrcFileInputRef}
                  type="file"
                  accept=".lrc,.txt,text/plain"
                  hidden
                  onChange={(e) => void handleImportLrcFile(e, 'create')}
                />
              </div>
              <textarea
                className="blog-textarea"
                rows={4}
                value={lrcText}
                onChange={(e) => setLrcText(e.target.value)}
                placeholder={
                  '支持粘贴标准 LRC 时间轴，例如：\n[00:12.30] 第一句歌词\n[00:18.65] 第二句歌词'
                }
                style={{ fontFamily: 'var(--blog-font-mono)', fontSize: 12.5, minHeight: 88 }}
              />
            </div>

            <div className="blog-field blog-tuner-upload">
              <div className="blog-tuner-upload-head">
                <span className="blog-field-label">
                  {previewDocked
                    ? '实时调参（切换 15 款特效或拖动滑块立即生效）'
                    : '视觉氛围（支持导入时实时试听全屏特效并调参）'}
                </span>
                <div className="blog-tuner-upload-actions">
                  <button
                    type="button"
                    className={`blog-btn blog-btn-sm ${
                      previewDocked ? 'blog-btn-subtle' : 'blog-btn-primary'
                    } blog-tuner-preview-btn`}
                    disabled={(!previewableAudioUrl && !previewDocked) || creating}
                    onClick={handleToggleDockPreview}
                    title={
                      previewableAudioUrl
                        ? previewDocked
                          ? '退出全屏实时预览并恢复原播放状态'
                          : '立即播放当前选择音频，收起窗口到右侧边栏实时观看全屏特效'
                        : '请先选择音频文件即可开启实时试听与全屏特效调参'
                    }
                  >
                    <AppIcon name={previewDocked ? 'close' : 'play'} size={12} />
                    <span>{previewDocked ? '退出实时预览' : '试听并实时调参'}</span>
                  </button>
                  {!previewDocked && (
                    <button
                      type="button"
                      className="blog-btn blog-btn-ghost blog-btn-sm"
                      aria-expanded={newVisualExpanded}
                      onClick={() => setNewVisualExpanded((prev) => !prev)}
                    >
                      <AppIcon name={newVisualExpanded ? 'chevronDown' : 'chevronRight'} size={13} />
                      <span>{newVisualExpanded ? '收起精细调参' : '精细调参'}</span>
                    </button>
                  )}
                </div>
              </div>
              <VisualPresetChips
                value={newVisualConfig}
                onSelect={handleNewVisualChange}
                disabled={creating}
              />
              {(newVisualExpanded || previewDocked) && (
                <BlogVisualConfigEditor
                  value={newVisualConfig}
                  onChange={handleNewVisualChange}
                  getAudioFrame={getAudioFrame}
                  compact={!previewDocked}
                />
              )}
            </div>

            {formError && (
              <div className="blog-p2-inline-alert" role="alert">
                {formError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              {(previewableAudioUrl || audioMediaId || title || artist || album || lrcText || coverPreviewUrl) && (
                <button
                  type="button"
                  className="blog-btn blog-btn-ghost blog-btn-sm"
                  disabled={busy}
                  onClick={resetAddForm}
                >
                  清空表单
                </button>
              )}
              <button
                type="submit"
                className="blog-btn blog-btn-primary blog-btn-sm"
                disabled={busy || !audioMediaId}
                title={
                  uploadingAudio
                    ? '正在等待 R2 音频上传完成，您可先继续调参预览'
                    : undefined
                }
              >
                <AppIcon name="plus" size={14} />
                <span>
                  {creating ? '保存中…' : uploadingAudio ? '上传音频中…' : '加入歌单'}
                </span>
              </button>
            </div>
          </form>

          {/* Existing Playlist Tracks (hidden while docked so the drawer stays clean & focused) */}
          {!previewDocked && (
            <div className="blog-field">
              <span className="blog-field-label">当前歌单曲目（{tracks.length} 首）</span>

            {tracks.length === 0 ? (
              <div className="blog-p2-empty-hint">
                歌单还是空的，上传第一首歌后访客即可在全站左下角边听边逛。
              </div>
            ) : (
              <div className="blog-p2-track-list">
                {tracks.map((track, idx) => {
                  const isCurrent =
                    currentTrack?.trackId === track.id ||
                    currentTrack?.audioUrl === track.audioUrl
                  const activePlaying = isCurrent && isPlaying
                  const isEditing = editingId === track.id
                  const rowBusy = busyTrackId === track.id

                  return (
                    <div
                      key={track.id}
                      className={`blog-p2-track-item-wrap${isCurrent ? ' is-current' : ''}`}
                    >
                      <div className={`blog-p2-track-row${isCurrent ? ' is-active' : ''}`}>
                        <button
                          type="button"
                          className="blog-p2-track-play-btn"
                          onClick={() => {
                            if (isCurrent) onTogglePlay()
                            else onPlayPreview(track)
                          }}
                          title={activePlaying ? '暂停预览' : '播放预览'}
                          aria-label={activePlaying ? '暂停预览' : '播放预览'}
                        >
                          {track.coverUrl ? (
                            <img src={track.coverUrl} alt={track.title} />
                          ) : (
                            <span className="blog-p2-track-index">{idx + 1}</span>
                          )}
                          <span className="blog-p2-track-play-overlay">
                            <AppIcon name={activePlaying ? 'pause' : 'play'} size={13} />
                          </span>
                        </button>

                        <div className="blog-p2-track-meta">
                          <div className="blog-p2-track-name">
                            <span>{track.title}</span>
                            {track.hasLyrics && (
                              <span className="blog-p2-lrc-tag">LRC</span>
                            )}
                            {track.visualConfig && Object.keys(track.visualConfig).length > 0 && (
                              <span className="blog-p2-lrc-tag blog-tuner-track-tag">
                                {findMatchingVisualPreset(normalizeTrackVisualConfig(track.visualConfig))
                                  ?.label ??
                                  getAmbientEffectMeta(
                                    normalizeTrackVisualConfig(track.visualConfig).effect
                                  ).name}
                              </span>
                            )}
                          </div>
                          <div className="blog-p2-track-sub">
                            {track.artist || '未知歌手'}
                            {track.album ? ` · ${track.album}` : ''}
                            {track.durationSec ? ` · ${formatAudioTime(track.durationSec)}` : ''}
                          </div>
                        </div>

                        <div className="blog-p2-track-actions">
                          <button
                            type="button"
                            className="blog-btn blog-btn-subtle blog-btn-sm blog-tuner-row-btn"
                            disabled={rowBusy}
                            onClick={() => onOpenTuner(track)}
                            title="播放本曲并打开实时视觉调参面板"
                          >
                            调参
                          </button>
                          <button
                            type="button"
                            className="blog-btn blog-btn-icon blog-btn-sm"
                            disabled={idx === 0 || Boolean(busyTrackId)}
                            onClick={() => void handleMoveTrack(idx, -1)}
                            title="上移"
                            aria-label="上移"
                          >
                            <AppIcon name="arrowUp" size={14} />
                          </button>
                          <button
                            type="button"
                            className="blog-btn blog-btn-icon blog-btn-sm"
                            disabled={idx === tracks.length - 1 || Boolean(busyTrackId)}
                            onClick={() => void handleMoveTrack(idx, 1)}
                            title="下移"
                            aria-label="下移"
                          >
                            <AppIcon name="chevronDown" size={14} />
                          </button>
                          <button
                            type="button"
                            className="blog-btn blog-btn-icon blog-btn-sm"
                            disabled={rowBusy}
                            onClick={() => (isEditing ? setEditingId(null) : startEditTrack(track))}
                            title="编辑信息与歌词"
                            aria-label="编辑信息与歌词"
                          >
                            <AppIcon name="edit" size={14} />
                          </button>
                          <button
                            type="button"
                            className="blog-btn blog-btn-icon blog-btn-sm blog-btn-danger"
                            disabled={rowBusy}
                            onClick={() => void handleDeleteTrack(track)}
                            title="删除"
                            aria-label="删除"
                          >
                            <AppIcon name="trash" size={14} />
                          </button>
                        </div>
                      </div>

                      {isEditing && (
                        <div className="blog-p2-track-edit-box">
                          <div className="blog-composer-grid">
                            <label className="blog-field">
                              <span className="blog-field-label">标题 *</span>
                              <input
                                type="text"
                                className="blog-input"
                                value={editTitle}
                                onChange={(e) => setEditTitle(e.target.value)}
                              />
                            </label>
                            <label className="blog-field">
                              <span className="blog-field-label">歌手</span>
                              <input
                                type="text"
                                className="blog-input"
                                value={editArtist}
                                onChange={(e) => setEditArtist(e.target.value)}
                              />
                            </label>
                          </div>

                          <div className="blog-composer-grid" style={{ alignItems: 'end' }}>
                            <label className="blog-field">
                              <span className="blog-field-label">专辑</span>
                              <input
                                type="text"
                                className="blog-input"
                                value={editAlbum}
                                onChange={(e) => setEditAlbum(e.target.value)}
                              />
                            </label>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                flexWrap: 'wrap'
                              }}
                            >
                              <button
                                type="button"
                                className="blog-btn blog-btn-subtle blog-btn-sm"
                                disabled={uploadingEditCover}
                                onClick={() => editCoverInputRef.current?.click()}
                              >
                                <AppIcon name="image" size={13} />
                                <span>{uploadingEditCover ? '上传中…' : '更换封面'}</span>
                              </button>
                              {editCoverUrl && (
                                <button
                                  type="button"
                                  className="blog-btn blog-btn-ghost blog-btn-sm"
                                  onClick={() => {
                                    setEditCoverMediaId(null)
                                    setEditCoverUrl(null)
                                  }}
                                >
                                  移除封面
                                </button>
                              )}
                              <span className="blog-paste-hint">支持 Ctrl+V</span>
                              <input
                                ref={editCoverInputRef}
                                type="file"
                                accept="image/png,image/jpeg,image/webp,image/gif"
                                hidden
                                onChange={(e) => void handleEditCoverChange(e)}
                              />
                            </div>
                          </div>

                          <div className="blog-field">
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between'
                              }}
                            >
                              <span className="blog-field-label">LRC 歌词</span>
                              <button
                                type="button"
                                className="blog-btn blog-btn-ghost blog-btn-sm"
                                onClick={() => editLrcFileInputRef.current?.click()}
                              >
                                <AppIcon name="upload" size={12} />
                                <span>导入 .lrc</span>
                              </button>
                              <input
                                ref={editLrcFileInputRef}
                                type="file"
                                accept=".lrc,.txt,text/plain"
                                hidden
                                onChange={(e) => void handleImportLrcFile(e, 'edit')}
                              />
                            </div>
                            <textarea
                              className="blog-textarea"
                              rows={4}
                              value={editLrcText}
                              onChange={(e) => setEditLrcText(e.target.value)}
                              style={{ fontFamily: 'var(--blog-font-mono)', fontSize: 12 }}
                            />
                          </div>

                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                            <button
                              type="button"
                              className="blog-btn blog-btn-ghost blog-btn-sm"
                              disabled={savingEdit}
                              onClick={() => setEditingId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="blog-btn blog-btn-primary blog-btn-sm"
                              disabled={savingEdit || !editTitle.trim()}
                              onClick={() => void handleSaveEdit(track.id)}
                            >
                              <AppIcon name="check" size={13} />
                              <span>{savingEdit ? '保存中…' : '保存修改'}</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
            </div>
          )}
        </div>

        <footer className="blog-modal-footer">
          <span className="blog-field-hint">
            {previewDocked ? '可自由滚动左侧页面，观察毛玻璃卡片与背景融合度' : '页面切换时播放器持续不断流'}
          </span>
          <button
            type="button"
            className="blog-btn blog-btn-subtle"
            disabled={busy && !previewDocked}
            onClick={previewDocked ? stopDockPreview : handleRequestClose}
          >
            {previewDocked ? '返回列表' : '完成'}
          </button>
        </footer>
      </section>
    </div>,
    document.body
  )
}
