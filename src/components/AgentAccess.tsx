import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage, jsonRequest } from '../api'
import { AppIcon } from './AppIcon'
import { showToast } from './Toast'
import './agent-access.css'

type TokenInfo = { id: string; name: string; tokenPrefix: string; createdAt: number; lastUsedAt: number | null }

export function AgentAccess() {
  const [tokens, setTokens] = useState<TokenInfo[]>([])
  const [name, setName] = useState('')
  const [fresh, setFresh] = useState<{ id: string; token: string } | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const url = location.origin + '/api/mcp'
  const config = JSON.stringify({
    mcpServers: { doit: { type: 'http', url, headers: { Authorization: 'Bearer ${DOIT_API_TOKEN}' } } }
  }, null, 2)

  useEffect(() => {
    let active = true
    api<TokenInfo[]>('/api/tokens')
      .then(rows => { if (active) setTokens(rows) })
      .catch(err => { if (active) setError(errorMessage(err)) })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [])

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      showToast('success', '已复制')
    } catch {
      setError('浏览器未允许复制，请手动选中并复制。')
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || busy || fresh) return
    setBusy(true)
    setError('')
    try {
      const { token, ...row } = await jsonRequest<TokenInfo & { token: string }>('/api/tokens', 'POST', { name })
      setTokens(current => [row, ...current])
      setFresh({ id: row.id, token })
      setName('')
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function revoke(row: TokenInfo) {
    if (!window.confirm('吊销「' + row.name + '」后，使用它的客户端将立即失去访问权限。确定吊销？')) return
    setBusy(true)
    setError('')
    try {
      await api('/api/tokens/' + row.id, { method: 'DELETE' })
      setTokens(current => current.filter(t => t.id !== row.id))
      if (fresh?.id === row.id) setFresh(null)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return (
    <section className="fig-card account-section agent-access" aria-label="Agent / MCP 接入">
      <div className="account-section-heading">
        <AppIcon name="link" size={20} />
        <div>
          <h3>Agent / MCP 接入</h3>
          <p className="field-hint">每个 Token 都可读写全部业务数据。建议为每个客户端单独创建，方便随时吊销。</p>
        </div>
      </div>
      <div className="agent-row">
        <code>{url}</code>
        <button className="btn btn-subtle btn-sm" onClick={() => copy(url)}>复制地址</button>
      </div>
      <details>
        <summary>Kettu 配置模板</summary>
        <pre>{config}</pre>
        <p className="field-hint">将 Token 存入客户端环境变量 DOIT_API_TOKEN，配置中的占位符保持原样。</p>
        <button className="btn btn-subtle btn-sm" onClick={() => copy(config)}>复制配置</button>
      </details>
      {fresh ? (
        <div className="agent-secret" role="status">
          <strong>仅显示一次，请立即保存 Token</strong>
          <code>{fresh.token}</code>
          <div>
            <button className="btn btn-primary btn-sm" onClick={() => copy(fresh.token)}>复制 Token</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setFresh(null)}>已保存，隐藏</button>
          </div>
        </div>
      ) : (
        <form className="agent-row" onSubmit={create}>
          <input className="input" aria-label="Token 名称" placeholder="Token 名称，如 Kettu、Codex"
            value={name} maxLength={64} onChange={e => setName(e.target.value)} />
          <button className="btn btn-primary btn-sm" disabled={busy || !name.trim()}>创建 Token</button>
        </form>
      )}
      {error && <div role="alert" className="notice notice-error">{error}</div>}
      {!busy && !error && !tokens.length && <span className="field-hint">暂无有效 Token</span>}
      {tokens.map(row => (
        <div key={row.id} className="agent-row agent-record">
          <div>
            <strong>{row.name}</strong> <code>{row.tokenPrefix}…</code>
            <div className="field-hint">创建于 {new Date(row.createdAt).toLocaleString()}</div>
            <div className="field-hint">最近使用 {row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : '尚未使用'}</div>
          </div>
          <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => revoke(row)}>吊销</button>
        </div>
      ))}
    </section>
  )
}
