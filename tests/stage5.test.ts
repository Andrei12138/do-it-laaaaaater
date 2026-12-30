import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { feedPage, limitBlogWrite, readJson } from '../worker/blog'
import type { Env } from '../worker/types'
import { begin, readResume, saveResume, updateNotice, updateBlocked, watchUpload } from '../src/pwa'
import { tabDestination, attachDialog } from '../src/dialog'
import { coverPreview } from '../src/components/blog/cover'

it('默认分页按置顶和发布时间走索引，过滤私密内容并保留总数', async () => {
  const db = new DatabaseSync(':memory:')
  for (const file of readdirSync('migrations').filter(f => /^000[1-7]_.*sql$/.test(f)).sort()) {
    db.exec(readFileSync('migrations/' + file, 'utf8'))
  }
  db.exec("INSERT INTO users VALUES ('u','test@example.invalid','',0)")
  for (let i = 0; i < 6; i++) {
    db.prepare(`INSERT INTO blog_posts (id,short_id,user_id,type,visibility,is_pinned,created_at,updated_at,published_at)
      VALUES (?,?,'u','moment',?,?,0,0,?)`).run(String(i),String(i),i === 5 ? 'private' : 'public',Number(i === 0),i)
  }
  const adapter = {
    prepare: (sql: string) => ({ bind: (...args: string[]) => {
      if (sql.includes('ORDER BY')) {
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args)
        expect(plan.map(r => r.detail)).toEqual(['SEARCH blog_posts USING INDEX idx_blog_posts_feed (user_id=?)'])
        expect(sql).toContain('LIMIT ? OFFSET ?')
      }
      return { results: db.prepare(sql).all(...args) }
    }}),
    batch: (rows: unknown[]) => rows
  } as unknown as Env['DB']
  const page = (offset: number) => feedPage(adapter, ['user_id = ?', "visibility <> 'private'"], ['u'], 2, offset)
  expect(await page(0)).toEqual({ pageIds:['0','4'], total:5, hasMore:true })
  expect(await page(2)).toEqual({ pageIds:['3','2'], total:5, hasMore:true })
  expect(await page(4)).toEqual({ pageIds:['1'], total:5, hasMore:false })
  expect(await page(6)).toEqual({ pageIds:[], total:5, hasMore:false })
  db.close()
})

it('按实际字节拒绝无长度头的超大评论', async () => {
  const req = new Request('https://example.invalid/posts/a/comments', { method:'POST', body: '测'.repeat(23000) })
  await expect(readJson(req)).rejects.toMatchObject({status:413})
})

it('绑定拒绝和故障时均执行限流', async () => {
  const limit = vi.fn().mockResolvedValueOnce({success:false}).mockRejectedValue(new Error())
  const env = { BLOG_WRITE_LIMITER: { limit } } as unknown as Env
  await expect(limitBlogWrite(env,'comment','test')).rejects.toMatchObject({status:429})
  for (let i=1; i<15; i++) await limitBlogWrite(env,'comment','test')
  await expect(limitBlogWrite(env,'comment','test')).rejects.toMatchObject({status:429})
})

it('更新记录只在原路由生效一次，丢弃过期状态', () => {
  let raw = ''
  const store = { getItem: () => raw, setItem: (_: string, v: string) => { raw=v }, removeItem: () => { raw='' } } as unknown as Storage
  const state = { route:'/articles/a', y:243, seconds:33, track:'t', at:100 }
  saveResume(store,state)
  expect(readResume(store,state.route,101)).toEqual(state)
  expect(readResume(store,state.route,101)).toBeNull()
  saveResume(store,state)
  expect(readResume(store,'/',101)).toBeNull()
  saveResume(store,state)
  expect(readResume(store,state.route,200000)).toBeNull()
})

it('编辑和上传阻止更新，播放仅提示', async () => {
  const stop = begin('playing')
  expect(updateBlocked()).toBe(false)
  const saved = begin('editing')
  await watchUpload(async () => {
    expect(updateBlocked()).toBe(true)
    expect(updateNotice()).toMatch(/未保存.*上传中.*音乐/)
  })
  saved()
  stop()
  expect(updateNotice()).toBe('')
})

it('Tab 双向循环，中间控件保留原生行为', () => {
  expect(tabDestination([1,2,3],3,false)).toBe(1)
  expect(tabDestination([1,2,3],1,true)).toBe(3)
  expect(tabDestination([1,2,3],2,false)).toBeUndefined()
})

it('焦点进入顶层，Escape 关闭一层后返回触发控件', () => {
  const doc = Object.assign(new EventTarget(), {activeElement:null as unknown, body:{style:{overflow:''}}})
  const node = () => ({
    focus() { doc.activeElement=this }, isConnected:true, contains:()=>false,
    hasAttribute:()=>false, querySelectorAll:()=>[], removeEventListener:()=>{}, dataset:{}
  })
  vi.stubGlobal('document',doc)
  vi.stubGlobal('Element',class {})
  try {
    const trigger=node(), outer=node(), inner=node(), close=vi.fn()
    trigger.focus()
    const off = attachDialog(outer as unknown as HTMLElement,close,true)
    const pop = attachDialog(inner as unknown as HTMLElement,() => pop(),true)
    expect(doc.activeElement).toBe(inner)
    doc.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key:'Escape'}))
    expect(close).not.toHaveBeenCalled()
    expect(doc.activeElement).toBe(outer)
    off()
    expect(doc.activeElement).toBe(trigger)
  } finally { vi.unstubAllGlobals() }
})

it('长文封面提供原生按钮，本地预览使用缩略图', () => {
  expect(coverPreview('/api/blog/media/p')).toBe('/api/blog/media/p?variant=thumb')
  expect(coverPreview('https://example.invalid/p')).toBe('https://example.invalid/p')
  expect(readFileSync('src/components/blog/BlogArticleView.tsx','utf8')).toMatch(/<button\s+type="button"\s+className="article-cover-button"/)
})
