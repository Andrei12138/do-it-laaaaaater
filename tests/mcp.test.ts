import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker from '../worker'
import type { Env } from '../worker/types'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const cookie = { cookie: 'dil_session=test-session' }
let db: DatabaseSync
let env: Env
let auth: Record<string, string>
let created: { id: string; token: string }
const batches: number[] = []
const jobs: Promise<unknown>[] = []
const ctx = { waitUntil(p: Promise<unknown>) { jobs.push(p) } } as ExecutionContext
const remove = vi.fn()

function prepare(sql: string) {
  const query = db.prepare(sql)
  let params: SQLInputValue[] = []
  return {
    bind(...values: SQLInputValue[]) { params = values; return this },
    first: async () => query.get(...params) ?? null,
    all: async () => ({ results: query.all(...params) }),
    run: async () => ({ meta: query.run(...params) })
  }
}

async function request(path: string, method = 'GET', body?: unknown, headers = auth) {
  const response = await worker.fetch(new Request('https://example.invalid/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env, ctx)
  await Promise.all(jobs.splice(0))
  return response
}

async function rpc(method: string, params = {}) {
  const res = await request('mcp', 'POST', { jsonrpc: '2.0', id: 7, method, params }, { ...auth, 'Mcp-Session-Id': 'test' })
  expect(res.status).toBe(200)
  return (await res.json() as any).result
}
const invoke = (name: string, args = {}) => rpc('tools/call', { name, arguments: args })
async function call(name: string, args = {}) {
  const result = await invoke(name, args)
  expect(result.isError, name + ' ' + (result.isError ? result.content[0].text : '')).toBeFalsy()
  return JSON.parse(result.content[0].text)
}

beforeEach(async () => {
  vi.stubGlobal('crypto', Object.assign(Object.create(null), {
    randomUUID: crypto.randomUUID.bind(crypto), getRandomValues: crypto.getRandomValues.bind(crypto),
    subtle: { digest: crypto.subtle.digest.bind(crypto.subtle), timingSafeEqual }
  }))
  batches.length = 0
  remove.mockClear()
  db = new DatabaseSync(':memory:')
  for (const file of readdirSync('migrations').filter(f => /^000[1-8]_.*sql$/.test(f)).sort()) {
    db.exec(readFileSync('migrations/' + file, 'utf8'))
  }
  db.exec("INSERT INTO users VALUES ('u','test@example.invalid','',0)")
  db.prepare("INSERT INTO sessions VALUES (?, 'u', ?, 0)").run(sha('test-session'), Date.now() + 60000)
  env = {
    DB: {
      prepare,
      batch(rows: ReturnType<typeof prepare>[]) {
        batches.push(rows.length)
        return Promise.all(rows.map(row => row.all()))
      }
    },
    IMAGES: { delete: remove, head: async () => null }
  } as unknown as Env
  const response = await request('tokens', 'POST', { name: 'Kettu' }, cookie)
  expect(response.status).toBe(201)
  created = await response.json() as typeof created
  auth = { authorization: 'Bearer ' + created.token }
})

afterEach(() => { db.close(); vi.unstubAllGlobals() })

it('只在创建时返回明文，限制最近使用时间写入，吊销立即失效', async () => {
  const row = () => db.prepare('SELECT * FROM api_tokens').get()!
  expect(/^dil_[a-f0-9]{64}$/.test(created.token)).toBe(true)
  expect(row().token_hash === sha(created.token)).toBe(true)
  expect(JSON.stringify(row()).includes(created.token)).toBe(false)
  const list = await (await request('tokens', 'GET', undefined, cookie)).json() as any[]
  expect(Object.keys(list[0]).sort()).toEqual(['createdAt', 'id', 'lastUsedAt', 'name', 'tokenPrefix'])
  expect(list[0].tokenPrefix === created.token.slice(0, 12)).toBe(true)
  expect(row().last_used_at).toBeNull()
  expect((await request('categories')).status).toBe(200)
  expect(row().last_used_at).toBeTruthy()
  db.exec('UPDATE api_tokens SET last_used_at=last_used_at-5000')
  const stamp = row().last_used_at
  await rpc('ping')
  expect(row().last_used_at).toBe(stamp)
  expect((await request('tokens/' + created.id, 'DELETE', undefined, cookie)).status).toBe(200)
  expect((await request('mcp', 'POST', {})).status).toBe(401)
  expect((await request('items')).status).toBe(401)
  expect(await (await request('tokens', 'GET', undefined, cookie)).json()).toEqual([])
})

it('禁止 Bearer 访问会话、账号和 Token 管理，混合 Cookie 也拒绝', async () => {
  for (const path of ['auth/status', 'auth/setup', 'auth/logout', 'auth/change-password', 'tokens', 'tokens/' + created.id]) {
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect((await request(path, method, undefined, { ...auth, ...cookie })).status).toBe(403)
    }
  }
  expect((await request('tokens', 'GET', undefined, {})).status).toBe(401)
  for (const headers of [{}, cookie, { authorization: 'Bearer dil_' + '0'.repeat(64) }]) {
    expect((await request('mcp', 'POST', {}, headers)).status).toBe(401)
  }
})

it('协商无状态 HTTP，处理预检、通知、工具发现和协议错误', async () => {
  expect((await request('mcp', 'OPTIONS', undefined, {})).status).toBe(204)
  expect((await request('mcp')).status).toBe(405)
  expect((await request('mcp', 'DELETE')).status).toBe(204)
  expect((await request('mcp', 'POST', {}, { ...auth, origin: 'https://other.invalid' })).status).toBe(403)
  expect(await rpc('initialize', { protocolVersion: '2025-06-18' })).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } })
  expect((await request('mcp', 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
  expect(await rpc('ping')).toEqual({})
  const { tools } = await rpc('tools/list')
  expect(tools).toHaveLength(44)
  for (const tool of tools.filter((t: any) => t.name.includes('delete') || t.name === 'empty_trash')) {
    expect(tool.inputSchema.required).toContain('confirmed')
    expect(tool.description).toContain('confirmed: true')
    for (const confirmed of [undefined, false]) {
      const result = await invoke(tool.name, { confirmed })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('confirmed: true')
    }
  }
  expect((await request('mcp', 'POST', [])).status).toBe(400)
})

it('卡片、计划、分类、总览和回收站经过同一业务路由', async () => {
  const cat = await call('create_category', { name: '参考' })
  await call('update_category', { id: cat.id, name: '资料' })
  expect((await call('list_categories'))[0].name).toBe('资料')
  const card = await call('create_item', { kind: 'text', title: '记录', categoryId: cat.id, isStarred: true, plannedFor: '2020-01-01' })
  const { id } = card
  expect(await call('get_item', { id })).toMatchObject({ isStarred: true, plannedFor: '2020-01-01' })
  expect(await call('get_overview')).toMatchObject({ pending: 1, starred: 1, overdue: 1, blog: { totalPosts: 0 }, storage: { totalBytes: 0 } })
  await call('update_item', { id, title: '资料卡' })
  expect(await call('list_items', { category: cat.id, q: '资料卡', priority: 'starred' })).toMatchObject({ total: 1 })
  const link = await call('create_item', { kind: 'link', url: 'https://example.org', isStarred: true })
  expect(await call('update_item', { id: link.id, url: 'https://example.org/new' })).toMatchObject({ url: 'https://example.org/new', isStarred: true })
  expect(await call('trash_items', { ids: [id, 'missing'] })).toEqual({ succeededIds: [id], failed: ['missing'] })
  expect((await call('list_items', { trash: 'only' })).total).toBe(1)
  expect((await call('restore_items', { ids: [id] })).succeededIds).toEqual([id])
  await call('trash_items', { ids: [id] })
  expect((await request('items/bulk', 'POST', { ids: [id], permanentDelete: true })).status).toBe(400)
  expect((await call('permanent_delete_items', { ids: [id], confirmed: true })).succeededIds).toEqual([id])
  await call('delete_category', { id: cat.id, confirmed: true })
  expect(await call('empty_trash', { confirmed: true })).toEqual({ deleted: 0 })
})

it('151 项按 150 + 1 提交并按 ID 确认，失败批次不计为成功', async () => {
  const ids = Array.from({ length: 151 }, (_, i) => String(i))
  for (const id of ids) db.prepare("INSERT INTO items(id,user_id,kind,title,status,created_at,updated_at) VALUES (?, 'u','text','测试','pending',1,1)").run(id)
  const changes = { isStarred: true }
  expect(await call('bulk_organize_items', { ids, changes })).toEqual({ succeededIds: ids, failed: [] })
  expect(batches).toEqual([150, 1])
  expect(await call('bulk_organize_items', { ids: [...ids.slice(0, 150), 'missing'], changes })).toEqual({ succeededIds: ids.slice(0, 150), failed: ['missing'] })
})

it('博客创建、读取、编辑和删除，卡片导入后保存私密草稿', async () => {
  const item = await call('create_item', { kind: 'text', title: '灵感' })
  const draft = await call('import_item_to_blog_draft', { id: item.id })
  expect(draft.visibility).toBe('private')
  const post = await call('create_blog_post', { type: 'article', title: '标题', content: '内容' })
  const { id } = post
  expect((await call('get_blog_post', { id })).title).toBe('标题')
  expect((await call('update_blog_post', { id, title: '更新' })).title).toBe('更新')
  expect((await call('list_blog_posts')).total).toBe(2)
  expect((await invoke('delete_blog_post', { id })).isError).toBe(true)
  await call('delete_blog_post', { id, confirmed: true })
  expect((await call('list_blog_posts')).total).toBe(1)
  await call('update_blog_settings', { nickname: '园丁' })
  expect((await call('get_blog_profile')).nickname).toBe('园丁')
  await call('update_blog_page', { slug: 'about', title: '简介' })
  expect(JSON.stringify(await call('get_blog_page', { slug: 'about' }))).toContain('简介')
})

it('装备、实验室和友链增删改查', async () => {
  for (const section of ['equipment', 'labs']) {
    const { id } = await call('create_catalog_item', { section, title: '设备' })
    await call('update_catalog_item', { id, title: '设备二' })
    expect((await call('list_catalog_items', { section })).items[0].title).toBe('设备二')
    await call('delete_catalog_item', { id, confirmed: true })
    expect((await call('list_catalog_items', { section })).items).toEqual([])
  }
  const { id } = await call('create_friend', { name: '站点', url: 'https://example.org' })
  await call('update_friend', { id, name: '站点二' })
  expect((await call('list_friends')).friends[0].name).toBe('站点二')
  await call('delete_friend', { id, confirmed: true })
  expect((await call('list_friends')).friends).toEqual([])
})

it('GC 预览保留 D1 与 R2，确认后清理', async () => {
  db.exec("INSERT INTO blog_media(id,user_id,original_name,storage_key,mime_type,size,created_at) VALUES ('orphan','u','demo','demo','image/png',12,0)")
  expect((await invoke('run_media_gc', {})).isError).toBe(true)
  expect(await call('run_media_gc', { dryRun: true })).toMatchObject({ wouldDelete: { deletedCount: 1, freedBytes: 12 } })
  expect(remove).not.toHaveBeenCalled()
  expect((await call('get_storage_usage')).blogMediaBytes).toBe(12)
  expect((await call('run_media_gc', { confirmed: true })).deletedCount).toBe(1)
  expect(remove).toHaveBeenCalled()
})

it('偏好只回传密钥状态，未知工具和异常输入不泄露参数或内部错误', async () => {
  const marker = 'synthetic-test-marker'
  expect(JSON.stringify(await call('update_preferences', { aiImageApiKey: marker }))).not.toContain(marker)
  expect(JSON.stringify(await call('get_preferences'))).not.toContain(marker)
  for (const name of ['unknown', 'get_item', 'bulk_organize_items', 'get_preferences']) {
    const result = await invoke(name, { id: '../' + marker, permanentDelete: true })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/synthetic-test-marker|stack|SELECT|D1_ERROR/)
  }
  const item = await call('create_item', { kind: 'text', title: '封面' })
  expect((await invoke('generate_item_cover', { id: item.id })).content[0].text).toContain('生图')
})

it('曲目使用已有音频，博客评论删除需要明确确认', async () => {
  db.exec("INSERT INTO blog_media(id,user_id,kind,original_name,storage_key,mime_type,size,created_at) VALUES ('audio','u','audio','demo','demo','audio/mpeg',10,0)")
  const { id } = await call('create_music_track', { audioMediaId: 'audio', title: '示例' })
  expect((await call('list_music_tracks')).tracks).toHaveLength(1)
  await call('update_music_track', { id, artist: '作者' })
  expect((await call('get_music_track', { id })).artist).toBe('作者')
  await call('delete_music_track', { id, confirmed: true })
  expect((await call('list_music_tracks')).tracks).toHaveLength(0)
  const post = await call('create_blog_post', { type: 'moment', content: '动态' })
  db.prepare("INSERT INTO blog_comments(id,post_id,author_name,content,created_at) VALUES ('c',?,'访客','留言',0)").run(post.id)
  expect((await invoke('delete_blog_comment', { id: 'c', confirmed: false })).isError).toBe(true)
  expect(await call('delete_blog_comment', { id: 'c', confirmed: true })).toEqual({ ok: true })
})

it('链接按需读取元数据，外部请求不携带鉴权信息', async () => {
  const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) =>
    new Response('<title>模拟站点</title>', { headers: { 'content-type': 'text/html' } }))
  vi.stubGlobal('fetch', fetchMock)
  const link = await call('create_item', { kind: 'link', url: 'https://example.org/', fetchMetadata: true })
  expect(link.title).toBe('模拟站点')
  expect(new Headers(fetchMock.mock.calls[0][1].headers).has('authorization')).toBe(false)
})

it('内部异常只返回通用错误，客户端不能取得堆栈或查询内容', async () => {
  const original = env.DB.prepare
  env.DB.prepare = sql => {
    if (sql.includes('FROM categories')) throw new Error('D1_ERROR synthetic-test-marker')
    return original(sql)
  }
  const result = await invoke('list_categories')
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).not.toMatch(/synthetic-test-marker|stack|SELECT|D1_ERROR/)
})

it('按互斥分组统计容量，按大小取前 20 项并追踪卡片、博文和配对歌词', async () => {
  const card = await call('create_item', { kind: 'text', title: '原始卡片' })
  db.prepare(`INSERT INTO assets(id,item_id,user_id,role,original_name,original_key,thumb_key,mime_type,size,created_at)
    VALUES ('lib',?,'u','attachment','封面.png','lib','small','image/png',1024,9)`).run(card.id)
  db.exec(`INSERT INTO memo_assets VALUES ('old','u','memo','image/png',512,10);
    INSERT INTO memo_canvas(user_id,scene_json,updated_at) VALUES ('u','{}',10);
    INSERT INTO blog_media(id,user_id,kind,original_name,storage_key,mime_type,size,created_at,paired_media_id) VALUES
      ('sound','u','audio','Sample.mp3','sound','audio/mpeg',120,11,'words'),
      ('words','u','lyric','Sample.lrc','words','text/plain',80,8,NULL),
      ('film','u','video','film.mp4','film','video/mp4',300,3,NULL),
      ('photo','u','image','photo.png','photo','image/png',70,2,NULL);`)
  const post = await call('create_blog_post', { type: 'article', title: '放映室', visibility: 'private',
    content: '[视频](/api/blog/media/film) ![](/api/blog/media/photo)' })
  await call('create_music_track', { title: '录音', audioMediaId: 'sound' })
  for (let i = 1; i <= 22; i++) {
    db.prepare(`INSERT INTO blog_media(id,user_id,original_name,storage_key,mime_type,size,created_at)
      VALUES (?,'u',?,?,'image/png',?,?)`).run('x' + i, 'image%' + i, 'asset' + i, i, i)
  }
  db.exec(`INSERT INTO users VALUES ('another','another@example.invalid','',0);
    INSERT INTO blog_media(id,user_id,original_name,storage_key,mime_type,size,created_at)
      VALUES ('external','another','external','external','image/png',9000,0);`)
  const usage = await call('get_storage_usage')
  expect(usage).toMatchObject({ totalBytes: 2359, legacyMemoCount: 2, blogMediaBytes: 823, breakdown: {
    library: { bytes: 1024, count: 1 }, legacyMemo: { bytes: 512, count: 1 },
    blogImage: { bytes: 70, count: 1 }, blogAudio: { bytes: 120, count: 1 },
    blogVideo: { bytes: 300, count: 1 }, blogOther: { bytes: 80, count: 1 }, orphan: { bytes: 253, count: 22 }
  } })
  expect(usage.topAssets.map((r: any) => r.size)).toEqual([1024,512,300,120,80,70,...Array.from({ length: 14 }, (_, i) => 22 - i)])
  expect(usage.topAssets[0]).toMatchObject({ itemId: card.id, itemTitle: '原始卡片', refCount: 1, url: '/api/assets/lib?variant=original' })
  expect(usage.topAssets[2].refs).toMatchObject([{ sourceType: 'post', sourceId: post.id, visibility: 'private', label: '放映室' }])
  expect(usage.topAssets[4].refs).toMatchObject([{ sourceType: 'track', label: '录音' }])
  expect(await call('list_media_assets', { onlyOrphans: true, kind: 'image', scope: 'blog', q: 'IMAGE%', sort: 'oldest', page: 2, limit: 2 }))
    .toMatchObject({ total: 22, hasMore: true, items: [{ id: 'x3' }, { id: 'x4' }] })
  const page = await request('storage/assets?scope=blog&sort=newest&q=sample&limit=101', 'GET', undefined, cookie)
  expect(await page.json()).toMatchObject({ total: 2, limit: 100, hasMore: false, items: [{ id: 'sound' }, { id: 'words' }] })
  expect((await request('storage/assets', 'GET', undefined, {})).status).toBe(401)
  for (const bad of ['scope=no', 'sort=1%20DESC', 'onlyOrphans=true', 'kind=invalid', 'page=-1', 'limit=0']) {
    expect((await request('storage/assets?' + bad)).status).toBe(400)
  }
  expect((await call('list_media_assets', { q: "' OR 1=1 --" })).total).toBe(0)
  expect((await call('list_media_assets', { scope: 'memo' })).items).toMatchObject([{ id: 'old', orphan: false }])
  expect(await call('run_media_gc', { ids: ['external', 'words'], confirmed: true }))
    .toMatchObject({ deletedCount: 0, skippedReferencedIds: ['words'] })
  expect(remove).not.toHaveBeenCalled()
  expect(await call('run_media_gc', { ids: [], includeLegacyMemo: true, confirmed: true }))
    .toMatchObject({ deletedCount: 0, legacyMemoDeletedCount: 2, legacyMemoFreedBytes: 512 })
  expect((await call('get_storage_usage')).orphanBlogMediaCount).toBe(22)
})

it('按 ID 清理时保护引用、近期文件及未选文件，删除前重查并仅回收实际删除的对象', async () => {
  db.exec(`INSERT INTO blog_media(id,user_id,original_name,storage_key,mime_type,size,created_at) VALUES
    ('keep','u','keep','keep','image/png',11,0), ('race','u','race','race','image/png',12,0),
    ('delete','u','delete','delete','image/png',13,0), ('other','u','other','other','image/png',14,0),
    ('new','u','new','new','image/png',15,${Date.now()});
    INSERT INTO blog_media_refs VALUES ('u','keep','post','protected','private');`)
  const ids = ['keep','race','delete','new']
  expect((await request('blog/media/gc', 'POST', { ids })).status).toBe(400)
  expect((await request('blog/media/gc', 'POST', { ids: 'delete', confirmed: true })).status).toBe(400)
  expect((await request('blog/media/gc', 'POST', { ids, dryRun: 'true' }, cookie)).status).toBe(400)
  const preview = await call('run_media_gc', { ids, dryRun: true })
  expect(preview.wouldDelete.eligibleIds.sort()).toEqual(['delete', 'race'])
  expect(preview).toMatchObject({
    wouldDelete: { deletedCount: 2, freedBytes: 25, skippedReferencedIds: ['keep'] }
  })
  expect(remove).not.toHaveBeenCalled()
  const original = env.DB.prepare
  env.DB.prepare = sql => {
    if (sql.includes('DELETE FROM blog_media WHERE')) {
      db.exec("INSERT OR IGNORE INTO blog_media_refs VALUES ('u','race','track','added','public')")
    }
    return original(sql)
  }
  expect(await call('run_media_gc', { ids, confirmed: true })).toMatchObject({
    deletedCount: 1, freedBytes: 13, skippedReferencedIds: ['keep','race']
  })
  expect(remove.mock.calls).toEqual([[['delete']]])
  expect((await call('run_media_gc', { ids: [], confirmed: true })).deletedCount).toBe(0)
  expect((await call('run_media_gc', { ids: ['new'], confirmed: true, includeRecent: true })).deletedCount).toBe(1)
  expect((await call('list_media_assets')).items.map((row: any) => row.id)).toEqual(['other','race','keep'])
})
