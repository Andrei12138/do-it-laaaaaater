import { expect, it } from 'vitest'
import { segments } from '../src/components/Segments'
import { smartDashboardGroups } from '../src/dashboard-groups'
import type { LibraryItem } from '../src/types'

it('keeps the order of 2000 entries across 50 render segments', () => {
  const ids = Array.from({length:2000}, (_,i) => i)
  expect(segments(ids)).toHaveLength(50)
  expect(segments(ids).flat()).toEqual(ids)
  expect(segments(ids.slice(1)).at(-1)).toHaveLength(39)
})
it('counts a shared plan and star once and selects both occurrences', () => {
  const items = [{id:'both',plannedFor:'2026-12-30',isStarred:true}, {id:'later'}] as LibraryItem[]
  const rows = smartDashboardGroups(items,'2026-12-30').flatMap(g => g.items)
  const selection = new Set(['both'])
  expect(rows.filter(row => selection.has(row.id))).toHaveLength(2)
  expect(new Set(rows.map(row => row.id)).size).toEqual(items.length)
})
