import type { AmbientStageProps } from '../BlogAmbientBackdrop'

export type Rgb = [number, number, number]

const rgb = (value: string) => value.split(',').map((channel) => Number(channel) / 255) as Rgb

export const mixRgb = (from: Rgb, to: Rgb, amount: number): Rgb => [
  from[0] + (to[0] - from[0]) * amount,
  from[1] + (to[1] - from[1]) * amount,
  from[2] + (to[2] - from[2]) * amount
]

export function stageColors({ palette, darkMode, immersive }: AmbientStageProps) {
  const base = rgb(darkMode ? '14, 14, 20' : '246, 246, 248')
  function tone(value: string): Rgb {
    const color = rgb(value)
    const luma = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]
    const low = darkMode ? 0.22 : 0.36
    const high = darkMode ? (immersive ? 0.72 : 0.56) : 0.8
    const target = Math.min(high, Math.max(low, luma))
    const muted = color.map(channel =>
      Math.min(1, Math.max(0, target + (channel - luma) * (immersive ? 0.86 : 0.62)))
    ) as Rgb
    return mixRgb(base, muted, immersive ? 0.82 : 0.55)
  }
  return {
    glowA: tone(palette.glowA), glowB: tone(palette.glowB), glowC: tone(palette.glowC),
    accent: tone(darkMode ? palette.accentDarkRgb : palette.accentLightRgb), base
  }
}

export function createStageColors(initial: AmbientStageProps) {
  let { palette, darkMode } = initial
  let current = stageColors(initial)
  let from = current
  let target = current
  let start: number | undefined
  return (props: AmbientStageProps, now: number) => {
    if (palette !== props.palette || darkMode !== props.darkMode) {
      ({ palette, darkMode } = props)
      from = current
      target = stageColors(props)
      start = now
    }
    if (props.reducedMotion || (start !== undefined && now - start >= 500)) {
      start = undefined
      return current = target
    }
    if (start === undefined) return current
    const progress = Math.max(0, now - start) / 500
    const blend = progress * progress * (3 - 2 * progress)
    return current = {
      glowA: mixRgb(from.glowA, target.glowA, blend), glowB: mixRgb(from.glowB, target.glowB, blend),
      glowC: mixRgb(from.glowC, target.glowC, blend), accent: mixRgb(from.accent, target.accent, blend),
      base: mixRgb(from.base, target.base, blend)
    }
  }
}

const layerColors = new WeakMap<HTMLElement, ReturnType<typeof createStageColors>>()

export function getStageColors(node: HTMLElement, initial: AmbientStageProps) {
  const layer = node.parentElement ?? node
  let colors = layerColors.get(layer)
  if (!colors) {
    colors = createStageColors(initial)
    layerColors.set(layer, colors)
  }
  return colors
}

export function createStageMotion() {
  let frameMs = 0
  let impulse = 0
  let bass = 0
  let mid = 0
  let treble = 0
  const output = { frameMs, impulse, bass, mid, treble }
  return (props: AmbientStageProps, elapsed: number, pace = 1, frameTime?: number) => {
    const frame = props.reducedMotion ? undefined : props.getAudioFrame?.(frameTime)
    const boost = props.config.audioReactivity * (props.immersive ? 1 : 0.48)
    const damp = (current: number, value: number) => {
      const target = frame?.active ? value : 0
      const tau = target > current ? (props.immersive ? 48 : 130) : (props.immersive ? 240 : 420)
      return current + (target - current) * (1 - Math.exp(-elapsed / tau))
    }
    impulse = damp(impulse, Math.max(frame?.transient ?? 0, frame?.beatPulse ?? 0))
    bass = damp(bass, frame?.bass ?? 0)
    mid = damp(mid, frame?.mid ?? 0)
    treble = damp(treble, frame?.treble ?? 0)
    if (!props.reducedMotion) {
      frameMs += elapsed * pace * props.config.speed * (props.immersive ? 0.86 : 0.49) * (1 + impulse * boost * 0.22)
    }
    output.frameMs = frameMs
    output.impulse = Math.min(1.65, impulse * boost)
    output.bass = bass * boost
    output.mid = mid * boost
    output.treble = treble * boost
    return output
  }
}
