export function sectionRequests() {
  let sequence = 0
  return {
    start() {
      const request = ++sequence
      return () => request === sequence
    },
    cancel() { sequence++ }
  }
}

export function validCategory(active: string, items: { category?: string | null }[]) {
  return items.some(item => item.category?.trim() === active) ? active : 'all'
}
