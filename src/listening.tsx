import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { BlogMusicTrack } from './blog-types'

export const budgets = {
  high: { fps: 60, pixels: 2_200_000 },
  standard: { fps: 30, pixels: 1_200_000 },
  eco: { fps: 24, pixels: 600_000 },
  static: { fps: 0, pixels: 0 }
}
type Quality = keyof typeof budgets | 'auto'
type Mode = '顺序循环' | '单曲循环' | '随机播放'

export function qualityFor(choice: Quality, phone: boolean, immersive: boolean) {
  return choice !== 'auto' ? choice : immersive ? 'high' : phone ? 'eco' : 'standard'
}

export function nextIndex(index: number, count: number, shuffle: boolean, random = Math.random) {
  if (index < 0 || count < 2) return 0
  return (index + 1 + (shuffle ? Math.floor(random() * (count - 1)) : 0)) % count
}

export function useListening(immersive: boolean) {
  const [mode, setMode] = useState<Mode>('顺序循环')
  const [choice, setChoice] = useState<Quality>(() => {
    try {
      const saved = localStorage.getItem('music.quality')
      if (saved && Object.hasOwn(budgets, saved)) return saved as Quality
    } catch { /* Session only */ }
    return 'auto'
  })
  const [phone, setPhone] = useState(() => globalThis.matchMedia?.('(max-width: 768px)').matches ?? false)
  useEffect(() => {
    const mq = matchMedia('(max-width: 768px)')
    const resize = () => setPhone(mq.matches)
    mq.addEventListener('change', resize)
    return () => mq.removeEventListener('change', resize)
  }, [])
  return useMemo(() => ({ mode, setMode, quality: qualityFor(choice, phone, immersive), choice, setChoice }), [mode, choice, phone, immersive])
}

export const Listening = createContext<ReturnType<typeof useListening> | null>(null)

export function ListeningOptions() {
  const prefs = useContext(Listening)!
  return <div className="listening-options">
    <select aria-label="播放模式" value={prefs.mode} onChange={e => prefs.setMode(e.target.value as Mode)}>
      {['顺序循环','单曲循环','随机播放'].map(label => <option key={label}>{label}</option>)}
    </select>
    <select aria-label="画质" value={prefs.choice} onChange={e => {
      prefs.setChoice(e.target.value as Quality)
      try { localStorage.setItem('music.quality', e.target.value) } catch { /* Session only */ }
    }}>
      <option value="auto">自动画质</option><option value="high">高画质</option>
      <option value="standard">标准</option><option value="eco">节能</option><option value="static">静态</option>
    </select>
  </div>
}

export function useQueue(tracks: BlogMusicTrack[]) {
  const [query, search] = useState('')
  const [artist, filter] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const list = tracks.filter(t => (!artist || t.artist === artist) &&
    [t.title, t.artist].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const tools = <div className="queue-tools" ref={ref}>
    <input type="search" placeholder="搜索歌单" value={query} onChange={e => search(e.target.value)} />
    <select aria-label="歌手" value={artist} onChange={e => filter(e.target.value)}>
      <option value="">全部歌手</option>
      {Array.from(new Set(tracks.map(t => t.artist))).filter(Boolean).map(a => <option key={a}>{a}</option>)}
    </select>
    <button type="button" onClick={() => {
      search('')
      filter('')
      requestAnimationFrame(() => ref.current?.parentElement?.querySelector('.blog-p2-track-row.is-active,.blog-immersion-playlist-item.is-active')?.scrollIntoView({ block: 'center' }))
    }}>定位当前曲目</button>
  </div>
  return { tools, list }
}

export function useLyricBrowse(key?: string) {
  const [paused, pause] = useState(false)
  const timer = useRef(0)
  const follow = () => { clearTimeout(timer.current); pause(false) }
  const hold = () => {
    clearTimeout(timer.current)
    pause(true)
    timer.current = window.setTimeout(follow, 4000)
  }
  useEffect(() => {
    pause(false)
    return () => clearTimeout(timer.current)
  }, [key])
  return {
    paused,
    events: { onWheel: hold, onTouchMove: hold, onPointerDown: (e: React.PointerEvent) => { if (e.target === e.currentTarget) hold() },
      onPointerMove: (e: React.PointerEvent) => { if (e.buttons) hold() } },
    button: paused && <button type="button" className="resume-lyrics" onClick={follow}>回到当前歌词</button>
  }
}

export function Sleeve({src, title}: {src: string, title: string}) {
  const [previous, setPrevious] = useState(src)
  return <><img className="sleeve-back" src={previous} alt="" />
    <img key={src} className="sleeve-front" src={src} alt={title}
      onAnimationEnd={() => setPrevious(src)} /></>
}
