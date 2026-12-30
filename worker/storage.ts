import { ApiError, type Env } from './types'

// UNION 去重，循环配对也会终止。配对文件继承引用来源。
export const mediaRefs = `WITH RECURSIVE
  owner AS (SELECT ? AS uid),
  refs(media_id, source_type, source_id, visibility) AS (
    SELECT media_id, source_type, source_id, visibility FROM blog_media_refs
      WHERE user_id = (SELECT uid FROM owner)
    UNION
    SELECT m.paired_media_id, r.source_type, r.source_id, r.visibility
      FROM refs r JOIN blog_media m ON m.id = r.media_id
      WHERE m.user_id = (SELECT uid FROM owner) AND m.paired_media_id IS NOT NULL
  )`

const inventory = `${mediaRefs},
  files AS (
    SELECT 'library' scope, a.id, a.original_name name, a.mime_type mimeType, a.size, a.created_at createdAt,
      a.item_id itemId, i.title itemTitle, 0 orphan, NULL mediaKind
      FROM assets a LEFT JOIN items i ON i.id = a.item_id AND i.user_id = a.user_id
      WHERE a.user_id = (SELECT uid FROM owner)
    UNION ALL
    SELECT 'blog', m.id, m.original_name, m.mime_type, m.size, m.created_at, NULL, NULL,
      m.id NOT IN (SELECT media_id FROM refs), m.kind
      FROM blog_media m WHERE m.user_id = (SELECT uid FROM owner)
    UNION ALL
    SELECT 'memo', file_id, file_id, mime_type, size, created_at, NULL, NULL, 0, NULL
      FROM memo_assets WHERE user_id = (SELECT uid FROM owner)
  ), assets_view AS (
    SELECT *, CASE WHEN mediaKind IN ('image','audio','video') THEN mediaKind
      WHEN mimeType LIKE 'image/%' THEN 'image'
      WHEN mimeType LIKE 'audio/%' THEN 'audio'
      WHEN mimeType LIKE 'video/%' THEN 'video' ELSE 'other' END kind FROM files
  )`

const labels = `${mediaRefs}
  SELECT r.media_id mediaId, r.source_type sourceType, r.source_id sourceId, r.visibility,
    COALESCE(NULLIF(p.title,''), t.title, b.title, c.title, f.name,
      CASE r.source_type WHEN 'settings' THEN '博客设置' WHEN 'post' THEN '未命名博文' ELSE r.source_id END) label,
    p.short_id shortId, p.type postType
  FROM refs r CROSS JOIN owner o
  LEFT JOIN blog_posts p ON r.source_type='post' AND p.id=r.source_id AND p.user_id=o.uid
  LEFT JOIN blog_music_tracks t ON r.source_type='track' AND t.id=r.source_id AND t.user_id=o.uid
  LEFT JOIN blog_pages b ON r.source_type='page' AND b.slug=r.source_id AND b.user_id=o.uid
  LEFT JOIN blog_catalog_items c ON r.source_type='catalog' AND c.id=r.source_id AND c.user_id=o.uid
  LEFT JOIN blog_friends f ON r.source_type='friend' AND f.id=r.source_id AND f.user_id=o.uid
  WHERE r.media_id IN (SELECT value FROM json_each(?)) ORDER BY r.source_type, r.source_id`

interface FileRow {
  scope: 'library' | 'blog' | 'memo'
  id: string
  name: string
  mimeType: string
  kind: string
  size: number
  createdAt: number
  itemId: string | null
  itemTitle: string | null
  orphan: number
  mediaKind: string | null
}

interface Source {
  sourceType: string
  sourceId: string
  visibility: string
  label: string
  path?: string
}

export async function listAssets(db: Env['DB'], uid: string, params: URLSearchParams) {
  function choice(key: string, options: string[]) {
    const value = params.get(key) ?? options[0]
    if (!options.includes(value)) throw new ApiError(400, key + ' 参数无效')
    return value
  }
  function positive(key: string, fallback: number) {
    const raw = params.get(key) ?? String(fallback)
    if (!/^[1-9]\d{0,6}$/.test(raw)) throw new ApiError(400, key + ' 超出范围')
    return Number(raw)
  }
  const scope = choice('scope', ['all','library','blog','memo'])
  const kind = choice('kind', ['all','image','audio','video','other'])
  const orphan = choice('onlyOrphans', ['0','1'])
  const sort = choice('sort', ['size_desc','newest','oldest'])
  const order = sort === 'size_desc' ? 'size DESC, createdAt DESC' : sort === 'newest' ? 'createdAt DESC' : 'createdAt ASC'
  const page = positive('page', 1)
  const limit = Math.min(100, positive('limit', 20))
  const q = (params.get('q') ?? '').trim()
  if (q.length > 200) throw new ApiError(400, '文件名过长')
  const filter = `FROM assets_view WHERE (? = 'all' OR scope = ?) AND (? = 'all' OR kind = ?)
    AND (? = '0' OR orphan = 1) AND instr(lower(name), lower(?)) > 0`
  const args = [uid, scope, scope, kind, kind, orphan, q]
  const [count, rows] = await Promise.all([
    db.prepare(`${inventory} SELECT COUNT(*) total ${filter}`).bind(...args).first<{ total: number }>(),
    db.prepare(`${inventory} SELECT * ${filter} ORDER BY ${order}, scope, id LIMIT ? OFFSET ?`)
      .bind(...args, limit, (page - 1) * limit).all<FileRow>()
  ])
  const ids = rows.results.filter(row => row.scope === 'blog').map(row => row.id)
  const sources = new Map<string, Source[]>()
  if (ids.length) {
    const result = await db.prepare(labels).bind(uid, JSON.stringify(ids))
      .all<Source & { mediaId: string; shortId: string; postType: string }>()
    for (const { mediaId, shortId, postType, ...source } of result.results) {
      if (shortId) source.path = '/' + (postType === 'moment' ? 'moments' : 'articles') + '/' + encodeURIComponent(shortId)
      if (!sources.has(mediaId)) sources.set(mediaId, [])
      sources.get(mediaId)!.push(source)
    }
  }
  const items = rows.results.map(({ orphan, mediaKind, ...row }) => {
    const refs: Source[] = row.itemId
      ? [{ sourceType: 'item', sourceId: row.itemId, label: row.itemTitle || '未命名卡片', visibility: 'private' }]
      : row.scope === 'blog' ? sources.get(row.id) ?? [] : []
    const base = row.scope === 'memo' ? null :
      (row.scope === 'blog' ? '/api/blog/media/' : '/api/assets/') + encodeURIComponent(row.id)
    const url = row.scope === 'library' ? base + '?variant=original' : base
    return { ...row, mediaKind, url, thumbUrl: base && row.kind === 'image' ? base + '?variant=thumb' : null,
      refs, refCount: refs.length, orphan: Boolean(orphan) && !refs.length,
      sourceHint: refs[0]?.label ?? (row.scope === 'memo' ? '旧便签' : '孤儿媒体') }
  })
  const total = count?.total ?? 0
  return { items, total, page, limit, hasMore: page * limit < total }
}

export async function storageUsage(db: Env['DB'], uid: string, quotaBytes: number) {
  const [summary, canvas, top] = await Promise.all([
    db.prepare(`${inventory} SELECT CASE WHEN scope='library' THEN 'library' WHEN scope='memo' THEN 'legacyMemo'
      WHEN orphan THEN 'orphan' WHEN kind='image' THEN 'blogImage' WHEN kind='audio' THEN 'blogAudio'
      WHEN kind='video' THEN 'blogVideo' ELSE 'blogOther' END bucket,
      SUM(size) bytes, COUNT(*) count FROM assets_view GROUP BY bucket`)
      .bind(uid).all<{ bucket: string; bytes: number; count: number }>(),
    db.prepare('SELECT COUNT(*) AS count FROM memo_canvas WHERE user_id = ?').bind(uid).first<{ count: number }>(),
    listAssets(db, uid, new URLSearchParams())
  ])
  const breakdown = Object.fromEntries(['library','blogImage','blogAudio','blogVideo','blogOther','orphan','legacyMemo']
    .map(key => [key, { bytes: 0, count: 0 }]))
  for (const { bucket, bytes, count } of summary.results) breakdown[bucket] = { bytes, count }
  const { library, legacyMemo, orphan } = breakdown
  const totalBytes = Object.values(breakdown).reduce((sum, part) => sum + part.bytes, 0)
  return { breakdown, topAssets: top.items, totalBytes, quotaBytes,
    libraryAssetsBytes: library.bytes, memoAssetsBytes: legacyMemo.bytes,
    blogMediaBytes: totalBytes - library.bytes - legacyMemo.bytes,
    orphanBlogMediaCount: orphan.count, orphanBlogMediaBytes: orphan.bytes,
    legacyMemoCount: legacyMemo.count + (canvas?.count ?? 0) }
}
