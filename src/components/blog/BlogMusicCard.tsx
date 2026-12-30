import { useContext, useEffect, useRef, useState } from 'react'
import { MusicCardContext, useBlogMusicProgress } from '../../blog-music'
import type { BlogPostMusic } from '../../blog-types'
import { AppIcon } from '../AppIcon'

export interface BlogMusicCardProps {
  music: BlogPostMusic
}

function getSafeMediaUrl(raw: string | null | undefined): string {
  const cleaned = (raw || '').trim()
  if (!cleaned) return ''
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return cleaned
  if (/^https?:\/\//i.test(cleaned)) return cleaned
  return ''
}

function Lyric({ artist }: { artist: string }) {
  return <>{useBlogMusicProgress().currentLyricLine || artist}</>
}

export function BlogMusicCard({ music }: BlogMusicCardProps) {
  const musicCtx = useContext(MusicCardContext)
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null)
  const [fallbackPlaying, setFallbackPlaying] = useState(false)
  const [coverFailed, setCoverFailed] = useState(false)

  useEffect(() => {
    setCoverFailed(false)
    setFallbackPlaying(false)
  }, [music.audioUrl, music.coverUrl])

  const safeAudioUrl = getSafeMediaUrl(music.audioUrl)
  const safeCoverUrl = !coverFailed ? getSafeMediaUrl(music.coverUrl) : ''
  if (!safeAudioUrl) return null

  const isSameGlobalTrack = Boolean(
    (music.trackId && musicCtx?.id === music.trackId) || musicCtx?.url === safeAudioUrl
  )
  const isPlaying = musicCtx ? Boolean(isSameGlobalTrack && musicCtx.playing) : fallbackPlaying

  const handleTogglePlay = () => {
    if (musicCtx) {
      if (isSameGlobalTrack) {
        musicCtx.toggle()
        return
      }
      musicCtx.play({ ...music, audioUrl: safeAudioUrl })
      return
    }

    const audio = fallbackAudioRef.current
    if (!audio) return
    if (audio.paused) {
      void audio.play().catch(() => {
        setFallbackPlaying(false)
      })
    } else {
      audio.pause()
    }
  }

  const displayTitle = music.title?.trim() || '未命名曲目'
  const displayArtist = music.artist?.trim() || '未知艺术家'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        className={`blog-p2-music-card${isPlaying ? ' is-playing' : ''}`}
        role="group"
        aria-label={`音乐卡片：${displayTitle}`}
      >
        <div className="blog-p2-music-card-cover">
          {safeCoverUrl ? (
            <img
              src={safeCoverUrl}
              alt={displayTitle}
              loading="lazy"
              onError={() => setCoverFailed(true)}
            />
          ) : (
            <AppIcon name="music" size={22} />
          )}
          <button
            type="button"
            className="blog-p2-music-card-play"
            aria-label={isPlaying ? `暂停 ${displayTitle}` : `播放 ${displayTitle}`}
            onClick={(event) => {
              event.stopPropagation()
              handleTogglePlay()
            }}
          >
            <AppIcon name={isPlaying ? 'pause' : 'play'} size={15} />
          </button>
        </div>

        <div className="blog-p2-music-card-info">
          <div className="blog-p2-music-card-title" title={displayTitle}>
            {displayTitle}
          </div>
          <div className="blog-p2-music-card-artist" title={displayArtist}>
            {isPlaying && musicCtx ? <Lyric artist={displayArtist} /> : displayArtist}
          </div>
        </div>
      </div>

      {!musicCtx && (
        <audio
          ref={fallbackAudioRef}
          hidden
          preload="metadata"
          src={safeAudioUrl}
          onPlay={() => setFallbackPlaying(true)}
          onPause={() => setFallbackPlaying(false)}
          onEnded={() => setFallbackPlaying(false)}
          style={{ width: '100%', maxWidth: 360, height: 34 }}
        />
      )}
    </div>
  )
}
