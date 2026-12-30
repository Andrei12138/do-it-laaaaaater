import { submitBatches } from '../src/bulk'
import { authenticateToken, type Owner } from './tokens'
import { ApiError, type Env } from './types'

type Data = Record<string, any>
type Dispatch = (request: Request, actor: Owner) => Promise<Response>
type Call = (path: string, method?: string, data?: Data | FormData) => Promise<any>
type Run = (args: Data, call: Call) => Promise<unknown>
type Schema = {
  type: string | string[]
  enum?: string[]
  const?: boolean
  items?: Schema
  properties?: Record<string, Schema>
  additionalProperties?: boolean
  required?: string[]
  minimum?: number
  minItems?: number
  minProperties?: number
  pattern?: string
  description?: string
}

const str = { type: 'string' }
const bool = { type: 'boolean' }
const num = { type: 'number' }
const nullable = { type: ['string', 'null'] }
const obj = { type: 'object' }
const positive = { type: 'integer', minimum: 1 }
const choice = (...values: string[]) => ({ ...str, enum: values })
const id = { ...str, pattern: '^(?!\\.{1,2}$)[a-zA-Z0-9_-]+$' }
const ids = { type: 'array', items: id, minItems: 1 }
const confirmed = { ...bool, const: true, description: '不可逆操作，必须显式传 confirmed: true' }
const status = choice('pending', 'completed')
const plannedFor = { ...nullable, pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD，null 取消计划' }
const organize = { categoryId: nullable, isStarred: bool, plannedFor, status }
const section = choice('equipment', 'labs')
const postType = choice('moment', 'article')
const visibility = choice('public', 'private', 'password')
const post = {
  type: postType, title: str, content: str, excerpt: str, category: str, visibility, password: str,
  coverMediaId: nullable, coverUrl: nullable, tags: { type: 'array', items: str },
  images: { type: 'array', items: obj }, linkCard: { type: ['object', 'null'] }, metadata: obj,
  sourceItemId: nullable, locationName: str, sourceLabel: str, isPinned: bool, publishedAt: num
}

const registry = new Map<string, { description: string; inputSchema: Schema; run: Run }>()
function tool(name: string, description: string, properties: Record<string, Schema>, required: string[], run: Run) {
  registry.set(name, { description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run })
}

function valid(schema: Schema, value: any): boolean {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= (schema.minimum ?? 0)
  if (![schema.type].flat().includes(type)) return false
  if (schema.const !== undefined && schema.const !== value) return false
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.pattern && type === 'string' && !new RegExp(schema.pattern).test(value)) return false
  if (schema.items) return value.length >= (schema.minItems ?? 0) && value.every((v: unknown) => valid(schema.items!, v))
  const props = schema.properties
  if (!props) return type !== 'number' || Number.isFinite(value)
  return Object.keys(value).length >= (schema.minProperties ?? 0) &&
    (schema.required ?? []).every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => Object.hasOwn(props, k) && valid(props[k], value[k]))
}

function route(path: string, method = 'GET', key?: string): Run {
  return (args, call) => call(key ? path + '/' + encodeURIComponent(args[key]) : path, method, args)
}

function remove(name: string, target: string, path: string) {
  tool(name, '永久删除' + target + '，必须传 confirmed: true', { id, confirmed }, ['id', 'confirmed'], route(path, 'DELETE', 'id'))
}

tool('get_overview', '汇总卡片、分类、博客和 R2 用量，日期按上海时区', {}, [], async (_, call) => {
  const [items, categories, profile, storage] = await Promise.all([
    call('items', 'GET', { trash: 'all' }), call('categories'), call('blog/bootstrap'), call('storage/usage')
  ])
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const active = items.filter((i: Data) => !i.trashedAt)
  const pending = active.filter((i: Data) => i.status === 'pending')
  return {
    pending: pending.length, trash: items.length - active.length,
    overdue: pending.filter((i: Data) => i.plannedFor && i.plannedFor < today).length,
    today: pending.filter((i: Data) => i.plannedFor === today).length,
    starred: active.filter((i: Data) => i.isStarred).length,
    uncategorized: active.filter((i: Data) => !i.category).length,
    categories: categories.map((c: Data) => ({ id: c.id, name: c.name, count: active.filter((i: Data) => i.category?.id === c.id).length })),
    blog: profile.profile.stats, storage
  }
})
tool('list_items', '筛选卡片，category 为分类 ID 或 uncategorized，date 为创建日期', {
  status, kind: choice('link', 'text', 'image_group'), category: str, priority: choice('planned', 'starred'),
  date: { ...str, pattern: plannedFor.pattern }, q: str, trash: choice('active', 'only', 'all'),
  sort: choice('smart', 'oldest', 'newest', 'planned_date', 'recently_completed'), limit: positive, offset: { type: 'integer', minimum: 0 }
}, [], async ({ limit = 100, offset = 0, ...filters }, call) => {
  const items = await call('items', 'GET', filters)
  return { items: items.slice(offset, offset + limit), total: items.length, offset, limit }
})
tool('get_item', '读取卡片详情', { id }, ['id'], route('items', 'GET', 'id'))
tool('create_item', '创建文字卡片需 title，链接需 url，可用 fetchMetadata 获取标题和封面', {
  kind: choice('text', 'link'), title: str, url: str, fetchMetadata: bool, categoryId: nullable, isStarred: bool, plannedFor
}, ['kind'], async (a, call) => {
  if (a.kind === 'text') return call('items/text', 'POST', a)
  if (!a.url) throw new ApiError(400, '缺少 url')
  const form = new FormData()
  if (a.fetchMetadata) {
    const meta = await call('metadata', 'POST', { url: a.url })
    if (meta.title) form.set('title', meta.title)
    if (meta.coverUrl) form.set('coverUrl', meta.coverUrl)
  }
  for (const [key, value] of Object.entries(a)) if (value != null) form.set(key, String(value))
  return call('items/link', 'POST', form)
})
tool('update_item', '修改卡片，url 仅用于链接', { id, title: str, url: str, ...organize, baseUpdatedAt: num }, ['id'], async (a, call) => {
  const path = 'items/' + a.id
  if (a.url === undefined) return call(path, 'PATCH', a)
  const item = await call(path)
  if (item.kind !== 'link' || !a.url) throw new ApiError(400, '链接无效')
  return call(path, 'PUT', { status: item.status, categoryId: item.category?.id, baseUpdatedAt: item.updatedAt, ...a })
})

function bulk(action: Data): Run {
  return async ({ ids, changes, confirmed }, call) => {
    const unique = [...new Set<string>(ids)]
    const failed = await submitBatches(unique, async batch => {
      try {
        return await call('items/bulk', 'POST', { ids: batch, changes, confirmed, ...action })
      } catch {
        return { succeededIds: [] }
      }
    }, () => {})
    const missing = new Set(failed)
    return { succeededIds: unique.filter(id => !missing.has(id)), failed }
  }
}
tool('bulk_organize_items', '每批最多 150 项，failed 为未确认成功的 ID', {
  ids, changes: { ...obj, properties: organize, additionalProperties: false, minProperties: 1 }
}, ['ids', 'changes'], bulk({}))
tool('trash_items', '移入回收站', { ids }, ['ids'], bulk({ delete: true }))
tool('restore_items', '从回收站恢复', { ids }, ['ids'], bulk({ restore: true }))
tool('permanent_delete_items', '永久删除回收站中指定卡片和附件，必须传 confirmed: true', { ids, confirmed }, ['ids', 'confirmed'], bulk({ permanentDelete: true }))
tool('empty_trash', '永久清空全部回收站卡片和附件，必须传 confirmed: true', { confirmed }, ['confirmed'], route('items/trash/empty', 'POST'))
tool('generate_item_cover', '用账号的生图配置生成卡片封面', { id }, ['id'], (a, call) => call('items/' + a.id + '/generate-cover', 'POST'))

const category = { name: str, color: { ...str, pattern: '^#[0-9a-fA-F]{6}$' }, coverPrompt: str }
tool('list_categories', '列出分类', {}, [], route('categories'))
tool('create_category', '创建分类', category, ['name'], route('categories', 'POST'))
tool('update_category', '修改分类', { id, ...category }, ['id'], async (a, call) => {
  const current = (await call('categories')).find((c: Data) => c.id === a.id)
  if (!current) throw new ApiError(404, '分类不存在')
  return call('categories/' + a.id, 'PUT', { name: current.name, color: current.color, ...a })
})
remove('delete_category', '分类，关联卡片变为未分类', 'categories')
tool('get_preferences', '读取偏好及生图配置状态', {}, [], route('preferences'))
tool('update_preferences', '修改偏好，生图密钥只写', {
  quickSaveCategoryId: nullable, aiImageApiUrl: str, aiImageApiKey: str, clearAiImageApiKey: bool,
  aiImageModel: str, aiCoverAuto: bool, aiCoverStyle: str
}, [], route('preferences', 'PATCH'))
tool('get_storage_usage', '统计 R2 用量与孤立媒体', {}, [], route('storage/usage'))
tool('list_media_assets', '分页查看媒体文件、大小及引用来源，默认按体积降序，每页最多 100 项', {
  scope: choice('all', 'library', 'blog', 'memo'), kind: choice('all', 'image', 'audio', 'video', 'other'),
  onlyOrphans: bool, q: str, sort: choice('size_desc', 'newest', 'oldest'), page: positive, limit: positive
}, [], ({ onlyOrphans, ...args }, call) => call('storage/assets', 'GET', { ...args, onlyOrphans: onlyOrphans ? 1 : 0 }))
tool('run_media_gc', 'dryRun: true 预览。实际清理孤立媒体及选中的旧便签必须传 confirmed: true', {
  ids: { type: 'array', items: id, description: '仅清理选中孤儿，空数组跳过博客媒体' }, dryRun: bool, includeRecent: bool, includeLegacyMemo: bool, confirmed
}, [], route('blog/media/gc', 'POST'))

tool('list_blog_posts', '分页查询博客与动态', {
  page: positive, limit: positive, type: postType, visibility, tag: str, category: str, q: str
}, [], route('blog/posts'))
tool('get_blog_post', '读取文章或动态（id 或 shortId）及评论', { id }, ['id'], route('blog/posts', 'GET', 'id'))
tool('create_blog_post', '创建文章或动态，省略 visibility 时公开', post, ['type'], route('blog/posts', 'POST'))
tool('update_blog_post', '修改文章或动态', { id, ...post }, ['id'], route('blog/posts', 'PATCH', 'id'))
remove('delete_blog_post', '文章或动态及相关评论', 'blog/posts')
tool('import_item_to_blog_draft', '复制卡片和媒体并保存为私密动态', { id }, ['id'], async (a, call) => {
  const draft = await call('blog/import-item/' + a.id, 'POST')
  return call('blog/posts', 'POST', { ...draft, visibility: 'private' })
})
tool('delete_blog_comment', '永久删除评论及关联回复，页面评论传 page: true，必须传 confirmed: true',
  { id, page: bool, confirmed }, ['id', 'confirmed'], (a, call) => call('blog/' + (a.page ? 'page-comments/' : 'comments/') + a.id, 'DELETE', a))
tool('get_blog_profile', '读取博客资料和统计', {}, [], async (_, call) => (await call('blog/bootstrap')).profile)
tool('update_blog_settings', '修改博客资料和设置', {
  siteName: str, nickname: str, bio: str, avatarMediaId: nullable, coverMediaId: nullable,
  footerText: str, allowComments: bool, extensions: obj, aboutSubtitle: str
}, [], route('blog/settings', 'PATCH'))
const slug = { ...str, pattern: '^[a-z0-9-]{1,40}$' }
tool('get_blog_page', '读取数字花园页面', { slug }, ['slug'], route('blog/pages', 'GET', 'slug'))
tool('update_blog_page', '修改数字花园页面', {
  slug, title: str, subtitle: str, content: str, coverMediaId: nullable, allowComments: bool
}, ['slug'], route('blog/pages', 'PUT', 'slug'))

function collection(name: string, label: string, path: string, fields: Record<string, Schema>, required: string[]) {
  tool('create_' + name, '添加' + label, fields, required, route(path, 'POST'))
  tool('update_' + name, '修改' + label, { id, ...fields }, ['id'], route(path, 'PATCH', 'id'))
  remove('delete_' + name, label, path)
}
tool('list_catalog_items', '按栏目读取装备或实验室', { section }, ['section'], route('blog/catalog', 'GET', 'section'))
collection('catalog_item', '装备或实验室条目', 'blog/catalog', {
  section, title: str, category: str, subtitle: str, description: str, imageMediaId: nullable,
  imageUrl: str, linkUrl: str, tag: str, sortOrder: num
}, ['section', 'title'])
tool('list_friends', '列出友链', {}, [], route('blog/friends'))
collection('friend', '友链', 'blog/friends', {
  name: str, url: str, avatarMediaId: nullable, avatarUrl: str, description: str, sortOrder: num
}, ['name', 'url'])
tool('list_music_tracks', '列出曲目', {}, [], route('blog/music/tracks'))
tool('get_music_track', '读取曲目详情', { id }, ['id'], route('blog/music/tracks', 'GET', 'id'))
collection('music_track', '曲目', 'blog/music/tracks', {
  title: str, audioMediaId: str, artist: str, album: str, coverMediaId: nullable,
  lrcText: str, durationSec: num, sortOrder: num, visualConfig: obj
}, ['title', 'audioMediaId'])

function businessCall(origin: string, actor: Owner, dispatch: Dispatch): Call {
  return async (path, method = 'GET', data = {}) => {
    const url = new URL('/api/' + path, origin)
    const init: RequestInit = { method }
    if (method === 'GET') {
      for (const [key, value] of Object.entries(data)) url.searchParams.set(key, String(value))
    } else if (data instanceof FormData) {
      init.body = data
    } else {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(data)
    }
    const response = await dispatch(new Request(url, init), actor)
    if (!response.ok) throw new ApiError(response.status, '业务请求失败')
    return response.json()
  }
}

function isObject(v: unknown): v is Data {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

async function invoke(params: Data, call: Call) {
  const entry = registry.get(params.name)
  const args = params.arguments === undefined ? {} : params.arguments
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text', text }] })
  if (!entry) return fail('未知工具')
  if (entry.inputSchema.properties?.confirmed && args?.confirmed !== true &&
      !(params.name === 'run_media_gc' && args?.dryRun === true)) return fail(entry.description)
  if (!valid(entry.inputSchema, args)) return fail('参数无效，请检查工具的 inputSchema')
  try {
    const result = await entry.run(args, call)
    return { content: [{ type: 'text', text: JSON.stringify(result) }] }
  } catch (error) {
    if (error instanceof ApiError) {
      if (params.name === 'generate_item_cover' && error.status === 400) return fail('请检查账号设置中的生图 API 地址、密钥和模型')
      if (error.status === 404) return fail('指定资源不存在')
      if (error.status === 409) return fail('内容重复或版本冲突，请重新读取')
      if (error.status < 500) return fail('请求被拒绝，请检查参数和资源状态')
    }
    return fail('操作失败，请稍后重试')
  }
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext, dispatch: Dispatch) {
  const origin = new URL(request.url).origin
  const source = request.headers.get('origin')
  if (source && source !== origin) return new Response(null, { status: 403 })
  const headers = {
    'cache-control': 'no-store',
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Accept',
    'access-control-expose-headers': 'Mcp-Session-Id',
    'content-type': 'application/json'
  }
  const empty = (status: number) => new Response(null, { status, headers })
  if (request.method === 'OPTIONS') return empty(204)
  let actor: Owner
  try {
    actor = await authenticateToken(request, env, ctx)
  } catch (err) {
    return empty(err instanceof ApiError ? 401 : 500)
  }
  // Stateless transport accepts a session header without retaining client state.
  if (request.method === 'DELETE') return empty(204)
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: headers['access-control-allow-methods'] } })
  let id: string | number | null = null
  const reply = (payload: Data, status = 200) => new Response(JSON.stringify({ jsonrpc: '2.0', id, ...payload }), { status, headers })
  const error = (code: number, message: string, status = 200) => reply({ error: { code, message } }, status)
  const version = request.headers.get('mcp-protocol-version')
  if (version && !versions.includes(version)) return error(-32600, 'Unsupported protocol version', 400)
  let msg: unknown
  try { msg = await request.json() } catch { return error(-32700, 'Parse error', 400) }
  if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
    ('id' in msg && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))) {
    return error(-32600, 'Invalid Request', 400)
  }
  if (!('id' in msg)) return empty(202)
  id = msg.id
  const params = msg.params === undefined ? {} : msg.params
  if (!isObject(params)) return error(-32602, 'Invalid params')
  switch (msg.method) {
    case 'initialize':
      return reply({ result: {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'do-it-laaaaaater', version: '1.0.0' }
      } })
    case 'notifications/initialized': return empty(202)
    case 'ping': return reply({ result: {} })
    case 'tools/list':
      return reply({ result: { tools: Array.from(registry, ([name, { description, inputSchema }]) => ({ name, description, inputSchema })) } })
    case 'tools/call':
      if (typeof params.name !== 'string') return error(-32602, 'Invalid params')
      return reply({ result: await invoke(params, businessCall(origin, actor, dispatch)) })
    default: return error(-32601, 'Method not found')
  }
}
