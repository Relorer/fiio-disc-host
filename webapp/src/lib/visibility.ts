/**
 * Shared page-visibility helper so animations, lyric clocks, visualizers, and
 * background network tasks pause while the tab or phone browser is hidden.
 */
export function isPageVisible(): boolean {
  if (typeof document === 'undefined') return true
  return !document.hidden
}

export function onPageVisibilityChange(callback: (visible: boolean) => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => undefined
  }
  const handler = () => callback(!document.hidden)
  document.addEventListener('visibilitychange', handler)
  return () => document.removeEventListener('visibilitychange', handler)
}
