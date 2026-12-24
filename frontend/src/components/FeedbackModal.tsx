import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, BookOpen, Bug, Check, Copy, Github, Lightbulb, Users, X } from 'lucide-react'
import { version as buildVersion } from '../../package.json'
import { useUpdaterContext } from '../context/UpdaterContext'
import { openExternal } from '../lib/externalLinks'
import qqCode from '../assets/community/qq.png'
import wechatCode from '../assets/community/wechat.png'
import './FeedbackModal.css'

const repository = 'https://github.com/vooccc/liuruyan'
const group = { number: '607362188', invite: 'https://qm.qq.com/q/K4vJX8Eaci' }

export default function FeedbackModal({ onClose }: { onClose: () => void }) {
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
          <h2 id="feedback-title">交流与反馈</h2>
          <button type="button" aria-label="关闭交流与反馈" onClick={onClose}><X size={18} /></button>
        </header>
        <p className="feedback-note">你和柳如烟一起做过什么？好用的地方，卡住的那一步，我都想听听。</p>
        <div className="feedback-channels" role="group" aria-label="交流渠道">
          <button type="button" aria-pressed={!wechat} onClick={() => setWechat(false)}>
            <Users size={15} /> QQ 交流群
          </button>
          <button type="button" aria-pressed={wechat} onClick={() => setWechat(true)}>
            <BookOpen size={15} /> 开发者公众号
          </button>
        </div>
        <section className="feedback-contact" aria-live="polite">
          <img key={wechat ? 'wechat' : 'qq'} src={wechat ? wechatCode : qqCode} width="176" height="176"
            alt={wechat ? '赛博合伙人微信公众号二维码' : '柳如烟 QQ 群二维码'} />
          {wechat ? (
            <div>
              <h3>赛博合伙人</h3>
              <p>想看看开发者平时在写什么？</p>
              <p>用微信扫一扫，或在公众号里搜索「赛博合伙人」。</p>
            </div>
          ) : (
            <div>
              <h3>柳如烟 · 用户交流001</h3>
              <p>用 QQ 扫码，聊聊你的用法和想法。</p>
              <div className="feedback-number">
                <span>{group.number}</span>
                <button type="button" onClick={copyNumber} aria-label="复制群号">
                  {copyState === 'copied' ? <Check size={13} /> : <Copy size={13} />}
                  {copyState === 'copied' ? '已复制' : '复制'}
                </button>
              </div>
              {copyState === 'failed' && <p role="status">请选中群号手动复制</p>}
              <button type="button" className="feedback-join" onClick={() => void openExternal(group.invite)}>
                加入 QQ 群 <ArrowUpRight size={15} />
              </button>
            </div>
          )}
        </section>
        <div className="feedback-actions">
          <button type="button" onClick={() => void openExternal(`${issue}bug.yml&version=${encodeURIComponent(version)}`)}>
            <Bug size={16} /> 反馈问题 <ArrowUpRight size={14} />
          </button>
          <button type="button" onClick={() => void openExternal(`${issue}feature.yml`)}>
            <Lightbulb size={16} /> 功能建议 <ArrowUpRight size={14} />
          </button>
        </div>
        <p className="feedback-privacy">在 GitHub 上公开提交，请勿填写密钥或私人对话。</p>
        <footer>
          <button type="button" onClick={() => void openExternal(repository)}><Github size={14} /> GitHub</button>
          <button type="button" onClick={() => void openExternal(`${repository}#community`)}>最新联系方式</button>
          <span>v{version}</span>
        </footer>
      </div>
    </dialog>,
    document.body,
  )
}
