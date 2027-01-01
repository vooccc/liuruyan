/**
 * 添加自定义 ACP CLI 引擎弹窗（例如 OpenCode、Kiro、Cursor Agent 等任意支持 ACP 的本地 CLI）。
 */
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, X } from 'lucide-react'
import { addCustomAcpEngine, type AcpEngineRow } from '../../api/acp'
import { useI18n } from '../../i18n'

interface AcpCustomEngineModalProps {
  open: boolean
  onClose: () => void
  onAdded: (engine: AcpEngineRow) => void
}

export default function AcpCustomEngineModal({ open, onClose, onAdded }: AcpCustomEngineModalProps) {
  const { t } = useI18n()
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('acp')
  const [loginCommand, setLoginCommand] = useState('')
  const [tagline, setTagline] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!id.trim() || !command.trim()) {
      setError(t('settingsConnect.acpCustom.errRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const args = argsText.trim() ? argsText.trim().split(/\s+/) : []
      const row = await addCustomAcpEngine({
        id: id.trim().toLowerCase(),
        name: name.trim() || id.trim(),
        command: command.trim(),
        args,
        login_command: loginCommand.trim() || command.trim(),
        tagline: tagline.trim() || t('settingsConnect.acpCustom.defaultTagline', { command: command.trim() }),
      })
      onAdded(row)
      setId('')
      setName('')
      setCommand('')
      setArgsText('acp')
      setLoginCommand('')
      setTagline('')
      onClose()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div className="acp-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <form className="acp-modal" style={{ maxWidth: 460 }} onSubmit={handleSubmit}>
        <div className="acp-modal-head">
          <h3 className="acp-modal-title">{t('settingsConnect.acpCustom.title')}</h3>
          <button type="button" className="acp-btn acp-btn-icon acp-btn-soft" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="acp-modal-body">
          {error && <div className="acp-error-banner">{error}</div>}
          <div className="acp-field-row">
            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-ce-id">{t('settingsConnect.acpCustom.idLabel')}</label>
              <input
                id="acp-ce-id"
                className="acp-input"
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder={t('settingsConnect.acpCustom.idPlaceholder')}
                required
              />
            </div>
            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-ce-name">{t('settingsConnect.acpCustom.nameLabel')}</label>
              <input
                id="acp-ce-name"
                className="acp-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('settingsConnect.acpCustom.namePlaceholder')}
              />
            </div>
          </div>

          <div className="acp-field-row">
            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-ce-cmd">{t('settingsConnect.acpCustom.cmdLabel')}</label>
              <input
                id="acp-ce-cmd"
                className="acp-input"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={t('settingsConnect.acpCustom.idPlaceholder')}
                required
              />
            </div>
            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-ce-args">{t('settingsConnect.acpCustom.argsLabel')}</label>
              <input
                id="acp-ce-args"
                className="acp-input"
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder={t('settingsConnect.acpCustom.argsPlaceholder')}
              />
            </div>
          </div>

          <div className="acp-field">
            <label className="acp-label" htmlFor="acp-ce-login">{t('settingsConnect.acpCustom.loginLabel')}</label>
            <input
              id="acp-ce-login"
              className="acp-input"
              value={loginCommand}
              onChange={(e) => setLoginCommand(e.target.value)}
              placeholder={t('settingsConnect.acpCustom.loginPlaceholder')}
            />
          </div>

          <div className="acp-field">
            <label className="acp-label" htmlFor="acp-ce-tag">{t('settingsConnect.acpCustom.taglineLabel')}</label>
            <input
              id="acp-ce-tag"
              className="acp-input"
              value={tagline}
              onChange={(e) => setTagline(e.target.value)}
              placeholder={t('settingsConnect.acpCustom.taglinePlaceholder')}
            />
          </div>
        </div>

        <div className="acp-modal-foot">
          <button type="button" className="acp-btn" onClick={onClose} disabled={saving}>{t('settingsConnect.acpCustom.cancel')}</button>
          <button type="submit" className="acp-btn acp-btn-primary" disabled={saving}>
            {saving && <Loader2 size={13} className="spin" />}
            <span>{t('settingsConnect.acpCustom.submit')}</span>
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}
