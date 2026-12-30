import { useContext } from 'react'
import { Listening, budgets } from '../../listening'
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties
} from 'react'
import {
  DEFAULT_AMBIENT_PALETTE,
  getAmbientEffectMeta,
  normalizeTrackVisualConfig,
  type AudioAnalysisFrame,
  type BlogAmbientEffectId,
  type BlogAmbientMode,
  type BlogAmbientPalette,
  type BlogTrackVisualConfig
} from '../../blog-ambient'

export interface AmbientStageProps {
  budget?: typeof budgets[keyof typeof budgets]
  effect: BlogAmbientEffectId
  immersive?: boolean
  darkMode: boolean
  palette: BlogAmbientPalette
  config: BlogTrackVisualConfig
  reducedMotion: boolean
  getAudioFrame?: (frameTime?: number) => AudioAnalysisFrame
  onFallback?: () => void
  onRecovered?: () => void
}

export interface BlogAmbientBackdropProps {
  mode: BlogAmbientMode
  active: boolean
  immersive?: boolean
  darkMode: boolean
  palette: BlogAmbientPalette | null
  /** Zero-allocation DSP frame provider (BlogMusicProvider#getAudioFrame). */
  getAudioFrame?: (frameTime?: number) => AudioAnalysisFrame
  /** Live per-track tuning (effect, 6 DSP sliders, 5 physical shader sliders). */
  visualConfig?: BlogTrackVisualConfig | null
}

const PaperShaderStage = lazy(() => import('./ambient/PaperShaderStage'))
const ReactBitsStage = lazy(() => import('./ambient/ReactBitsStage'))

function readReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function BlogAmbientBackdrop({
  immersive = false,
  mode,
  active,
  darkMode,
  palette,
  getAudioFrame,
  visualConfig
}: BlogAmbientBackdropProps) {
  const quality = useContext(Listening)?.quality ?? 'standard'
  const isVisible = active && mode !== 'minimal'

  // Keep stage mounted through the 700ms CSS fade-out, and load zero shader JS until active is true
  const [motionRunning, setMotionRunning] = useState<boolean>(isVisible)
  const [reducedMotion, setReducedMotion] = useState<boolean>(readReducedMotion)

  const cfg = useMemo(() => normalizeTrackVisualConfig(visualConfig), [visualConfig])
  const [{ effect, theme }, setScene] = useState({ effect: cfg.effect, theme: darkMode })
  const [ready, setReady] = useState(false)
  // These shaders use separate lighting equations for day and night.
  const splitLighting = ['prism', 'light-rays', 'aurora', 'liquid-chrome', 'iridescence'].includes(effect)
  const changing = cfg.effect !== effect || (splitLighting && theme !== darkMode)
  const dynamic = quality !== 'static' && !reducedMotion

  useEffect(() => {
    if (!changing) return
    const timer = window.setTimeout(() => {
      setReady(false)
      setScene({ effect: cfg.effect, theme: darkMode })
    }, motionRunning && dynamic ? 370 : 0)
    return () => window.clearTimeout(timer)
  }, [changing, cfg.effect, darkMode, motionRunning, dynamic])

  useEffect(() => {
    if (!motionRunning || !dynamic) setReady(false)
  }, [motionRunning, dynamic, quality])
  const effectivePalette = palette ?? DEFAULT_AMBIENT_PALETTE

  useEffect(() => {
    if (isVisible) {
      setMotionRunning(true)
      return
    }
    const timer = globalThis.setTimeout(() => {
      setMotionRunning(false)
    }, 740)
    return () => globalThis.clearTimeout(timer)
  }, [isVisible])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReducedMotion(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const handleFallback = useCallback(() => setReady(false), [])
  const handleRecovered = useCallback(() => setReady(true), [])
  const StageComponent = getAmbientEffectMeta(effect).group === 'paper' && effect !== 'mesh-gradient'
    ? PaperShaderStage : ReactBitsStage

  const layerStyle = {
    '--ambient-tone': `rgb(${darkMode ? effectivePalette.accentDarkRgb : effectivePalette.accentLightRgb})`
  } as CSSProperties

  return (
    <div
      className={`blog-ambient-layer ${darkMode ? 'is-dark' : 'is-light'}${
        isVisible ? ' is-active' : ''
      }`}
      aria-hidden="true"
    >
      <div
        className={`blog-ambient-stage${isVisible ? ' is-visible' : ''}`}
        style={{ ...layerStyle, opacity: cfg.opacity }}
      >
        {motionRunning && dynamic && (
          <div className={`blog-ambient-renderer${ready && !changing ? ' is-ready' : ''}`}>
            <Suspense fallback={null}>
              <StageComponent key={effect + quality + (splitLighting ? String(theme) : '')} budget={budgets[quality]}
                effect={effect}
                immersive={immersive}
                darkMode={splitLighting ? theme : darkMode}
                palette={effectivePalette}
                config={cfg}
                reducedMotion={reducedMotion}
                getAudioFrame={getAudioFrame}
                onFallback={handleFallback}
                onRecovered={handleRecovered}
              />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  )
}
