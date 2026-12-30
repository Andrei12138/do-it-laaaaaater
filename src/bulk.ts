export const bulkLimit = 500

export function confirmedIds(batch: string[], response: unknown) {
  const ids = (response as { succeededIds?: unknown } | null)?.succeededIds
  const confirmed = new Set(Array.isArray(ids) ? ids : [])
  return batch.filter(id => confirmed.has(id))
}

export async function submitBatches(
  ids: string[],
  send: (batch: string[]) => Promise<{ succeededIds?: string[] }>,
  progress: (remaining: string[], processed: number) => Promise<void> | void
) {
  const remaining = new Set(ids)
  const unique = [...remaining]
  for (let offset = 0; offset < unique.length; offset += 150) {
    const batch = unique.slice(offset, offset + 150)
    const result = await send(batch)
    for (const id of confirmedIds(batch, result)) remaining.delete(id)
    await progress([...remaining], offset + batch.length)
  }
  return [...remaining]
}
