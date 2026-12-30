// @vitest-environment jsdom
import React, { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BlogMusicProvider, useBlogMusicActions } from '../src/blog-music'
import type { BlogMusicTrack } from '../src/blog-types'

const { fetchTracks, resume } = vi.hoisted(() => ({ fetchTracks: vi.fn(), resume: vi.fn() }))
vi.mock('../src/blog-api', () => ({ fetchBlogMusicTracks: fetchTracks }))
vi.mock('../src/pwa', () => ({ resumeMusic: resume, useUpdateActivity: vi.fn() }))

const tracks: BlogMusicTrack[] = ['a', 'b', 'c'].map((id, sortOrder) => ({
  id, title: id, audioUrl: '/' + id, audioMediaId: id, sortOrder,
  artist: '', album: '', coverUrl: null, coverMediaId: null, durationSec: null,
  hasLyrics: false, updatedAt: 0, createdAt: 0, visualConfig: {}
}))
let root: Root
let player: ReturnType<typeof useBlogMusicActions>
const play = vi.fn(async () => {})
function Probe() {
  player = useBlogMusicActions()
  return null
}
async function render(initialTracks?: BlogMusicTrack[]) {
  await act(async () => root.render(createElement(StrictMode, null,
    createElement(BlogMusicProvider, { isOwner: false, initialTracks, children: createElement(Probe) })
  )))
}

beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it.each([[0, 'a'], [0.5, 'b'], [0.999, 'c']] as const)('selects once without playing for sample %s', async (sample, id) => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(sample)
  await render(tracks)
  expect(player.currentTrack?.trackId).toBe(id)
  random.mockClear().mockReturnValue(sample === 0 ? 0.9 : 0)
  await render([...tracks])
  fetchTracks.mockResolvedValue({ tracks: tracks.map(t => ({ ...t, title: t.id + ' updated' })).reverse() })
  await act(() => player.refreshTracks())
  expect(player.currentTrack).toMatchObject({ trackId: id, title: id + ' updated' })
  expect(random).not.toHaveBeenCalled()
  expect(player.isPlaying).toBe(false)
  expect(document.querySelector('audio')?.paused).toBe(true)
  expect(play).not.toHaveBeenCalled()
})

it('waits for a nonempty playlist and keeps a manual selection on refresh', async () => {
  fetchTracks.mockResolvedValueOnce({ tracks: [] }).mockResolvedValue({ tracks })
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.9)
  await render()
  expect(player.currentTrack).toBeNull()
  await act(() => player.refreshTracks())
  expect(player.currentTrack?.trackId).toBe('c')
  random.mockClear()
  expect(play).not.toHaveBeenCalled()
  await act(async () => player.playTrack({ trackId: 'b', title: 'b', artist: '', audioUrl: '/b', coverUrl: null }))
  await act(() => player.refreshTracks())
  expect(player.currentTrack?.trackId).toBe('b')
  expect(random).not.toHaveBeenCalled()
  expect(play).toHaveBeenCalledTimes(1)
})

it('restores the track and position without playing', async () => {
  resume.mockReturnValue({ track: 'b', seconds: 12 })
  const random = vi.spyOn(Math, 'random')
  await render([])
  random.mockClear()
  await render(tracks)
  const audio = document.querySelector('audio')!
  act(() => { audio.dispatchEvent(new Event('loadedmetadata')) })
  expect(audio.dataset.track).toBe('b')
  expect(audio.currentTime).toBe(12)
  expect(random).not.toHaveBeenCalled()
  expect(play).not.toHaveBeenCalled()
})

it('falls back to a paused random track when the restored ID is missing', async () => {
  resume.mockReturnValue({ track: 'removed', seconds: 12 })
  fetchTracks.mockResolvedValue({ tracks })
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  await render()
  expect(player.currentTrack?.trackId).toBe('b')
  expect(play).not.toHaveBeenCalled()
})

it('keeps a standalone card playing when bootstrap arrives late', async () => {
  await act(async () => root.render(createElement(BlogMusicProvider, {
    isOwner: false, deferInitialFetch: true, children: createElement(Probe)
  })))
  await act(async () => player.playTrack({ title: 'card', artist: '', audioUrl: '/card', coverUrl: null }))
  await act(async () => root.render(createElement(BlogMusicProvider, {
    isOwner: false, initialTracks: tracks, children: createElement(Probe)
  })))
  fetchTracks.mockResolvedValue({ tracks })
  await act(() => player.refreshTracks())
  expect(player.currentTrack?.audioUrl).toBe('/card')
  expect(play).toHaveBeenCalledTimes(1)
})
