/**
 * 添加自定义服务商弹窗（对应 POST /providers）。
 *
 * 设计对标 通用供应商规范：用户只填 name + base_url + api_key，provider id 由前端自动生成
 * （`custom-<nanoid>`）。这样允许同名服务商并存、并且内置的 openai/anthropic 等短名不会变成
 * 用户不能用的"关键字"。内置 provider id 仍是固定英文短名（transport 映射需要）。
 * transport 默认 openai_chat，不暴露（真要用 Anthropic 的可走 API）。
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Check, Loader2, X } from 'lucide-react'

import { createProvider } from '../../api/providers'
import { useI18n } from '../../i18n'

interface AddProviderDialogProps {
  onClose: () => void
  onCreated: (providerId: string) => void
}

/** 生成 URL 安全的随机 id（不引入 nanoid 依赖，手写足够）。 */
function makeProviderId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let s = 'custom-'
  for (let i = 0; i < 10; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)]
  return s
}

export default function AddProviderDialog({
  onClose, onCreated,
}: AddProviderDialogProps) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [transport, setTransport] = useState<'openai_chat' | 'openai_responses' | 'anthropic_messages'>('openai_chat')
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const canSubmit = !!name.trim() && !!baseUrl.trim() && !saving

  const onSubmit = async () => {
    setSaving(true)
    setError(null)
    try {
      const newId = makeProviderId()
      await createProvider({
        id: newId,
        name: name.trim(),
        base_url: baseUrl.trim(),
        api_key: apiKey.trim() || undefined,
        transport,
        description: description.trim() || undefined,
      })
      onCreated(newId)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('addProvider.createFailed'))
    } finally {
      setSaving(false)
    }
  }

  // 防"input 内 selection 拖到 overlay 释放误关闭"：用 mousedown 起点判断真外部点击。
  const downOnOverlay = useRef(false)
  const onOverlayMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    downOnOverlay.current = e.target === e.currentTarget
  }
  const onOverlayMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (downOnOverlay.current && e.target === e.currentTarget) onClose()
    downOnOverlay.current = false
  }

  const node = (
    <div className="lr-mm-overlay" onMouseDown={onOverlayMouseDown} onMouseUp={onOverlayMouseUp}>
      <div className="lr-mm-panel" style={{ width: 'min(560px, 94vw)' }}>
        <header className="lr-mm-header">
          <div className="lr-mm-header__text">
            <div className="lr-mm-header__title">{t('addProvider.title')}</div>
            <div className="lr-mm-header__sub">{t('addProvider.subtitle')}</div>
          </div>
          <button type="button" className="lr-mm-close" onClick={onClose} title={t('addProvider.closeTitle')}>
            <X size={16} />
          </button>
        </header>

        <div className="lr-addform">
          <Field label={t('addProvider.nameLabel')} required hint={t('addProvider.nameHint')}>
            <input
              type="text"
              value={name}
              placeholder={t('addProvider.namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </Field>

          <Field label={t('addProvider.protocolLabel')} required hint={t('addProvider.protocolHint')}>
            <select
              value={transport}
              onChange={(e) => setTransport(e.target.value as 'openai_chat' | 'openai_responses' | 'anthropic_messages')}
              className="lr-addform__select"
            >
              <option value="openai_chat">{t('addProvider.optOpenaiChat')}</option>
              <option value="openai_responses">{t('addProvider.optOpenaiResponses')}</option>
              <option value="anthropic_messages">{t('addProvider.optAnthropic')}</option>
            </select>
          </Field>

          <Field
            label={t('providers.field.baseUrl')}
            required
            hint={transport === 'anthropic_messages'
              ? t('addProvider.urlHintAnthropic')
              : transport === 'openai_responses'
                ? t('addProvider.urlHintResponses')
                : t('addProvider.urlHintChat')}
          >
            <input
              type="text"
              value={baseUrl}
              placeholder={transport === 'anthropic_messages'
                ? 'https://api.example.com/anthropic'
                : 'https://api.example.com/v1'}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </Field>

          <Field label="API Key" hint={t('addProvider.keyHint')}>
            <input
              type="password"
              value={apiKey}
              placeholder="sk-..."
              onChange={(e) => setApiKey(e.target.value)}
            />
          </Field>

          <Field label={t('addProvider.descLabel')} hint={t('addProvider.descHint')}>
            <input
              type="text"
              value={description}
              placeholder={t('addProvider.descPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>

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
            <button
              type="button"
              className="lr-mm-btn primary"
              onClick={onSubmit}
              disabled={!canSubmit}
            >
              {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
              {t('addProvider.create')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )

  return createPortal(node, document.body)
}

function Field({
  label, required, hint, children,
}: {
  label: string
  required?: boolean
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="lr-addform__field">
      <label className="lr-addform__label">
        {label} {required && <span className="lr-addform__req">*</span>}
      </label>
      {children}
      {hint && <div className="lr-addform__hint">{hint}</div>}
    </div>
  )
}
