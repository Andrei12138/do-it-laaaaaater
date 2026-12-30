import { useEffect, useSyncExternalStore } from 'react'

let waitingWorker: ServiceWorker | null = null
const listeners = new Set<() => void>()

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

export type PwaInstallMode = 'prompt' | 'ios-guide' | 'installed' | 'unavailable'

let installPrompt: InstallPromptEvent | null = null
const installListeners = new Set<() => void>()

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
}

function isIosLike() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function installMode(): PwaInstallMode {
  if (isStandalone()) return 'installed'
  if (installPrompt) return 'prompt'
  if (isIosLike()) return 'ios-guide'
  return 'unavailable'
}

function publishInstall() {
  installListeners.forEach((listener) => listener())
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    installPrompt = event as InstallPromptEvent
    publishInstall()
  })
  window.addEventListener('appinstalled', () => {
    installPrompt = null
    publishInstall()
  })
  window.matchMedia('(display-mode: standalone)').addEventListener?.('change', publishInstall)
}

export function usePwaInstall() {
  return useSyncExternalStore(
    (listener) => {
      installListeners.add(listener)
      return () => installListeners.delete(listener)
    },
    installMode,
    () => 'unavailable' as PwaInstallMode
  )
}

export async function requestPwaInstall() {
  if (!installPrompt) return 'unavailable' as const
  const prompt = installPrompt
  await prompt.prompt()
  const choice = await prompt.userChoice
  if (choice.outcome === 'accepted') installPrompt = null
  publishInstall()
  return choice.outcome
}

function announce(worker: ServiceWorker) {
  waitingWorker = worker
  listeners.forEach((listener) => listener())
}

export function subscribePwaUpdate(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function hasPwaUpdate() {
  return Boolean(waitingWorker)
}

type Activity = 'editing' | 'uploading' | 'playing'
const activity = { editing: 0, uploading: 0, playing: 0 }
const observers = new Set<() => void>()

export function begin(kind: Activity) {
  activity[kind]++
  observers.forEach(fn => fn())
  return () => {
    activity[kind]--
    observers.forEach(fn => fn())
  }
}

export function useUpdateActivity(kind: Activity, active: boolean) {
  useEffect(() => active ? begin(kind) : undefined, [kind, active])
}

export async function watchUpload<T>(task: () => Promise<T>) {
  const finish = begin('uploading')
  try { return await task() } finally { finish() }
}

export function updateBlocked() {
  return Boolean(activity.editing || activity.uploading)
}

export function updateNotice() {
  return [
    activity.editing && '有未保存的编辑，请先保存',
    activity.uploading && '上传中，请等待完成',
    activity.playing && '更新将暂停音乐，刷新后可手动续播'
  ].filter(Boolean).join('。')
}

export function useUpdateNotice() {
  return useSyncExternalStore(subscribeActivity, updateNotice, () => '')
}

function subscribeActivity(fn: () => void) {
  observers.add(fn)
  return () => { observers.delete(fn) }
}

const resumeKey = 'vinyl.update.v1'
type Snapshot = { route: string; y: number; track: string; seconds: number; at: number }

export function readResume(storage: Storage, route: string, now: number): Snapshot | null {
  try {
    const raw = storage.getItem(resumeKey)
    storage.removeItem(resumeKey)
    if (!raw) return null
    const state = JSON.parse(raw)
    if (state.route !== route || !Number.isFinite(state.at) || Math.abs(now - state.at) > 120000 ||
        !Number.isFinite(state.y) || state.y < 0 || typeof state.track !== 'string' ||
        !Number.isFinite(state.seconds) || state.seconds < 0) return null
    return state
  } catch { return null }
}

export function saveResume(storage: Storage, state: Snapshot) {
  storage.setItem(resumeKey, JSON.stringify(state))
}

const route = () => location.pathname + location.search + location.hash
let resume: Snapshot | null = null

export function restoreUpdate() {
  try { resume = readResume(sessionStorage, route(), Date.now()) } catch { return }
  const saved = resume
  if (!saved?.y) return
  const stop = () => {
    observer.disconnect()
    window.removeEventListener('pointerdown', stop)
    window.removeEventListener('wheel', stop)
    window.removeEventListener('keydown', stop)
  }
  const observer = new ResizeObserver(() => {
    if (route() !== saved.route) return stop()
    window.scrollTo(0, saved.y)
    if (Math.abs(window.scrollY - saved.y) < 2) stop()
  })
  observer.observe(document.body)
  window.addEventListener('pointerdown', stop)
  window.addEventListener('wheel', stop)
  window.addEventListener('keydown', stop)
  setTimeout(stop, 8000)
}

export function resumeMusic() {
  return resume && resume.route === route() && Date.now() - resume.at < 120000 ? resume : null
}

export function applyPwaUpdate() {
  if (!waitingWorker || updateBlocked()) return
  const reload = () => {
    if (updateBlocked()) return
    const audio = document.querySelector<HTMLAudioElement>('audio[data-track]')
    try {
      saveResume(sessionStorage, {
        route: route(), y: window.scrollY, at: Date.now(),
        track: audio?.dataset.track ?? '', seconds: audio?.currentTime ?? 0
      })
    } catch { /* Storage can be disabled. */ }
    window.location.reload()
  }
  // Editing may have started between activation and controllerchange.
  if (waitingWorker.state === 'activated') return reload()
  navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true })
  waitingWorker.postMessage({ type: 'SKIP_WAITING' })
}

export async function registerPwa() {
  const loopback = location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname === '::1'
  if (!('serviceWorker' in navigator) || (location.protocol !== 'https:' && !loopback)) return
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    if (registration.waiting && navigator.serviceWorker.controller) announce(registration.waiting)
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing
      if (!worker) return
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) announce(worker)
      })
    })
  } catch {
    // The web app remains fully usable when installation is unavailable.
  }
}
