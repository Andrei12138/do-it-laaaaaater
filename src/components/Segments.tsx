import { useEffect, useRef, useState, type ReactNode } from 'react'

export function DelayedSkeleton() {
  const [visible, show] = useState(false)
  useEffect(() => {
    const id = setTimeout(() => show(true), 150)
    return () => clearTimeout(id)
  }, [])
  return visible ? <div className="loading-lines" role="status" aria-label="加载中" /> : null
}

// Keep measured space when a segment leaves the viewport so scrolling stays anchored.
export function Segment({ estimate, children }: { estimate: number, children: () => ReactNode }) {
  const node = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | null>(estimate)
  useEffect(() => {
    const el = node.current!
    if (!window.IntersectionObserver) { setHeight(null); return }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setHeight(null)
      else if (!el.contains(document.activeElement)) setHeight(el.offsetHeight)
    }, { rootMargin: '900px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return <div ref={node} style={{ height: height ?? 'auto' }}>{height === null && children()}</div>
}

export function segments<T>(items: T[], size = 40) {
  return Array.from({length: Math.ceil(items.length / size)}, (_,i) => items.slice(i * size, (i + 1) * size))
}

export function readPreference<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback }
  catch { return fallback }
}
