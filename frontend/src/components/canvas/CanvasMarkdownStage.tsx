import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Download, ExternalLink, FileText, FolderOpen, Loader2, MessageSquareQuote } from 'lucide-react'
import { fetchSessionCanvasText, resolveSessionCanvasFile } from '../../api/canvas'
import { useI18n } from '../../i18n'
import { openLocalFile, revealLocalFile } from '../../lib/externalLinks'
import {
  buildStructuredCanvasQuote,
  type CanvasArtifact,
  type CanvasArtifactVersion,
  type CanvasComposerQuote,
} from '../../stores/canvasStore'
import { renderChatMarkdown } from '../chatMarkdown'
import {
  copyTextToClipboard,
  getDisplaySourcePathHint,
  hasCopyableCanvasSource,
  resolveCanvasSourceTarget,
  type ResolvedCanvasSourceTarget,
} from './canvasSourcePath'

interface CanvasMarkdownStageProps {
  artifact: CanvasArtifact
  version: CanvasArtifactVersion
  sessionId?: string | null
  producerName?: string
  onNotifyCopy?: (target: ResolvedCanvasSourceTarget) => void
  onQuote: (quote: CanvasComposerQuote) => void
}

export function CanvasMarkdownStage({
  artifact,
  version,
  sessionId,
  producerName,
  onNotifyCopy,
  onQuote,
}: CanvasMarkdownStageProps) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const [pathCopied, setPathCopied] = useState(false)
  const [resolvedSource, setResolvedSource] = useState<ResolvedCanvasSourceTarget | null>(null)
  const [loadedContent, setLoadedContent] = useState<string>('')
  const [loading, setLoading] = useState<boolean>(false)
  const pathCopiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setPathCopied(false)
    if (!hasCopyableCanvasSource(artifact, version)) {
      setResolvedSource(null)
      return undefined
    }
    let cancelled = false
    void resolveCanvasSourceTarget({ artifact, version, sessionId }).then((target) => {
      if (!cancelled) setResolvedSource(target)
    })
    return () => {
      cancelled = true
    }
  }, [
    artifact,
    artifact.id,
    artifact.versions.length,
    sessionId,
    version,
    version.filePath,
    version.sourceBinding,
    version.sourceRelPath,
    version.sourceRoot,
    version.versionId,
  ])

  useEffect(() => {
    return () => {
      if (pathCopiedTimerRef.current !== null) {
        window.clearTimeout(pathCopiedTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (version.content || !version.filePath || !sessionId) {
      setLoadedContent('')
      setLoading(false)
      return undefined
    }
    let cancelled = false
    setLoading(true)
    void fetchSessionCanvasText(sessionId, version.filePath)
      .then((txt) => {
        if (!cancelled) setLoadedContent(txt ?? '')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, version.content, version.filePath, version.versionId])

  const content = version.content || loadedContent

  const renderedHtml = useMemo(
    () => (content.trim() ? renderChatMarkdown(content, sessionId) : ''),
    [content, sessionId],
  )

  const handleCopy = async () => {
    if (!content) return
    const ok = await copyTextToClipboard(content)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }
  }

  const canCopyPath = hasCopyableCanvasSource(artifact, version)
  const displaySourcePath = resolvedSource?.value || getDisplaySourcePathHint(artifact, version)
  const canRevealInFolder = Boolean(resolvedSource?.isLocalFile || version.filePath)

  const handleCopyFilePath = async () => {
    if (!canCopyPath) return
    const target =
      resolvedSource ??
      (await resolveCanvasSourceTarget({
        artifact,
        version,
        sessionId,
      }))
    if (!target?.value) return
    const ok = await copyTextToClipboard(target.value)
    if (!ok) return
    setPathCopied(true)
    if (pathCopiedTimerRef.current !== null) {
      window.clearTimeout(pathCopiedTimerRef.current)
    }
    pathCopiedTimerRef.current = window.setTimeout(() => {
      pathCopiedTimerRef.current = null
      setPathCopied(false)
    }, 1500)
    onNotifyCopy?.(target)
  }

  const handleRevealInFolder = async () => {
    if (!canRevealInFolder) return
    const target =
      resolvedSource?.isLocalFile
        ? resolvedSource
        : await resolveCanvasSourceTarget({
            artifact,
            version,
            sessionId,
          })
    if (target?.isLocalFile && target.value) {
      await revealLocalFile(target.value)
    }
  }

  const handleDownload = () => {
    if (!content) return
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${artifact.title.replace(/[^\w\u4e00-\u9fff.-]+/g, '_') || 'document'}.md`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const handleOpenLocalFile = async () => {
    const fp = version.filePath
    if (!fp) return
    const isVirtual = /^\/mnt\/user-data\/(?:outputs|workspace)\//i.test(fp)
    if (!isVirtual) {
      const opened = await openLocalFile(fp)
      if (opened) return
    }
    if (sessionId) {
      const resolved = await resolveSessionCanvasFile(sessionId, fp)
      if (resolved?.local_path) {
        await openLocalFile(resolved.local_path)
      }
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
        kind: 'markdown',
        title: artifact.title,
        producerId: version.agentId,
        producerName: producerName || version.agentName,
        sourceMessageId: version.sourceMessageId,
        filePath: version.filePath,
        sourceRoot: version.sourceRoot,
        sourceRelPath: version.sourceRelPath,
        sourceBinding: version.sourceBinding,
      }),
    )
  }

  return (
    <div className="canvas-stage canvas-md-stage">
      <div className="canvas-subbar">
        {canCopyPath ? (
          <button
            type="button"
            className={`canvas-md-meta canvas-md-meta-btn${pathCopied ? ' is-copied' : ''}`}
            onClick={() => { void handleCopyFilePath() }}
            title={
              pathCopied
                ? t('canvas.common.copiedPath')
                : t('canvas.common.copyPathTitle', { path: displaySourcePath || artifact.title })
            }
            aria-label={t('canvas.common.copyPath')}
          >
            <FileText size={13.5} />
            <span>{pathCopied ? t('canvas.common.copiedPath') : (displaySourcePath || artifact.title)}</span>
            {pathCopied ? (
              <Check size={12} className="canvas-md-meta-copy-ic is-copied" />
            ) : (
              <Copy size={12} className="canvas-md-meta-copy-ic" />
            )}
          </button>
        ) : (
          <div className="canvas-md-meta">
            <FileText size={13.5} />
            <span>{artifact.title}</span>
          </div>
        )}
        <div className="canvas-subbar-right">
          {canRevealInFolder && (
            <button
              type="button"
              className="canvas-tool-btn"
              onClick={() => { void handleRevealInFolder() }}
              title={t('canvas.common.revealInFolder')}
              aria-label={t('canvas.common.revealInFolder')}
            >
              <FolderOpen size={13.5} />
            </button>
          )}
          {version.filePath && (
            <button
              type="button"
              className="canvas-tool-btn"
              onClick={() => { void handleOpenLocalFile() }}
              title={t('canvas.gallery.openLocalFile')}
            >
              <ExternalLink size={13.5} />
            </button>
          )}
          <button
            type="button"
            className="canvas-tool-btn"
            onClick={handleCopy}
            disabled={!content}
            title={copied ? t('canvas.common.copied') : t('canvas.common.copy')}
          >
            {copied ? <Check size={13.5} /> : <Copy size={13.5} />}
          </button>
          <button
            type="button"
            className="canvas-tool-btn"
            onClick={handleDownload}
            disabled={!content}
            title={t('canvas.common.download')}
          >
            <Download size={13.5} />
          </button>
          <button
            type="button"
            className="canvas-quote-btn"
            onClick={handleQuote}
          >
            <MessageSquareQuote size={13} />
            <span>{t('canvas.common.quoteToChat')}</span>
          </button>
        </div>
      </div>

      <div className="canvas-md-scroll">
        {loading ? (
          <div className="canvas-empty-stage">
            <Loader2 size={22} className="canvas-spin" />
            <p>{t('canvas.html.preparing')}</p>
          </div>
        ) : renderedHtml ? (
          <article
            className="message-content canvas-md-article"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <div className="canvas-empty-stage">
            <FileText size={26} />
            <p>{t('canvas.markdown.empty')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
