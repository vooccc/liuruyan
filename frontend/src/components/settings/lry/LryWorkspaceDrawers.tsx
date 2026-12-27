import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  FileCode2,
  Loader2,
  Lock,
  Sparkles,
  X,
} from 'lucide-react'
import {
  formatApproxTokens,
  formatChars,
  formatIsoShort,
  getLryAudit,
  getLryCompiledPrompt,
  saveLryMemoryFile,
  saveLryRule,
  saveLryWorkflow,
  type LryAuditRecord,
  type LryCompiledPromptResponse,
} from '../../../api/lry'

/* ============================================================================
   1. 编译后 System Prompt 透视抽屉
   ============================================================================ */

export function CompiledPromptDrawer({
  open,
  workspace,
  onClose,
}: {
  open: boolean
  workspace: string | null
  onClose: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [data, setData] = useState<LryCompiledPromptResponse | null>(null)
  const [section, setSection] = useState<'static' | 'dynamic'>('static')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    getLryCompiledPrompt(workspace)
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, workspace])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const activeText = section === 'static' ? data?.static_text ?? '' : data?.dynamic_text ?? ''
  const activeChars = section === 'static' ? data?.static_chars ?? 0 : data?.dynamic_chars ?? 0

  const handleCopy = async () => {
    if (!activeText) return
    try {
      await navigator.clipboard.writeText(activeText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="lry-drawer-backdrop" onClick={onClose}>
      <aside
        className="lry-drawer"
        role="dialog"
        aria-label="Prompt 注入预览"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="lry-drawer-head">
          <div>
            <h3 className="lry-drawer-title">注入上下文透视</h3>
            <p className="lry-drawer-sub">
              查看下一轮对话实际拼装进 System Prompt 的真实内容与缓存分层
            </p>
          </div>
          <button type="button" className="lry-icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </header>

        <div className="lry-drawer-body">
          {loading ? (
            <div className="lry-empty">
              <Loader2 size={18} className="spin" />
              <span style={{ fontSize: 12.5 }}>正在编译当前工作区上下文…</span>
            </div>
          ) : err ? (
            <div className="lry-inline-alert is-danger" style={{ margin: 0 }}>
              <AlertTriangle size={15} />
              <span>{err}</span>
            </div>
          ) : data ? (
            <>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div className="lry-seg-control">
                  <button
                    type="button"
                    className={`lry-seg-btn ${section === 'static' ? 'is-active' : ''}`}
                    onClick={() => setSection('static')}
                  >
                    静态缓存段 · {formatChars(data.static_chars)}
                  </button>
                  <button
                    type="button"
                    className={`lry-seg-btn ${section === 'dynamic' ? 'is-active' : ''}`}
                    onClick={() => setSection('dynamic')}
                  >
                    动态进度段 · {formatChars(data.dynamic_chars)}
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="lry-meta-mono" style={{ color: 'var(--text-muted)' }}>
                    {formatApproxTokens(activeChars)}
                  </span>
                  <button
                    type="button"
                    className="lry-btn-ghost"
                    onClick={handleCopy}
                    disabled={!activeText}
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                    {copied ? '已复制' : '复制原文'}
                  </button>
                </div>
              </div>

              {data.has_truncation && (
                <div className="lry-inline-alert is-danger" style={{ margin: '12px 0 0' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    检测到截断标记（<code>WARNING: exceeded</code>）。部分尾部内容未能进入模型视野，建议精简或归档低优先级条目。
                  </span>
                </div>
              )}

              <div
                style={{
                  marginTop: 10,
                  fontSize: 11.5,
                  color: 'var(--text-muted)',
                  lineHeight: 1.5,
                }}
              >
                {section === 'static'
                  ? '静态段包含所有启用规则（按字典序稳定拼接）、工作流索引与代码地图指针，置于 Prompt Cache 稳定前缀内。'
                  : '动态段即 PROJECT_NOTES.md，紧贴用户本轮消息前注入，不缓存，保持精炼可获得最高注意力权重。'}
              </div>

              {activeText ? (
                <pre className="lry-prompt-pre">{activeText}</pre>
              ) : (
                <div className="lry-empty" style={{ padding: '48px 16px' }}>
                  <FileCode2 size={20} style={{ color: 'var(--text-muted)' }} />
                  <span style={{ fontSize: 12.5 }}>该分段当前为空，不会占用任何上下文预算。</span>
                </div>
              )}
            </>
          ) : null}
        </div>
      </aside>
    </div>
  )
}

/* ============================================================================
   2. 变更审计时间线抽屉（读取 data_dir/lry_writes.jsonl）
   ============================================================================ */

const ACTION_LABEL: Record<string, { text: string; tone: string }> = {
  created: { text: '新建', tone: 'lry-badge-ok' },
  updated: { text: '更新', tone: 'lry-badge-indigo' },
  appended: { text: '追加', tone: 'lry-badge-indigo' },
  auto_archived: { text: '满额归档', tone: 'lry-badge-warn' },
  archived: { text: '归档', tone: 'lry-badge-high' },
  restored: { text: '恢复', tone: 'lry-badge-ok' },
}

export function AuditTimelineDrawer({
  open,
  workspace,
  onClose,
}: {
  open: boolean
  workspace: string | null
  onClose: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [items, setItems] = useState<LryAuditRecord[]>([])
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    getLryAudit({ limit: 60, workspace })
      .then((res) => {
        if (!cancelled) setItems(res.items)
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, workspace])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="lry-drawer-backdrop" onClick={onClose}>
      <aside
        className="lry-drawer"
        role="dialog"
        aria-label="工作区变更审计日志"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="lry-drawer-head">
          <div>
            <h3 className="lry-drawer-title">变更记录</h3>
            <p className="lry-drawer-sub">
              追踪 AI 角色与手动编辑对当前工作区知识资产的每次写入与归档
            </p>
          </div>
          <button type="button" className="lry-icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </header>

        <div className="lry-drawer-body">
          {loading ? (
            <div className="lry-empty">
              <Loader2 size={18} className="spin" />
            </div>
          ) : err ? (
            <div className="lry-inline-alert is-danger" style={{ margin: 0 }}>
              <AlertTriangle size={15} />
              <span>{err}</span>
            </div>
          ) : items.length === 0 ? (
            <div className="lry-empty">
              <div className="lry-empty-icon">
                <Clock size={18} />
              </div>
              <p className="lry-empty-title">暂无写入记录</p>
              <p className="lry-empty-desc">
                当 AI 调用工作区工具或你在此界面编辑、归档文件时，变更轨迹会自动沉淀在此处。
              </p>
            </div>
          ) : (
            <div className="lry-timeline">
              {items.map((rec, idx) => {
                const badge = ACTION_LABEL[rec.action] ?? {
                  text: rec.action,
                  tone: 'lry-badge-neutral',
                }
                const actorLabel =
                  rec.agent_id === 'user-ui'
                    ? '工作区面板'
                    : rec.agent_id === 'unknown'
                      ? '系统 / AI'
                      : rec.agent_id
                return (
                  <div key={`${rec.ts ?? idx}-${rec.path}-${idx}`} className="lry-timeline-item">
                    <div className="lry-timeline-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                        <span className="lry-timeline-actor">{actorLabel}</span>
                        <span className={`lry-badge ${badge.tone}`}>{badge.text}</span>
                        {rec.tool_name && (
                          <span className="lry-meta-mono" style={{ color: 'var(--text-muted)' }}>
                            {rec.tool_name}
                          </span>
                        )}
                      </div>
                      <span className="lry-timeline-time">{formatIsoShort(rec.ts)}</span>
                    </div>
                    <div className="lry-timeline-path">{rec.relative_path}</div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  )
}

/* ============================================================================
   3. 新建资产轻量弹窗（规则 / 工作流 / 记忆）
   ============================================================================ */

export type CreateAssetKind = 'rule' | 'workflow' | 'memory'

function todayIso(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function slugifyHint(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]/g, '')
    .slice(0, 60)
}

export function CreateAssetModal({
  kind,
  workspace,
  nextRulePrefix,
  onClose,
  onCreated,
}: {
  kind: CreateAssetKind | null
  workspace: string | null
  nextRulePrefix?: string
  onClose: () => void
  onCreated: (createdId: string, isPrivate?: boolean) => void
}) {
  const [slug, setSlug] = useState('')
  const [topic, setTopic] = useState('')
  const [severity, setSeverity] = useState<'critical' | 'high' | 'warning' | 'info'>('critical')
  const [description, setDescription] = useState('')
  const [memKind, setMemKind] = useState<'adr' | 'insight' | 'handover' | 'note'>('insight')
  const [isPrivate, setIsPrivate] = useState(false)
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!kind) return
    setSlug(kind === 'rule' && nextRulePrefix ? `${nextRulePrefix}-` : '')
    setTopic('')
    setSeverity('critical')
    setDescription('')
    setMemKind('insight')
    setIsPrivate(false)
    setBody('')
    setErr(null)
  }, [kind, nextRulePrefix])

  useEffect(() => {
    if (!kind) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [kind, onClose])

  if (!kind) return null

  const titleMap: Record<CreateAssetKind, string> = {
    rule: '新建项目规则',
    workflow: '新建项目工作流',
    memory: '沉淀项目记忆',
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr(null)
    const today = todayIso()
    const cleanSlug = slugifyHint(slug)

    if (!cleanSlug) {
      setErr('请填写合法的文件标识（支持英文短横线或中文，不含斜杠）')
      return
    }

    setSaving(true)
    try {
      if (kind === 'rule') {
        const displayTopic = topic.trim() || cleanSlug
        const contentBody =
          body.trim() ||
          `# ${displayTopic}\n\n## 红线\n\n在此描述不可违反的架构约束或常见坑。\n\n## 正确做法\n\n- ...\n`
        const full = `---\nseverity: ${severity}\nadded: ${today}\nby: user-ui\ntopic: ${displayTopic}\n---\n\n${contentBody}\n`
        await saveLryRule(cleanSlug, full, workspace)
        onCreated(cleanSlug)
      } else if (kind === 'workflow') {
        const desc = description.trim() || `${cleanSlug} 标准执行流程`
        const contentBody =
          body.trim() ||
          `# ${cleanSlug}\n\n1. 先确认目标范围与前置条件\n2. 执行核心变更\n3. 运行验证并检查回归\n`
        const full = `---\ndescription: ${desc}\nadded: ${today}\nby: user-ui\n---\n\n${contentBody}\n`
        await saveLryWorkflow(cleanSlug, full, workspace)
        onCreated(cleanSlug)
      } else {
        const displayTopic = topic.trim() || cleanSlug
        const filename = `${memKind}_${cleanSlug}_${today}.md`
        const contentBody =
          body.trim() || `# ${displayTopic}\n\n记录背景、关键决策与后续参考要点。\n`
        const fmLines = [
          '---',
          `kind: ${memKind}`,
          `topic: ${displayTopic}`,
          `added: ${today}`,
          'by: user-ui',
        ]
        if (isPrivate) fmLines.push('private: true')
        fmLines.push('---', '')
        await saveLryMemoryFile(filename, `${fmLines.join('\n')}\n${contentBody}\n`, {
          isPrivate,
          workspace,
        })
        onCreated(filename, isPrivate)
      }
      onClose()
    } catch (error) {
      setErr(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="lry-modal-backdrop" onClick={onClose}>
      <form
        className="lry-modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="lry-modal-head">
          <h3>{titleMap[kind]}</h3>
          <button type="button" className="lry-icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="lry-modal-body">
          {kind === 'rule' && (
            <>
              <div className="lry-field-row">
                <div className="lry-field">
                  <label>文件标识（决定加载顺序）</label>
                  <input
                    className="lry-input"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                    placeholder="例如 11-api-error-contract"
                    autoFocus
                  />
                </div>
                <div className="lry-field">
                  <label>约束级别</label>
                  <select
                    className="lry-input"
                    value={severity}
                    onChange={(e) =>
                      setSeverity(e.target.value as 'critical' | 'high' | 'warning' | 'info')
                    }
                  >
                    <option value="critical">红线 (critical)</option>
                    <option value="high">高优 (high)</option>
                    <option value="warning">提醒 (warning)</option>
                    <option value="info">说明 (info)</option>
                  </select>
                </div>
              </div>
              <div className="lry-field">
                <label>中文主题摘要</label>
                <input
                  className="lry-input"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  placeholder="例如 API 错误码统一契约"
                />
              </div>
            </>
          )}

          {kind === 'workflow' && (
            <>
              <div className="lry-field">
                <label>工作流命令名（聊天时通过 /{slugifyHint(slug) || 'name'} 触发）</label>
                <input
                  className="lry-input"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="例如 release-checklist"
                  autoFocus
                />
              </div>
              <div className="lry-field">
                <label>一句话描述（仅此行常驻 System Prompt 索引）</label>
                <input
                  className="lry-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="例如 发版前构建、测试与打包的标准核对步骤"
                />
              </div>
            </>
          )}

          {kind === 'memory' && (
            <>
              <div className="lry-field-row">
                <div className="lry-field">
                  <label>记忆标识</label>
                  <input
                    className="lry-input"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                    placeholder="例如 auth-refactor"
                    autoFocus
                  />
                </div>
                <div className="lry-field">
                  <label>类型</label>
                  <select
                    className="lry-input"
                    value={memKind}
                    onChange={(e) =>
                      setMemKind(e.target.value as 'adr' | 'insight' | 'handover' | 'note')
                    }
                  >
                    <option value="adr">架构决策 (adr)</option>
                    <option value="insight">经验洞察 (insight)</option>
                    <option value="handover">阶段交接 (handover)</option>
                    <option value="note">普通备忘 (note)</option>
                  </select>
                </div>
              </div>
              <div className="lry-field">
                <label>中文主题</label>
                <input
                  className="lry-input"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  placeholder="例如 为什么最终选择静态/动态双段缓存"
                />
              </div>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                />
                <Lock size={12} />
                存为私密记忆（写入 .lry/private/memory/，自动加入 .gitignore 不入库）
              </label>
            </>
          )}

          <div className="lry-field">
            <label>正文内容（可选，留空将生成结构化模板）</label>
            <textarea
              className="lry-editor-textarea"
              style={{ minHeight: 130 }}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="支持完整 Markdown 语法…"
            />
          </div>

          {err && (
            <div style={{ fontSize: 12, color: 'var(--lry-critical)' }}>{err}</div>
          )}
        </div>

        <div className="lry-modal-foot">
          <button type="button" className="lry-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="lry-btn-ink" disabled={saving}>
            {saving ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
            创建并打开
          </button>
        </div>
      </form>
    </div>
  )
}
