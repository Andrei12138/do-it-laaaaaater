import { expect, it } from 'vitest'
import { bulkLimit, confirmedIds, submitBatches } from '../src/bulk'
import { blogDraftKey, importVisibility } from '../src/draft-store'
import { sectionRequests, validCategory } from '../src/blog-section'

it.each([0, 1, 499, 500, 501, 1000])('处理 %i 条且每批不超过上限', async count => {
  const ids = Array.from({ length: count }, (_, i) => String(i))
  const sent: string[] = []
  expect(bulkLimit).toBe(500)
  const left = await submitBatches(ids, async batch => {
    expect(batch.length).toBeLessThanOrEqual(150)
    sent.push(...batch)
    return { succeededIds: batch }
  }, () => {})
  expect(sent).toEqual(ids)
  expect(left).toEqual([])
})

it('本地快照只应用本批次明确确认的变更', () => {
  expect(confirmedIds(['x','y'], { succeededIds: ['y','z'] })).toEqual(['y'])
  expect(confirmedIds(['x','y'], { updated: 2 })).toEqual([])
})

it('断线后保留部分失败和未发送项，忽略跨批确认', async () => {
  const ids = Array.from({ length: 501 }, (_, i) => String(i))
  let pending: string[] = []
  await expect(submitBatches(ids, async batch => {
    if (pending.length) throw Error('offline')
    return { succeededIds: [...batch.slice(1), '201'] }
  }, remaining => { pending = remaining })).rejects.toThrow('offline')
  expect(pending).toEqual(['0', ...ids.slice(150)])
})

it('转摘默认私密且按来源隔离', () => {
  expect(importVisibility).toBe('private')
  expect(blogDraftKey('moment')).toBe('blog-new-moment')
  expect(blogDraftKey('article', 'post', 'a')).toBe('blog-edit-post')
  expect(blogDraftKey('moment', undefined, 'a')).toBe('blog-import-a')
  expect(blogDraftKey('moment', undefined, 'b')).toBe('blog-import-b')
})

it('只接收最新响应并复位失效分类', () => {
  const requests = sectionRequests()
  const first = requests.start()
  const last = requests.start()
  expect(last()).toBe(true)
  expect(first()).toBe(false)
  requests.cancel()
  expect(last()).toBe(false)
  expect(validCategory('A', [{ category: 'B' }])).toBe('all')
  expect(validCategory('A', [{ category: ' A ' }])).toBe('A')
})
