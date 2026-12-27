import DOMPurify, { type Config } from 'dompurify'

/**
 * 严格允许的安全 URL 协议白名单：
 * - http / https / mailto / tel
 * - 站内相对路径 (/ 或 #)
 * - 仅限安全光栅图片的 data:image/(png|jpeg|jpg|gif|webp);base64（禁止 data:image/svg+xml 与 data:text/html）
 * - 聊天产物占位前缀 sandbox:/mnt/user-data/outputs/（随后由 renderChatMarkdown 改写为受控后端 URL）
 */
const SAFE_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|sandbox:\/mnt\/user-data\/outputs\/|data:image\/(?:png|jpe?g|gif|webp);base64,|\/(?!\/)|#)/i

const ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'i', 'img', 'input', 'ins', 'kbd', 'li', 'mark', 'ol',
  'p', 'pre', 's', 'section', 'small', 'span', 'strong', 'sub', 'summary',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]

const ALLOWED_ATTR = [
  'align', 'alt', 'checked', 'class', 'colspan', 'data-link-host',
  'data-link-monogram', 'disabled', 'height', 'href', 'loading', 'open',
  'rel', 'rowspan', 'src', 'target', 'title', 'type', 'width',
]

const SANITIZE_CONFIG: Config = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: true,
  ALLOWED_URI_REGEXP: SAFE_URI_REGEXP,
  FORBID_TAGS: [
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea',
    'select', 'button', 'svg', 'math', 'link', 'meta', 'base', 'frame',
    'frameset', 'applet', 'template',
  ],
  FORBID_ATTR: ['style', 'srcdoc', 'formaction', 'xlink:href'],
  RETURN_TRUSTED_TYPE: false,
}

let hooksInstalled = false

function ensurePurifyHooks(): void {
  if (hooksInstalled || typeof window === 'undefined') return
  hooksInstalled = true

  // 仅允许 GFM 任务列表的只读复选框 (<input type="checkbox" disabled>)，移除任何其他 <input>
  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'input' && node instanceof Element) {
      const inputType = (node.getAttribute('type') || '').toLowerCase()
      if (inputType !== 'checkbox') {
        node.parentNode?.removeChild(node)
        return
      }
      node.setAttribute('disabled', '')
    }
  })

  // 二次兜底校验链接与图片 URL，防止非预期协议穿透
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return
    for (const attr of ['href', 'src']) {
      const val = node.getAttribute(attr)
      if (val !== null && val.trim() !== '' && !SAFE_URI_REGEXP.test(val.trim())) {
        node.removeAttribute(attr)
      }
    }
    if (node.tagName === 'A' && node.getAttribute('target') === '_blank') {
      const relParts = new Set((node.getAttribute('rel') || '').split(/\s+/).filter(Boolean))
      relParts.add('noopener')
      relParts.add('noreferrer')
      node.setAttribute('rel', Array.from(relParts).join(' '))
    }
  })
}

export function escapePlainTextHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 统一 XSS 净化边界：所有进入 dangerouslySetInnerHTML 的 Markdown / 富文本 HTML 必须经过此处。
 */
export function sanitizeMarkdownHtml(html: string): string {
  if (!html) return ''
  if (typeof window === 'undefined') {
    return escapePlainTextHtml(html)
  }
  ensurePurifyHooks()
  return String(DOMPurify.sanitize(html, SANITIZE_CONFIG))
}
