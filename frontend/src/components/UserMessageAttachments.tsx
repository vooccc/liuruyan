import { useState } from 'react'
import { FileAudio, FileText, Play } from 'lucide-react'
import { useI18n } from '../i18n'
import ImageLightbox from './ImageLightbox'
import VideoLightbox from './VideoLightbox'
import { getUploadedFileUrl, type UserMessageAttachment } from './userAttachmentFooter'

interface UserMessageAttachmentsProps {
  attachments: UserMessageAttachment[]
}

/**
 * 用户消息气泡里的"已发送附件"展示带（粘在文本上方，跟微信/Cascade 习惯一致）：
 *  - 图片：72×72 圆角缩略图，点击开 ImageLightbox 看大图
 *  - 视频：72×72 首帧缩略图 + 播放徽章，点击开 VideoLightbox 播放
 *  - 其他文件：一行带文件名 + 图标的 chip
 *
 * thumb URL 走 backend GET /chat/upload/file?path= 端点，后端校验路径必须在 uploads_dir 内。
 */
export default function UserMessageAttachments({ attachments }: UserMessageAttachmentsProps) {
  const { t } = useI18n()
  const [previewing, setPreviewing] = useState<UserMessageAttachment | null>(null)
  if (!attachments || attachments.length === 0) return null

  return (
    <div className="user-msg-attachments">
      {attachments.map((att, i) => {
        if (att.isImage) {
          const url = getUploadedFileUrl(att.path)
          return (
            <button
              type="button"
              key={`${att.path}-${i}`}
              className="user-msg-attachment-thumb"
              onClick={() => setPreviewing(att)}
              aria-label={t('chatx.attach.viewAria', { name: att.name })}
            >
              <img src={url} alt={att.name} loading="lazy" />
            </button>
          )
        }
        if (att.isVideo) {
          const url = getUploadedFileUrl(att.path)
          return (
            <button
              type="button"
              key={`${att.path}-${i}`}
              className="user-msg-attachment-thumb user-msg-attachment-thumb--video"
              onClick={() => setPreviewing(att)}
              aria-label={t('chatx.attach.playAria', { name: att.name })}
              title={t('chatx.attach.clickPlayTitle', { name: att.name })}
            >
              <video src={url} muted playsInline preload="metadata" />
              <span className="user-msg-attachment-video-badge" aria-hidden="true">
                <Play size={16} fill="currentColor" />
              </span>
            </button>
          )
        }
        return (
          <div
            key={`${att.path}-${i}`}
            className="user-msg-attachment-file"
            title={att.path}
          >
            {att.isAudio ? <FileAudio size={14} /> : <FileText size={14} />}
            <span className="user-msg-attachment-file-name">{att.name}</span>
          </div>
        )
      })}
      {previewing && (
        previewing.isVideo ? (
          <VideoLightbox
            src={getUploadedFileUrl(previewing.path)}
            caption={previewing.name}
            onClose={() => setPreviewing(null)}
          />
        ) : (
          <ImageLightbox
            src={getUploadedFileUrl(previewing.path)}
            alt={previewing.name}
            caption={previewing.name}
            onClose={() => setPreviewing(null)}
          />
        )
      )}
    </div>
  )
}
