import { hashToken } from './security'
import { ApiError, type Env } from './types'

export type Owner = { id: string; email: string }

export async function authenticateToken(request: Request, env: Env, ctx: ExecutionContext): Promise<Owner> {
  const match = /^Bearer +(dil_[0-9a-f]{64})$/i.exec(request.headers.get('authorization') || '')
  if (!match) throw new ApiError(401, 'Token 无效或已吊销')
  const hash = await hashToken(match[1])
  const row = await env.DB.prepare(
    `SELECT t.id, t.user_id, t.token_hash, t.last_used_at, u.email
     FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE token_hash = ? AND revoked_at IS NULL`
  ).bind(hash).first<{ id: string; user_id: string; token_hash: string; last_used_at: number | null; email: string }>()
  const encoder = new TextEncoder()
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }
  if (!row || !subtle.timingSafeEqual(encoder.encode(hash), encoder.encode(row.token_hash))) {
    throw new ApiError(401, 'Token 无效或已吊销')
  }
  const now = Date.now()
  if (!row.last_used_at || now - row.last_used_at >= 60000) {
    ctx.waitUntil(env.DB.prepare(
      `UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL
       AND (last_used_at IS NULL OR last_used_at <= ?)`
    ).bind(now, row.id, now - 60000).run().catch(() => undefined))
  }
  return { id: row.user_id, email: row.email }
}

export async function manageTokens(request: Request, env: Env, userId: string) {
  const path = new URL(request.url).pathname
  if (path === '/api/tokens' && request.method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT id, name, token_prefix AS tokenPrefix, created_at AS createdAt, last_used_at AS lastUsedAt
       FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`
    ).bind(userId).all()
    return results
  }
  if (path === '/api/tokens' && request.method === 'POST') {
    const data = await request.json<{ name?: unknown }>().catch(() => null)
    const name = typeof data?.name === 'string' ? data.name.trim() : ''
    if (!name || name.length > 64) throw new ApiError(400, '请输入 1 至 64 个字符的名称')
    const token = 'dil_' + Array.from(crypto.getRandomValues(new Uint8Array(32)),
      byte => byte.toString(16).padStart(2, '0')).join('')
    const id = crypto.randomUUID()
    const createdAt = Date.now()
    const tokenPrefix = token.slice(0, 12)
    await env.DB.prepare(
      'INSERT INTO api_tokens (id,user_id,name,token_prefix,token_hash,created_at) VALUES (?,?,?,?,?,?)'
    ).bind(id, userId, name, tokenPrefix, await hashToken(token), createdAt).run()
    return { id, name, tokenPrefix, createdAt, lastUsedAt: null, token }
  }
  const match = path.match(/^\/api\/tokens\/([^/]+)$/)
  if (match && request.method === 'DELETE') {
    const result = await env.DB.prepare(
      'UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL'
    ).bind(Date.now(), userId, match[1]).run()
    if (!result.meta.changes) throw new ApiError(404, 'Token 不存在或已吊销')
    return { ok: true }
  }
  throw new ApiError(405, '不支持的操作')
}
