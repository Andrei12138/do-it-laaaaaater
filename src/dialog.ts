import { begin } from './pwa'
import { useCallback, useRef } from 'react'

const layers: HTMLElement[] = []
let overflow = ''

export function tabDestination<T>(items: T[], active: T | null, reverse: boolean) {
  const index = active === null ? -1 : items.indexOf(active)
  if (index < 0) return reverse ? items.at(-1) : items[0]
  if (reverse && index === 0) return items.at(-1)
  if (!reverse && index === items.length - 1) return items[0]
}

export function attachDialog(node: HTMLElement, close: () => void, lock: boolean) {
  const previous = document.activeElement as HTMLElement | null
  let finish: (() => void) | undefined
  const edit = (event: Event) => {
    const target = event.target
    if (target instanceof HTMLElement && target.matches('textarea, select, input:not([type=range],[type=search]), [contenteditable=true]')) {
      finish ??= begin('editing')
    }
  }
  if (node.hasAttribute('data-watch-edits')) node.addEventListener('input', edit)
  layers.push(node)
  if (lock) {
    if (!layers.some(other => other !== node && other.hasAttribute('data-scroll-lock'))) {
      overflow = document.body.style.overflow
    }
    node.dataset.scrollLock = ''
    document.body.style.overflow = 'hidden'
  }
  node.tabIndex = -1
  const controls = () => Array.from(node.querySelectorAll<HTMLElement>(
    'button, a[href], input, textarea, select, summary, [tabindex], [contenteditable=true]'
  )).filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
  const keydown = (event: KeyboardEvent) => {
    if (layers.at(-1) !== node || event.defaultPrevented || event.isComposing) return
    const popup = event.target instanceof Element && event.target.closest('[role="menu"],[role="dialog"]')
    if (popup && popup !== node && !layers.includes(popup as HTMLElement)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
    } else if (event.key === 'Tab' && node.getAttribute('aria-modal') === 'true') {
      const items = controls()
      const next = items.length ? tabDestination(items, document.activeElement as HTMLElement, event.shiftKey) : node
      if (next) {
        event.preventDefault()
        next.focus()
      }
    }
  }
  document.addEventListener('keydown', keydown)
  if (!node.contains(previous)) (controls()[0] ?? node).focus({ preventScroll: true })
  return () => {
    node.removeEventListener('input', edit)
    finish?.()
    document.removeEventListener('keydown', keydown)
    const top = layers.at(-1) === node
    layers.splice(layers.indexOf(node), 1)
    if (lock) {
      delete node.dataset.scrollLock
      if (!layers.some(other => other.hasAttribute('data-scroll-lock'))) document.body.style.overflow = overflow
    }
    if (top && previous?.isConnected) previous.focus({ preventScroll: true })
  }
}

export function useDialog(close: () => void, lock = true) {
  const latest = useRef(close)
  latest.current = close
  return useCallback((node: HTMLElement | null) => {
    if (node) return attachDialog(node, () => latest.current(), lock)
  }, [lock])
}
