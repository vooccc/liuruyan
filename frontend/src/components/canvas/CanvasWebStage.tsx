import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  Globe,
  MessageSquareQuote,
  Monitor,
  MoreHorizontal,
  RefreshCcw,
  ShieldAlert,
  Smartphone,
  Tablet,
  Terminal,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import { openExternal } from '../../lib/externalLinks'
import {
  buildStructuredCanvasQuote,
  type CanvasArtifact,
  type CanvasArtifactVersion,
  type CanvasComposerQuote,
  type CanvasViewport,
} from '../../stores/canvasStore'
import { copyTextToClipboard, type ResolvedCanvasSourceTarget } from './canvasSourcePath'

interface CanvasWebStageProps {
  artifact: CanvasArtifact
  version: CanvasArtifactVersion
  producerName?: string
  onNavigateUrl: (nextUrl: string) => void
  onNotifyCopy?: (target: ResolvedCanvasSourceTarget) => void
  onQuote: (quote: CanvasComposerQuote) => void
}

function normalizeEditableUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let candidate = trimmed
  if (!/^https?:\/\//i.test(candidate)) {
    const looksLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(candidate)
    candidate = `${looksLocal ? 'http' : 'https'}://${candidate}`
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

const VIEWPORT_WIDTH_MAP: Record<Exclude<CanvasViewport, 'card'>, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '390px',
}

export function CanvasWebStage({
  artifact,
  version,
  producerName,
  onNavigateUrl,
  onNotifyCopy,
  onQuote,
}: CanvasWebStageProps) {
  const { t } = useI18n()
  const currentUrl = version.url || ''
  const [urlDraft, setUrlDraft] = useState(currentUrl)
  const [historyStack, setHistoryStack] = useState<string[]>(() =>
    currentUrl ? [currentUrl] : [],
  )
  const [historyIdx, setHistoryIdx] = useState(0)
  const [viewport, setViewport] = useState<Exclude<CanvasViewport, 'card'>>(
    version.viewport === 'mobile' || version.viewport === 'tablet' ? version.viewport : 'desktop',
  )
  const [refreshTick, setRefreshTick] = useState(0)
  const [iframeLoaded, setIframeLoaded] = useState(false)
  const [showLoadHint, setShowLoadHint] = useState(false)
  const [copied, setCopied] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!moreOpen) return undefined
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])

  useEffect(() => {
    setUrlDraft(currentUrl)
    setHistoryStack((prev) => {
      if (!currentUrl) return prev
      if (prev[historyIdx] === currentUrl) return prev
      return [currentUrl]
    })
    setHistoryIdx(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.id, version.versionId])

  useEffect(() => {
    setUrlDraft(currentUrl)
  }, [currentUrl])

  useEffect(() => {
    setIframeLoaded(false)
    setShowLoadHint(false)
    if (!currentUrl) return undefined
    const timer = window.setTimeout(() => {
      setShowLoadHint(true)
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [currentUrl, refreshTick])

  const isLocalhost = (() => {
    if (typeof version.isLocalhost === 'boolean' && currentUrl === version.url) {
      return version.isLocalhost
    }
    try {
      const host = new URL(currentUrl).hostname
      return ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(host)
    } catch {
      return false
    }
  })()

  const handleSubmitUrl = (e: FormEvent) => {
    e.preventDefault()
    const normalized = normalizeEditableUrl(urlDraft)
    if (!normalized) return
    const nextStack = historyStack.slice(0, historyIdx + 1)
    if (nextStack[nextStack.length - 1] !== normalized) {
      nextStack.push(normalized)
      setHistoryStack(nextStack)
      setHistoryIdx(nextStack.length - 1)
    }
    onNavigateUrl(normalized)
    setRefreshTick((n) => n + 1)
  }

  const canGoBack = historyIdx > 0
  const canGoForward = historyIdx < historyStack.length - 1

  const handleBack = () => {
    if (!canGoBack) return
    const nextIdx = historyIdx - 1
    setHistoryIdx(nextIdx)
    onNavigateUrl(historyStack[nextIdx])
  }

  const handleForward = () => {
    if (!canGoForward) return
    const nextIdx = historyIdx + 1
    setHistoryIdx(nextIdx)
    onNavigateUrl(historyStack[nextIdx])
  }

  const handleCopyUrl = async () => {
    if (!currentUrl) return
    const ok = await copyTextToClipboard(currentUrl)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
      onNotifyCopy?.({ value: currentUrl, kind: 'url', isLocalFile: false })
    }
  }

  const handleQuote = () => {
    const logicalId = artifact.id.startsWith('cvs:') ? artifact.id.slice(4) : artifact.id
    onQuote(
      buildStructuredCanvasQuote({
        artifactId: artifact.id,
        logicalId,
        versionId: version.versionId,
        versionNumber: version.versionNumber,
        kind: 'web',
        title: artifact.title,
        producerId: version.agentId,
        producerName: producerName || version.agentName,
        sourceMessageId: version.sourceMessageId,
        url: currentUrl,
        viewport,
      }),
    )
  }

  const isFramed = viewport !== 'desktop'

  return (
    <div className="canvas-stage canvas-web-stage">
      {/* 浏览器地址调试栏 */}
      <div className="canvas-subbar canvas-web-subbar">
        <div className="canvas-web-nav-btns">
          <button
            type="button"
            className="canvas-tool-btn"
            onClick={handleBack}
            disabled={!canGoBack}
            title={t('canvas.web.back')}
          >
            <ArrowLeft size={13.5} />
          </button>
          <button
            type="button"
            className="canvas-tool-btn"
            onClick={handleForward}
            disabled={!canGoForward}
            title={t('canvas.web.forward')}
          >
            <ArrowRight size={13.5} />
          </button>
          <button
            type="button"
            className="canvas-tool-btn"
            onClick={() => setRefreshTick((n) => n + 1)}
            title={t('canvas.common.refresh')}
          >
            <RefreshCcw size={13.5} />
          </button>
        </div>

        <form className="canvas-web-address-form" onSubmit={handleSubmitUrl}>
          <span
            className={`canvas-web-kind-pill ${isLocalhost ? 'is-local' : 'is-remote'}`}
            title={isLocalhost ? 'localhost' : 'web'}
          >
            {isLocalhost ? <Terminal size={11} /> : <Globe size={11} />}
          </span>
          <input
            type="text"
            className="canvas-web-address-input"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="http://localhost:5173"
            aria-label={t('canvas.web.urlAria')}
            spellCheck={false}
          />
        </form>

        <div className="canvas-subbar-right">
          <div className="canvas-viewport-group canvas-web-viewports" role="group" aria-label={t('canvas.viewport.aria')}>
            <button
              type="button"
              className={`canvas-tool-btn${viewport === 'desktop' ? ' is-active' : ''}`}
              onClick={() => setViewport('desktop')}
              title={t('canvas.viewport.desktop')}
            >
              <Monitor size={13.5} />
            </button>
            <button
              type="button"
              className={`canvas-tool-btn${viewport === 'tablet' ? ' is-active' : ''}`}
              onClick={() => setViewport('tablet')}
              title={t('canvas.viewport.tablet')}
            >
              <Tablet size={13.5} />
            </button>
            <button
              type="button"
              className={`canvas-tool-btn${viewport === 'mobile' ? ' is-active' : ''}`}
              onClick={() => setViewport('mobile')}
              title={t('canvas.viewport.mobile')}
            >
              <Smartphone size={13.5} />
            </button>
          </div>
          <div className="canvas-more-wrap" ref={moreRef}>
            <button
              type="button"
              className={`canvas-tool-btn${moreOpen ? ' is-active' : ''}`}
              onClick={() => setMoreOpen((v) => !v)}
              title={t('canvas.common.moreActions')}
              aria-label={t('canvas.common.moreActions')}
            >
              <MoreHorizontal size={14} />
            </button>
            {moreOpen && (
              <div className="canvas-popover canvas-more-popover" role="menu">
                <div className="canvas-more-narrow-group canvas-more-narrow-web">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={viewport === 'desktop'}
                    className={`canvas-more-item${viewport === 'desktop' ? ' is-active' : ''}`}
                    onClick={() => {
                      setViewport('desktop')
                      setMoreOpen(false)
                    }}
                  >
                    <Monitor size={13} />
                    <span>{t('canvas.viewport.desktop')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={viewport === 'tablet'}
                    className={`canvas-more-item${viewport === 'tablet' ? ' is-active' : ''}`}
                    onClick={() => {
                      setViewport('tablet')
                      setMoreOpen(false)
                    }}
                  >
                    <Tablet size={13} />
                    <span>{t('canvas.viewport.tablet')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={viewport === 'mobile'}
                    className={`canvas-more-item${viewport === 'mobile' ? ' is-active' : ''}`}
                    onClick={() => {
                      setViewport('mobile')
                      setMoreOpen(false)
                    }}
                  >
                    <Smartphone size={13} />
                    <span>{t('canvas.viewport.mobile')}</span>
                  </button>
                  <div className="canvas-more-divider" />
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className="canvas-more-item"
                  onClick={() => {
                    void handleCopyUrl()
                    setMoreOpen(false)
                  }}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copied ? t('canvas.common.copied') : t('canvas.web.copyUrl')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="canvas-more-item"
                  onClick={() => {
                    if (currentUrl) void openExternal(currentUrl)
                    setMoreOpen(false)
                  }}
                >
                  <ExternalLink size={13} />
                  <span>{t('canvas.common.openExternal')}</span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="canvas-quote-btn"
            onClick={handleQuote}
            title={t('canvas.web.quoteTitle')}
          >
            <MessageSquareQuote size={13} />
            <span>{t('canvas.common.quoteToChat')}</span>
          </button>
        </div>
      </div>

      {/* 网页渲染区 */}
      <div className={`canvas-iframe-stage${isFramed ? ' is-framed' : ''}`}>
        {currentUrl ? (
          <div
            className={`canvas-device-shell${isFramed ? ' is-framed' : ''}`}
            style={{ width: VIEWPORT_WIDTH_MAP[viewport] }}
          >
            <iframe
              key={`${refreshTick}-${currentUrl}`}
              src={currentUrl}
              title={artifact.title}
              className="canvas-sandbox-iframe"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              onLoad={() => setIframeLoaded(true)}
            />
            {showLoadHint && !iframeLoaded && (
              <div className="canvas-web-load-hint">
                <ShieldAlert size={15} />
                <div className="canvas-web-load-hint-body">
                  <div className="canvas-web-load-hint-title">
                    {t('chatx.browserPreview.loadFailedTitle')}
                  </div>
                  <div className="canvas-web-load-hint-desc">
                    {isLocalhost
                      ? t('chatx.browserPreview.loadFailedLocal')
                      : t('chatx.browserPreview.loadFailedRemote')}
                  </div>
                </div>
                <button
                  type="button"
                  className="canvas-quote-btn"
                  onClick={() => { void openExternal(currentUrl) }}
                >
                  <ExternalLink size={12.5} />
                  <span>{t('canvas.common.openExternal')}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="canvas-empty-stage">
            <Globe size={26} />
            <p>{t('canvas.web.empty')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
