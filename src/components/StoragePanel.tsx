import { useEffect, useState } from 'react'
import { fetchStorageAssets, fetchStorageUsage, previewMediaGc, runBlogMediaGc } from '../blog-api'
import type { BlogMediaGcResult, StorageAsset, StorageUsageSnapshot } from '../blog-types'
import { errorMessage } from '../api-error'
import './storage-panel.css'

const groups = [
  ['library', '工作台附件', '#648bd7'], ['blogImage', '博客图片', '#379e8c'],
  ['blogAudio', '博客音频', '#af80d1'], ['blogVideo', '博客视频', '#d39248'],
  ['blogOther', '其他博客媒体', '#8893a6'], ['orphan', '孤儿媒体', '#da7268'],
  ['legacyMemo', '旧便签', '#afa04e']
]
const scopes = { library: '工作台', blog: '博客', memo: '旧便签' }
const kinds: Record<string, string> = { image: '图片', audio: '音频', video: '视频', other: '其他' }
const sources: Record<string, string> = {
  item: '卡片', post: '博文', track: '曲目', page: '页面', catalog: '目录', friend: '友链', settings: '设置'
}
const filters = { q: '', scope: 'all', kind: 'all', sort: 'size_desc', onlyOrphans: '0' }
const recent = (file: StorageAsset) => file.createdAt > Date.now() - 86400000

function bytes(n: number) {
  const i = n ? Math.min(3, Math.floor(Math.log(n) / Math.log(1024))) : 0
  return Number((n / 1024 ** i).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB'][i]
}

function FileDetails({ file, cleanup }: { file: StorageAsset; cleanup: boolean }) {
  return <details>
    <summary>
      {file.thumbUrl ? <img loading="lazy" src={file.thumbUrl} alt="" /> :
        <span className="r2-icon">{({ audio: '♫', video: '▶', image: '▧' } as Record<string, string>)[file.kind] || '▤'}</span>}
      <span className="r2-info">
        <b>{file.name}</b>
        <small>{cleanup
          ? (recent(file) ? '24h 内 · ' : '') + new Date(file.createdAt).toLocaleString('zh-CN')
          : scopes[file.scope] + ' · ' + file.refCount + ' 处引用 · ' + file.sourceHint}</small>
      </span>
      <span className="r2-size">{bytes(file.size)}<small>{new Date(file.createdAt).toLocaleDateString('zh-CN')}</small></span>
    </summary>
    <div className="r2-detail">
      {file.name} · {file.mimeType} · {new Date(file.createdAt).toLocaleString('zh-CN')}
      {file.refs.map(ref => <div key={ref.sourceType + ':' + ref.sourceId}>
        {sources[ref.sourceType] || ref.sourceType} · {ref.label} · {ref.visibility} · {ref.sourceId}
        {ref.path && <a href={ref.path} target="_blank" rel="noreferrer"> 打开博文 ↗</a>}
      </div>)}
      {file.url && <a href={file.url} target="_blank" rel="noreferrer">查看原文件 ↗</a>}
    </div>
  </details>
}

function resultText(stats: BlogMediaGcResult) {
  return `${stats.deletedCount} 个孤儿文件 · ${stats.legacyMemoDeletedCount} 项旧便签 · ${bytes(stats.freedBytes + stats.legacyMemoFreedBytes)}` +
    (stats.skippedReferencedIds.length ? ` · 跳过 ${stats.skippedReferencedIds.length} 个已引用文件` : '')
}

export default function StoragePanel() {
  const [usage, setUsage] = useState<StorageUsageSnapshot>()
  const [version, setVersion] = useState(0)
  const [tab, setTab] = useState('Top 20')
  const [query, setQuery] = useState(filters)
  const [page, setPage] = useState(1)
  const [list, setList] = useState<Awaited<ReturnType<typeof fetchStorageAssets>>>()
  const [selected, setSelected] = useState<string[]>([])
  const [skip, setSkip] = useState(true)
  const [legacy, setLegacy] = useState(false)
  const [preview, setPreview] = useState<BlogMediaGcResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const cleanup = tab === '勾选清理'
  const top = tab === 'Top 20'

  useEffect(() => {
    let active = true
    fetchStorageUsage().then(data => { if (active) setUsage(data) })
      .catch(e => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [version])

  useEffect(() => {
    if (top) return
    let active = true
    setList(undefined)
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ ...query, page: String(page), limit: '12' })
      fetchStorageAssets(params).then(data => { if (active) setList(data) })
        .catch(e => { if (active) setError(errorMessage(e)) })
    }, query.q ? 250 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [top, query, page, version])

  function reset() {
    setPreview(undefined)
    setSelected([])
    setLegacy(false)
    setSkip(true)
    setError('')
    setNotice('')
    setPage(1)
  }

  function filter(patch: Partial<typeof filters>) {
    setPage(1)
    setError('')
    setQuery({ ...query, ...patch })
  }

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try { await action() } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }

  async function selectAll() {
    const ids = new Set<string>()
    for (let i = 1; i <= 50; i++) {
      const data = await fetchStorageAssets(new URLSearchParams({ onlyOrphans: '1', limit: '100', page: String(i) }))
      for (const file of data.items) if (file.orphan && (!skip || !recent(file))) ids.add(file.id)
      if (!data.hasMore) break
      if (i === 50) throw new Error('一次最多选择 5000 个文件，请分批勾选')
    }
    setSelected([...ids])
    setPreview(undefined)
  }

  async function clean() {
    const options = { ids: selected, includeLegacyMemo: legacy, includeRecent: !skip }
    if (!preview) {
      const { wouldDelete } = await previewMediaGc(options)
      if (!Array.isArray(wouldDelete.eligibleIds)) throw new Error('预览缺少文件明细，请刷新重试')
      setPreview(wouldDelete)
      return
    }
    if (!window.confirm('永久清理 ' + resultText(preview) + '？此操作无法撤销。')) return
    setPreview(undefined)
    // 预览时被跳过的文件即使随后成为孤儿，也留到下一次清理。
    const stats = await runBlogMediaGc({ ...options, ids: preview.eligibleIds ?? [] })
    reset()
    setNotice('已清理 ' + resultText(stats))
    setVersion(v => v + 1)
  }

  const files = top ? usage?.topAssets : list?.items
  const ratio = usage ? usage.totalBytes / usage.quotaBytes * 100 : 0
  return <section className="r2-panel" aria-label="R2 媒体容量与资产">
    <div className="r2-line">
      <strong>R2 媒体空间</strong>
      <button type="button" disabled={busy} onClick={() => { reset(); setVersion(v => v + 1) }}>刷新</button>
    </div>
    {usage ? <>
      <div className="r2-line">
        <span><strong>{bytes(usage.totalBytes)}</strong> / {bytes(usage.quotaBytes)}</span>
        <span>{ratio > 0 && ratio < 0.01 ? '<0.01' : ratio.toFixed(2)}%</span>
      </div>
      <div className="r2-bar" aria-hidden="true">
        {groups.map(([key,, color]) => <span key={key} style={{
          background: color, width: usage.breakdown[key].bytes / Math.max(usage.totalBytes, usage.quotaBytes) * 100 + '%'
        }} />)}
      </div>
      <div className="r2-legend">{groups.map(([key, label, color]) =>
        <div key={key}><i style={{ background: color }} />{label}
          <b>{bytes(usage.breakdown[key].bytes)} · {usage.breakdown[key].count} 个</b>
        </div>)}</div>
      <fieldset disabled={busy}>
        <div className="r2-tabs">{['Top 20', '资产浏览', '勾选清理'].map(name =>
          <button type="button" aria-pressed={name === tab} key={name} onClick={() => {
            if (name === tab) return
            reset()
            setTab(name)
            setQuery(name === '勾选清理' ? { ...filters, onlyOrphans: '1' } : filters)
          }}>{name}</button>)}</div>
        {!top && !cleanup && <div className="r2-filters">
          <input type="search" aria-label="搜索文件名" placeholder="搜索文件名" maxLength={200} value={query.q}
            onKeyDown={e => { if (e.key === 'Enter') e.preventDefault() }}
            onChange={e => filter({ q: e.target.value })} />
          <select aria-label="来源" value={query.scope} onChange={e => filter({ scope: e.target.value, onlyOrphans: '0' })}>
            <option value="all">全部来源</option>
            {Object.entries(scopes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="类型" value={query.kind} onChange={e => filter({ kind: e.target.value })}>
            <option value="all">全部类型</option>
            {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="排序" value={query.sort} onChange={e => filter({ sort: e.target.value })}>
            <option value="size_desc">体积从大到小</option><option value="newest">最新上传</option><option value="oldest">最早上传</option>
          </select>
          <label><input type="checkbox" checked={query.onlyOrphans === '1'}
            onChange={e => filter({ onlyOrphans: e.target.checked ? '1' : '0', scope: 'all' })} />仅孤儿</label>
        </div>}
        {cleanup && <div className="r2-line">
          <label><input type="checkbox" checked={skip} onChange={e => {
            setSkip(e.target.checked); setSelected([]); setPreview(undefined)
          }} />跳过 24h 内新文件</label>
          <button type="button" onClick={() => void perform(selectAll)}>全选孤儿</button>
          <button type="button" onClick={() => { setSelected([]); setPreview(undefined) }}>取消选择</button>
        </div>}
        <div className="r2-files">
          {files?.map((file, i) => <div className="r2-row" key={file.scope + file.id}>
            {top && <span>{i + 1}</span>}
            {cleanup && <input type="checkbox" aria-label={'选择 ' + file.name}
              disabled={!file.orphan || (skip && recent(file))} checked={selected.includes(file.id)}
              onChange={e => {
                setSelected(e.target.checked ? [...selected, file.id] : selected.filter(id => id !== file.id))
                setPreview(undefined)
              }} />}
            <FileDetails file={file} cleanup={cleanup} />
          </div>)}
          {!files && !error && '读取中…'}
          {files?.length === 0 && '暂无符合条件的文件'}
        </div>
        {!top && list && <div className="r2-line">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
          第 {page} 页 · 共 {list.total} 项
          <button type="button" disabled={!list.hasMore} onClick={() => setPage(page + 1)}>下一页</button>
        </div>}
        {cleanup && <>
          {usage.legacyMemoCount > 0 && <label><input type="checkbox" checked={legacy}
            onChange={e => { setLegacy(e.target.checked); setPreview(undefined) }} />
            清理全部旧便签附件和画布（共 {usage.legacyMemoCount} 项）</label>}
          {preview && <div role="status">预计清理 {resultText(preview)}</div>}
          <div className="r2-line">
            已选 {selected.length} 个孤儿文件
            <button type="button" className={preview ? 'r2-danger' : ''}
              disabled={(!selected.length && !legacy) || (!!preview && !preview.deletedCount && !preview.legacyMemoDeletedCount)}
              onClick={() => void perform(clean)}>{busy ? '处理中…' : preview ? '确认清理' : '预览清理'}</button>
          </div>
        </>}
      </fieldset>
    </> : !error && '正在统计…'}
    {error && <div role="alert">{error}</div>}
    {notice && <div role="status">{notice}</div>}
  </section>
}
