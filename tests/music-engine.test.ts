import { loadLyrics } from '../src/blog-api'
import type { BlogMusicTrack } from '../src/blog-types'
import { describe, expect, it, vi } from 'vitest'
import { playbackEngine, seekGesture, type Playback } from '../src/music-playback'
import { accentRoles, colorContrast, computePaletteFromPixels } from '../src/blog-ambient'

it('切歌和暂停后忽略先前的异步结果', async () => {
  const update = vi.fn<(value: Playback) => void>()
  const engine = playbackEngine(update)
  let reject!: (error: Error) => void
  const old = engine.play({ paused: false, play: () => new Promise<void>((_, fail) => { reject = fail }) })
  engine.source()
  await engine.play({ paused: false, play: async () => {} })
  reject(new Error('old'))
  await old
  expect(update).toHaveBeenLastCalledWith({ state: 'playing' })
  const late = engine.play({ paused: false, play: async () => {} })
  engine.transition('paused')
  await late
  expect(update).toHaveBeenLastCalledWith({ state: 'paused' })
})

it.each(['AbortError', 'NotAllowedError', 'NotSupportedError'])('播放失败分类 %s', async name => {
  const update = vi.fn()
  await playbackEngine(update).play({ paused: true, play: async () => { throw new DOMException('', name) } })
  const result = update.mock.lastCall![0]
  expect(result.state).toBe(name === 'AbortError' ? 'paused' : 'error')
  if (name === 'NotAllowedError') expect(result.reason).toContain('自动播放')
  if (name === 'NotSupportedError') expect(result.reason).toContain('格式')
})

it('键盘即时跳转，拖动仅允许同一指针提交一次', () => {
  const gesture = seekGesture()
  expect(gesture.dragging()).toBe(false)
  gesture.start(42)
  expect(gesture.dragging()).toBe(true)
  expect(gesture.finish(2)).toBe(false)
  expect(gesture.finish(42)).toBe(true)
  expect(gesture.finish(42)).toBe(false)
  expect(gesture.dragging()).toBe(false)
})

describe('封面主题', () => {
  it.each([[255,255,0], [254,253,251], [10,11,12], [15,24,255], [0,255,255]])('RGB %i %i %i', (r,g,b) => {
    const palette = computePaletteFromPixels(new Uint8ClampedArray(Array(256).fill([r,g,b,255]).flat()))
    for (const bg of ['#0f1012', '#16171b', '#24252a', '#ffffff', '#f2f3f5']) {
      const roles = accentRoles(palette, !bg.startsWith('#f'))
      expect(colorContrast(roles['--accent-text'], bg)).toBeGreaterThanOrEqual(4.5)
      expect(colorContrast(roles['--accent'], bg)).toBeGreaterThanOrEqual(3)
      expect(colorContrast(roles['--accent-solid'], bg)).toBeGreaterThanOrEqual(3)
      expect(colorContrast(roles['--on-accent'], roles['--accent-solid'])).toBeGreaterThanOrEqual(4.5)
    }
  })
})

it('歌词请求按曲目和更新时间去重，无歌词时跳过', async () => {
  const fetcher = vi.fn(async () => Response.json({ lrcText: 'test', updatedAt: 1 }))
  vi.stubGlobal('fetch', fetcher)
  try {
    const track = { id: 'a', updatedAt: 1, hasLyrics: true } as BlogMusicTrack
    expect(await Promise.all([loadLyrics(track), loadLyrics(track)])).toEqual(['test','test'])
    await loadLyrics(track)
    expect(fetcher).toHaveBeenCalledTimes(1)
    await loadLyrics({ ...track, updatedAt: 2 })
    await loadLyrics({ ...track, id: 'b' })
    await loadLyrics({ ...track, id: 'c', hasLyrics: false })
    expect(fetcher).toHaveBeenCalledTimes(3)
  } finally {
    vi.unstubAllGlobals()
  }
})
