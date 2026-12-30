export type PlaybackState = 'idle' | 'loading' | 'playing' | 'buffering' | 'paused' | 'error' | 'ended'
export type Playback = { state: PlaybackState; reason?: string }

export function playbackEngine(update: (value: Playback) => void) {
  let sequence = 0
  function transition(state: PlaybackState, reason?: string) {
    if (['idle', 'error', 'ended', 'paused'].includes(state)) sequence++
    update({ state, reason })
  }
  return {
    transition,
    source() {
      sequence++
      transition('loading')
    },
    async play(audio: Pick<HTMLAudioElement, 'play' | 'paused'>) {
      const request = ++sequence
      transition('loading')
      try {
        await audio.play()
        if (request === sequence && !audio.paused) transition('playing')
      } catch (error) {
        if (request !== sequence) return
        const name = (error as Error)?.name
        if (name === 'AbortError') transition('paused')
        else transition('error', name === 'NotAllowedError'
          ? '浏览器阻止了自动播放，请点击重试'
          : '无法播放，请检查网络或音频格式')
      }
    }
  }
}

export function seekGesture() {
  let pointer: number | null = null
  return {
    start(id: number) { pointer = id },
    dragging() { return pointer !== null },
    finish(id: number) {
      if (pointer !== id) return false
      pointer = null
      return true
    }
  }
}
