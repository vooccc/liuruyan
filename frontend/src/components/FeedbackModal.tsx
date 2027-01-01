import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, BookOpen, Bug, Check, Copy, Github, Lightbulb, Users, X } from 'lucide-react'
import { version as buildVersion } from '../../package.json'
import { useUpdaterContext } from '../context/UpdaterContext'
import { useI18n } from '../i18n'
import { openExternal } from '../lib/externalLinks'
import qqCode from '../assets/community/qq.png'
import wechatCode from '../assets/community/wechat.png'
import './FeedbackModal.css'

const repository = 'https://github.com/vooccc/liuruyan'
const group = { number: '607362188', invite: 'https://qm.qq.com/q/K4vJX8Eaci' }

export default function FeedbackModal({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [wechat, setWechat] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const { currentInstalledVersion, runtimeInfo } = useUpdaterContext()
  const version = runtimeInfo.platform === 'web' ? buildVersion : currentInstalledVersion || buildVersion
  const issue = `${repository}/issues/new?template=`

  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(group.number)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="feedback-modal"
      aria-labelledby="feedback-title"
      onCancel={onClose}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="feedback-body">
        <header>
          <h2 id="feedback-title">{t('feedback.title')}</h2>
          <button type="button" aria-label={t('feedback.closeAria')} onClick={onClose}><X size={18} /></button>
        </header>
        <p className="feedback-note">{t('feedback.note')}</p>
        <div className="feedback-channels" role="group" aria-label={t('feedback.channelsAria')}>
          <button type="button" aria-pressed={!wechat} onClick={() => setWechat(false)}>
            <Users size={15} /> {t('feedback.qqTab')}
          </button>
          <button type="button" aria-pressed={wechat} onClick={() => setWechat(true)}>
            <BookOpen size={15} /> {t('feedback.wechatTab')}
          </button>
        </div>
        <section className="feedback-contact" aria-live="polite">
          <img
            key={wechat ? 'wechat' : 'qq'}
            src={wechat ? wechatCode : qqCode}
            width="176"
            height="176"
            alt={wechat ? t('feedback.wechatQrAlt') : t('feedback.qqQrAlt')}
          />
          {wechat ? (
            <div>
              <h3>{t('feedback.wechatName')}</h3>
              <p>{t('feedback.wechatDesc1')}</p>
              <p>{t('feedback.wechatDesc2')}</p>
            </div>
          ) : (
            <div>
              <h3>{t('feedback.qqGroupName')}</h3>
              <p>{t('feedback.qqGroupDesc')}</p>
              <div className="feedback-number">
                <span>{group.number}</span>
                <button type="button" onClick={copyNumber} aria-label={t('feedback.copyGroupNumberAria')}>
                  {copyState === 'copied' ? <Check size={13} /> : <Copy size={13} />}
                  {copyState === 'copied' ? t('feedback.copied') : t('feedback.copy')}
                </button>
              </div>
              {copyState === 'failed' && <p role="status">{t('feedback.copyFailed')}</p>}
              <button type="button" className="feedback-join" onClick={() => void openExternal(group.invite)}>
                {t('feedback.joinQq')} <ArrowUpRight size={15} />
              </button>
            </div>
          )}
        </section>
        <div className="feedback-actions">
          <button type="button" onClick={() => void openExternal(`${issue}bug.yml&version=${encodeURIComponent(version)}`)}>
            <Bug size={16} /> {t('feedback.reportBug')} <ArrowUpRight size={14} />
          </button>
          <button type="button" onClick={() => void openExternal(`${issue}feature.yml`)}>
            <Lightbulb size={16} /> {t('feedback.featureRequest')} <ArrowUpRight size={14} />
          </button>
        </div>
        <p className="feedback-privacy">{t('feedback.privacy')}</p>
        <footer>
          <button type="button" onClick={() => void openExternal(repository)}><Github size={14} /> GitHub</button>
          <button type="button" onClick={() => void openExternal(`${repository}#community`)}>{t('feedback.latestContact')}</button>
          <span>v{version}</span>
        </footer>
      </div>
    </dialog>,
    document.body,
  )
}
