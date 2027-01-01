/**
 * 自定义请求头编辑弹窗。
 *
 * 用途：聚合 router (OpenRouter / 各类三方转发) 等会按 User-Agent /
 * HTTP-Referer / X-Title 鉴别合法客户端，缺则返 403 "Your request was blocked"。
 * 项目级默认头已在 backend/utils/llm_headers.py 集中管理，
 * 极少数特殊 router 需要用户在这里**手动覆盖**为它们要求的具体 headers。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Check, Loader2, RotateCcw, Sparkles, Trash2, X } from 'lucide-react'

import { getDefaultHeaders, updateProvider, type ProviderView } from '../../api/providers'
import { useI18n } from '../../i18n'

interface ExtraHeadersDialogProps {
  provider: ProviderView
  onClose: () => void
  onSaved: () => void
}

export default function ExtraHeadersDialog({
  provider, onClose, onSaved,
}: ExtraHeadersDialogProps) {
  const { t } = useI18n()
  const initialOverride = provider.extra_headers ?? {}

  const [baseline, setBaseline] = useState<Record<string, string> | null>(null)
  const [presets, setPresets] = useState<Record<string, Record<string, string>> | null>(null)
  const [text, setText] = useState<string>(
    JSON.stringify(initialOverride, null, 2) === '{}'
      ? '{}'
      : JSON.stringify(initialOverride, null, 2),
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadingBaseline, setLoadingBaseline] = useState(true)

  useEffect(() => {
    let alive = true
    getDefaultHeaders(provider.transport)
      .then((res) => {
        if (!alive) return
        setBaseline(res.headers)
        if (res.presets) {
          setPresets(res.presets)
        }
        if (Object.keys(initialOverride).length === 0) {
          setText(JSON.stringify(res.headers, null, 2))
        }
      })
      .catch((e) => {
        console.warn('[ExtraHeadersDialog] 拉项目默认 headers 失败', e)
      })
      .finally(() => {
        if (alive) setLoadingBaseline(false)
      })
    return () => { alive = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 跨协议旧请求头检测（如 Anthropic 下却残留 codex 头）
  const hasStaleCrossProtocolHeaders = useMemo(() => {
    if (!provider.extra_headers || Object.keys(provider.extra_headers).length === 0) return false
    const keys = Object.keys(provider.extra_headers)
    const vals = Object.values(provider.extra_headers)
    const isCodex = keys.some(k => k.toLowerCase().includes('codex')) || vals.some(v => typeof v === 'string' && v.toLowerCase().includes('codex'))
    const isAnthropic = keys.some(k => k.toLowerCase().includes('anthropic')) || vals.some(v => typeof v === 'string' && v.toLowerCase().includes('claude'))
    if (provider.transport === 'anthropic_messages' && isCodex) return 'openai'
    if (provider.transport === 'openai_chat' && isAnthropic) return 'anthropic'
    return false
  }, [provider.extra_headers, provider.transport])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  let parsed: Record<string, string> | null = null
  let parseError: string | null = null
  try {
    const trimmed = text.trim()
    if (trimmed === '') {
      parsed = {}
    } else {
      const obj = JSON.parse(trimmed)
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        parseError = t('extraHeaders.errNotObject')
      } else {
        const bad = Object.entries(obj).find(([, v]) => typeof v !== 'string')
        if (bad) {
          parseError = t('extraHeaders.errNotString', { field: bad[0] })
        } else {
          parsed = obj as Record<string, string>
        }
      }
    }
  } catch (e) {
    parseError = e instanceof Error ? e.message : t('extraHeaders.errParse')
  }

  const canSubmit = !saving && parseError === null

  const diffFromBaseline = (full: Record<string, string>): Record<string, string> => {
    if (!baseline) return full
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(full)) {
      if (baseline[k] !== v) out[k] = v
    }
    return out
  }

  const onSubmit = async () => {
    if (!canSubmit || parsed === null) return
    setSaving(true)
    setError(null)
    try {
      const toSave = diffFromBaseline(parsed)
      await updateProvider(provider.id, { extra_headers: toSave })
      onSaved()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('addModel.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const resetToBaseline = () => {
    if (!baseline) return
    setText(JSON.stringify(baseline, null, 2))
  }

  const applyClaudeCodePreset = () => {
    const ccPreset = presets?.claude_code ?? {
      'User-Agent': 'claude-cli/2.1.263 (Claude Code, external, cli)',
      'X-App': 'cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,prompt-caching-2024-07-31,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
    }
    setText(JSON.stringify(ccPreset, null, 2))
  }

  const clearAll = () => {
    setText('{}')
  }

  const downOnOverlayRef = useRef(false)
  const onOverlayMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    downOnOverlayRef.current = e.target === e.currentTarget
  }
  const onOverlayMouseUp = (e: MouseEvent<HTMLDivElement>) => {
    if (downOnOverlayRef.current && e.target === e.currentTarget) onClose()
    downOnOverlayRef.current = false
  }

  const headerCount = useMemo(() => {
    if (!parsed) return 0
    return Object.keys(diffFromBaseline(parsed)).length
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, baseline])

  const node = (
    <div className="lr-mm-overlay" onMouseDown={onOverlayMouseDown} onMouseUp={onOverlayMouseUp}>
      <div className="lr-mm-panel" style={{ width: 'min(560px, 94vw)' }}>
        <header className="lr-mm-header">
          <div className="lr-mm-header__text">
            <div className="lr-mm-header__title">{t('extraHeaders.title')}</div>
            <div className="lr-mm-header__sub">
              {provider.name} ·{' '}
              {loadingBaseline
                ? t('extraHeaders.loading')
                : t('extraHeaders.overrideCount', { count: headerCount })}
            </div>
          </div>
          <button type="button" className="lr-mm-close" onClick={onClose} title={t('addProvider.closeTitle')}>
            <X size={16} />
          </button>
        </header>

        <div className="lr-addform">
          <div className="lr-addform__field">
            <label className="lr-addform__label">{t('extraHeaders.label')}</label>
            {hasStaleCrossProtocolHeaders && (
              <div className="lr-addform__err" style={{ marginBottom: 8, background: 'var(--amber-subtle, #fff8c5)', borderColor: 'var(--amber-border, #d4a72c)', color: 'var(--amber-fg, #7d4e00)' }}>
                <AlertCircle size={12} />
                {t('extraHeaders.staleWarn', {
                  protocol: hasStaleCrossProtocolHeaders === 'openai' ? 'OpenAI / Codex' : 'Anthropic',
                })}
              </div>
            )}
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              autoFocus
              rows={10}
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, monospace',
                fontSize: '12px',
                lineHeight: 1.5,
                resize: 'vertical',
                width: '100%',
                padding: '8px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-color, #d0d7de)',
                background: 'var(--input-bg, #fff)',
                color: 'var(--text-color, #24292f)',
              }}
              placeholder={'{\n  "Header-Name": "Header-Value"\n}'}
            />
            {parseError && (
              <div className="lr-addform__err">
                <AlertCircle size={11} /> {parseError}
              </div>
            )}
            <div className="lr-addform__hint">
              {t('extraHeaders.hintLine1')}<br />
              {t('extraHeaders.hintLine2')}
            </div>
            <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="lr-mm-btn ghost"
                onClick={resetToBaseline}
                disabled={saving || loadingBaseline || !baseline}
                style={{ fontSize: 11 }}
                title={t('extraHeaders.resetDefaultTitle')}
              >
                <RotateCcw size={11} /> {t('extraHeaders.resetDefault')}
              </button>
              <button
                type="button"
                className="lr-mm-btn ghost"
                onClick={applyClaudeCodePreset}
                disabled={saving}
                style={{ fontSize: 11 }}
                title={t('extraHeaders.claudePresetTitle')}
              >
                <Sparkles size={11} /> {t('extraHeaders.claudePreset')}
              </button>
              <button
                type="button"
                className="lr-mm-btn ghost"
                onClick={clearAll}
                disabled={saving}
                style={{ fontSize: 11 }}
                title={t('extraHeaders.clearTitle')}
              >
                <Trash2 size={11} /> {t('extraHeaders.clear')}
              </button>
            </div>
          </div>

          {error && (
            <div className="lr-addform__err lr-addform__err--block">
              <AlertCircle size={13} /> {error}
            </div>
          )}
        </div>

        <footer className="lr-mm-footer">
          <div className="lr-mm-footer__actions">
            <button type="button" className="lr-mm-btn ghost" onClick={onClose} disabled={saving}>
              {t('common.cancel')}
            </button>
            <button type="button" className="lr-mm-btn primary" onClick={onSubmit} disabled={!canSubmit}>
              {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
              {t('common.save')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )

  return createPortal(node, document.body)
}
