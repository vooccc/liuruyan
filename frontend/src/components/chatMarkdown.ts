import { marked, type TokensList } from 'marked'
import { API_BASE, appendAuthToken } from '../api/base'
import { sanitizeMarkdownHtml } from '../lib/sanitizeHtml'
// 语法高亮（2026-07-26）：只引 core + 按需注册语言，全量 highlight.js 是
// 190 种语言 300KB+ gzip，按需这套合计 ~40KB。不用 marked-highlight 接线包：
// 它对 marked 主版本有 peer 范围风险，而 renderer 覆盖自己写只要十行。
import hljs from 'highlight.js/lib/core'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import powershell from 'highlight.js/lib/languages/powershell'
import json from 'highlight.js/lib/languages/json'
import yaml from 'highlight.js/lib/languages/yaml'
import ini from 'highlight.js/lib/languages/ini'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import sql from 'highlight.js/lib/languages/sql'
import rust from 'highlight.js/lib/languages/rust'
import go from 'highlight.js/lib/languages/go'
import markdown from 'highlight.js/lib/languages/markdown'
import diff from 'highlight.js/lib/languages/diff'
import c from 'highlight.js/lib/languages/c'

hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('python', python)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('powershell', powershell)
hljs.registerLanguage('json', json)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('ini', ini)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('css', css)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('go', go)
hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('diff', diff)
hljs.registerLanguage('c', c)

const LANG_ALIASES: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', py3: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  ps: 'powershell', ps1: 'powershell', pwsh: 'powershell',
  yml: 'yaml', toml: 'ini', json5: 'json', jsonc: 'json',
  html: 'xml', svg: 'xml', vue: 'xml',
  rs: 'rust', golang: 'go', md: 'markdown', patch: 'diff', h: 'c',
}

/**
 * 高亮缓存：本项目流式期间每个 chunk 会把整条消息重新 parse 一遍，
 * 不带缓存的话高亮成本 = 代码块数 × chunk 数（长回答会有可感卡顿）。
 * 以 lang+code 全文为 key：已流完的块内容不再变化 → 永远命中；
 * 只有正在增长的最后一个块每 chunk 真算一次。
 * 上限 400 条防泄漏（增长中的块每个 chunk 都会产生一个新 key）。
 */
// 复制按钮图标（lucide copy / check），切换由 CSS 的 .copied 类完成
const COPY_BTN_HTML =
  '<button type="button" class="code-copy-btn" aria-label="复制代码" title="复制">' +
  '<svg class="ic-copy" viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>' +
  '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>' +
  '<svg class="ic-check" viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
  'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<polyline points="20 6 9 17 4 12"></polyline></svg></button>'

// 随机占位符：DOMPurify 严格禁止 <button>/<svg> 以防 XSS，净化后再将本模块生成的受信任占位符还原为复制按钮
const COPY_BTN_TOKEN = `__LRY_COPY_BTN_${
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '')
    : Math.random().toString(36).slice(2) + Date.now().toString(36)
}__`

function sanitizeAndRestoreCopyBtn(rawHtml: string): string {
  const safe = sanitizeMarkdownHtml(rawHtml)
  if (!safe.includes(COPY_BTN_TOKEN)) return safe
  return safe.split(COPY_BTN_TOKEN).join(COPY_BTN_HTML)
}

const HL_CACHE = new Map<string, string>()

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function highlightBlock(code: string, langRaw: string): { html: string; lang: string } {
  const lang = LANG_ALIASES[langRaw] || langRaw
  const key = lang + '\u0001' + code
  const hit = HL_CACHE.get(key)
  if (hit !== undefined) {
    // 真 LRU：命中后移到末尾，避免周期性整表清空造成 CPU 尖峰
    HL_CACHE.delete(key)
    HL_CACHE.set(key, hit)
    return { html: hit, lang }
  }

  let html: string
  if (lang && hljs.getLanguage(lang)) {
    try {
      html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
    } catch {
      html = escapeHtml(code)
    }
  } else {
    // 未标注语言：不做 auto-detect（16 种语言全试一遍太贵，且流式中途
    // 猜测语言会变来变去、颜色闪烁），按纯文本转义输出。
    html = escapeHtml(code)
  }
  if (HL_CACHE.size >= 400) {
    const oldest = HL_CACHE.keys().next().value
    if (oldest !== undefined) HL_CACHE.delete(oldest)
  }
  HL_CACHE.set(key, html)
  return { html, lang }
}

const FILE_EXT_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'c',
  cc: 'c',
  cxx: 'c',
  hpp: 'c',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  mdx: 'markdown',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
}

/** 根据文件路径推断 highlight.js 语言名（与已注册语言表对齐）。 */
export function inferCodeLangFromPath(path?: string | null): string | undefined {
  if (!path) return undefined
  const m = path.match(/\.([A-Za-z0-9]+)$/)
  if (!m) return undefined
  return FILE_EXT_TO_LANG[m[1].toLowerCase()]
}

/** 返回已转义并带 hljs span 的 HTML 字符串（复用全局 LRU 缓存，支持未知语言安全降级）。 */
export function highlightCodeHtml(code: string, langRaw?: string): string {
  if (!code) return ''
  return highlightBlock(code, (langRaw || '').toLowerCase().trim()).html
}

const MAX_HIGHLIGHT_LINES = 600
const MAX_HIGHLIGHT_CHARS = 48_000

/**
 * 将 highlightBlock 输出的跨行 HTML 安全切分为逐行合法 HTML：
 * 多行注释 / 模板字符串跨越 `\n` 时自动在行尾闭合 `</span>` 并在下一行重新打开，
 * 确保放入 `<table><tr><td>` 表格行后 DOM 绝对不破损。
 */
export function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split('\n')
  const openTags: string[] = []
  const tagRe = /<\/?span\b[^>]*>/g

  return rawLines.map((line) => {
    const prefix = openTags.join('')
    tagRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = tagRe.exec(line)) !== null) {
      const tag = match[0]
      if (tag.startsWith('</')) {
        openTags.pop()
      } else {
        openTags.push(tag)
      }
    }
    const suffix = '</span>'.repeat(openTags.length)
    return prefix + line + suffix
  })
}

/** 对代码行数组执行语法高亮并返回等长的逐行 HTML 数组；超大文件自动回退为轻量转义以保流畅。 */
export function highlightCodeLines(lines: string[], langRaw?: string): string[] {
  if (lines.length === 0) return []
  const normalizedLang = (langRaw || '').toLowerCase().trim()
  const resolvedLang = LANG_ALIASES[normalizedLang] || normalizedLang
  if (!resolvedLang || !hljs.getLanguage(resolvedLang) || lines.length > MAX_HIGHLIGHT_LINES) {
    return lines.map((line) => escapeHtml(line))
  }
  const joined = lines.join('\n')
  if (joined.length > MAX_HIGHLIGHT_CHARS) {
    return lines.map((line) => escapeHtml(line))
  }
  const highlighted = highlightBlock(joined, resolvedLang).html
  const split = splitHighlightedHtmlLines(highlighted)
  if (split.length === lines.length) {
    return split
  }
  return lines.map((line) => escapeHtml(line))
}

marked.setOptions({
  breaks: true,
  gfm: true,
})

marked.use({
  renderer: {
    // marked v13+ 的 renderer.code 收 token 对象（本项目 marked v18）。
    // 输出结构：wrapper（承载边框/底色/圆角）> 头条（语言标签 + 复制按钮）> pre。
    code(token: { text: string; lang?: string }) {
      const raw = token.text ?? ''
      const langRaw = (token.lang || '').trim().split(/\s+/)[0].toLowerCase()
      const { html, lang } = highlightBlock(raw, langRaw)
      // 有语言 → 常规头条（语言左、复制右）；无语言 → 头条转为悬浮在代码
      // 右上角的纯按钮（否则会剩一条空杠）。按钮平时 opacity:0，悬停浮现。
      const headCls = lang ? 'code-block-head' : 'code-block-head no-lang'
      return (
        `<div class="code-block">` +
        `<div class="${headCls}">` +
        `<span class="code-lang">${lang ? escapeHtml(lang) : ''}</span>` +
        COPY_BTN_TOKEN +
        `</div>` +
        `<pre><code class="hljs">${html}\n</code></pre>` +
        `</div>\n`
      )
    },
  },
})

// ── 复制按钮：事件委托 ────────────────────────────────────────────────────
// 消息 HTML 走 innerHTML 注入，按钮上挂不了 React handler，统一在 document
// 上委托。模块加载时装一次（本模块被聊天组件 import，天然只装一次）。
function fallbackCopy(text: string) {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  ta.style.top = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  try { document.execCommand('copy') } catch { /* 尽力而为 */ }
  ta.remove()
}

let copyDelegationInstalled = false
function installCopyDelegation() {
  if (copyDelegationInstalled || typeof document === 'undefined') return
  copyDelegationInstalled = true
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    const btn = target?.closest?.('.code-copy-btn') as HTMLButtonElement | null
    if (!btn || btn.dataset.busy) return
    const codeEl = btn.closest('.code-block')?.querySelector('pre code')
    const text = codeEl?.textContent ?? ''
    btn.dataset.busy = '1'
    void (async () => {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        fallbackCopy(text)
      }
      btn.classList.add('copied')
      window.setTimeout(() => {
        btn.classList.remove('copied')
        delete btn.dataset.busy
      }, 1400)
    })()
  })
}
installCopyDelegation()

const DOMAIN_MONOGRAMS: Record<string, string> = {
  'github.com': 'GH',
  'gist.github.com': 'GH',
  'z.ai': 'Z',
  'bigmodel.cn': '智',
  'docs.bigmodel.cn': '智',
  'hunyuan.tencent.com': '腾',
  'tencent.com': '腾',
  'cloud.tencent.com': '腾',
  'openai.com': 'OA',
  'platform.openai.com': 'OA',
  'anthropic.com': 'A',
  'docs.anthropic.com': 'A',
  'claude.ai': 'C',
  'huggingface.co': 'HF',
  'arxiv.org': 'arX',
  'stackoverflow.com': 'SO',
  'developer.mozilla.org': 'MDN',
  'zhihu.com': '知',
  'juejin.cn': '掘',
  'csdn.net': 'C',
  'mp.weixin.qq.com': '微',
  'pingwest.com': '品',
  '36kr.com': '36',
  'bilibili.com': 'B',
  'wikipedia.org': 'W',
  'zh.wikipedia.org': 'W',
  'en.wikipedia.org': 'W',
  'gitee.com': 'G',
}

function extractLinkHostMeta(hrefRaw: string): { host: string; monogram: string } | null {
  const href = hrefRaw.trim()
  if (!/^https?:\/\//i.test(href)) return null
  try {
    const parsed = new URL(href)
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase()
    if (!host) return null
    let monogram = DOMAIN_MONOGRAMS[host]
    if (!monogram) {
      const parts = host.split('.').filter(Boolean)
      const rootDomain = parts.length >= 2 ? parts.slice(-2).join('.') : host
      monogram = DOMAIN_MONOGRAMS[rootDomain]
      if (!monogram) {
        const primaryLabel = parts.length >= 2 ? parts[parts.length - 2] : parts[0]
        monogram = (primaryLabel?.[0] || '↗').toUpperCase()
      }
    }
    return { host, monogram }
  } catch {
    return null
  }
}

const PURE_LINK_LI_RE = /^<li\b[^>]*>\s*(?:<p>\s*)?<a\b[^>]*\bdata-link-host="[^"]+"[^>]*>[\s\S]*?<\/a>(?:\s*[。.;；，,]?)?\s*(?:<\/p>\s*)?<\/li>$/i

/**
 * 识别由纯外链条目组成的 <ul> / <ol>（常见于回答末尾「来源：」参考列表），
 * 自动加上 md-source-chips 类，以横向来源胶囊组形态呈现，不干扰普通正文列表。
 */
function enhanceSourceLinkLists(html: string): string {
  if (!html.includes('data-link-host=')) return html
  return html.replace(/<(ul|ol)([^>]*)>([\s\S]*?)<\/\1>/gi, (full, tag: string, attrs: string, inner: string) => {
    // 跳过含嵌套子列表的复杂列表
    if (/<(?:ul|ol)\b/i.test(inner)) return full
    const items = inner.match(/<li\b[^>]*>[\s\S]*?<\/li>/gi)
    if (!items || items.length === 0) return full
    const stripped = inner.replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi, '').trim()
    if (stripped) return full
    const allPureLinks = items.every((li) => PURE_LINK_LI_RE.test(li.trim()))
    if (!allPureLinks) return full

    let nextAttrs = attrs
    if (/\bclass\s*=/.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bclass\s*=\s*"([^"]*)"/i, (_m, cls: string) => (
        cls.includes('md-source-chips') ? `class="${cls}"` : `class="${cls} md-source-chips"`
      ))
    } else {
      nextAttrs += ' class="md-source-chips"'
    }
    const wrappedInner = inner.replace(
      /(<a\b[^>]*\bdata-link-host="[^"]+"[^>]*>)([\s\S]*?)(<\/a>)/gi,
      '$1<span class="md-source-chip-title">$2</span>$3',
    )
    return `<${tag}${nextAttrs}>${wrappedInner}</${tag}>`
  })
}

// 2026-05-18：所有 markdown 链接强制新窗口打开 + 切断 opener 引用。
// 旧默认行为下，点 chat 里出现的 http(s) 链接会让 webview 当前 frame 直接导航过去，
// 把柳如烟整个界面盖掉且无法回退（Tauri / VSCode webview 都会犯这毛病）。
function ensureLinksOpenInNewTab(html: string): string {
  const withLinkAttrs = html.replace(/<a\b([^>]*?)>/gi, (_match, attrs: string) => {
    let next = attrs
    if (/\btarget\s*=/.test(next)) {
      next = next.replace(/\btarget\s*=\s*("[^"]*"|'[^']*'|\S+)/i, 'target="_blank"')
    } else {
      next += ' target="_blank"'
    }
    if (/\brel\s*=/.test(next)) {
      next = next.replace(/\brel\s*=\s*"([^"]*)"/i, (_m, v: string) => {
        const parts = new Set(String(v).split(/\s+/).filter(Boolean))
        parts.add('noopener')
        parts.add('noreferrer')
        return `rel="${Array.from(parts).join(' ')}"`
      })
    } else {
      next += ' rel="noopener noreferrer"'
    }

    const hrefMatch = next.match(/\bhref\s*=\s*"([^"]*)"/i) || next.match(/\bhref\s*=\s*'([^']*)'/i)
    if (hrefMatch && !/\bdata-link-host\s*=/.test(next)) {
      const meta = extractLinkHostMeta(hrefMatch[1])
      if (meta) {
        next += ` data-link-host="${escapeHtml(meta.host)}" data-link-monogram="${escapeHtml(meta.monogram)}"`
      }
    }
    return `<a${next}>`
  })
  return enhanceSourceLinkLists(withLinkAttrs)
}

const MD_CACHE = new Map<string, string>()
const MAX_MD_CACHE_SIZE = 500
const BLOCK_HTML_CACHE = new Map<string, string>()
const MAX_BLOCK_CACHE_SIZE = 1000
// 记录最近一次流式增长前缀：当同一条回复连续增长时原地覆盖旧中间态，
// 防止单次长流式回答把 500 容量的 MD_CACHE 冲刷干净挤出所有历史消息缓存。
let _lastStreamingPrefixKey = ''

function setLru(cache: Map<string, string>, key: string, value: string, maxSize: number) {
  if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, value)
}

const INJECTED_USER_DETAILS_PREFIX_RE =
  /^\s*(<details(?:\s+class="liuruyan-(?:lry-workflow|ide-ctx)")?>\s*<summary>(?:📎 参考工作流：|🪟 IDE 上下文)[\s\S]*?<\/details>)/

function renderUserInjectedDetailsPrefix(text: string): { prefixHtml: string; body: string } {
  let rest = text
  const prefixParts: string[] = []

  // 只剥离消息最开头由系统注入的 workflow / IDE 上下文 <details> 块，
  // 正文里出现的任何 HTML 标签一律按纯文本转义。
  while (rest) {
    const match = rest.match(INJECTED_USER_DETAILS_PREFIX_RE)
    if (!match) break
    const block = match[1]
    prefixParts.push(ensureLinksOpenInNewTab(sanitizeAndRestoreCopyBtn(marked.parse(block) as string)))
    rest = rest.slice(match[0].length)
  }

  return {
    prefixHtml: prefixParts.join(''),
    body: rest,
  }
}

function normalizeUserPlainText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
}

export function renderUserMessageHtml(text: string): string {
  if (!text) return ''

  const normalized = text.replace(/\r\n?/g, '\n')
  const { prefixHtml, body } = renderUserInjectedDetailsPrefix(normalized)
  const plainBody = normalizeUserPlainText(body)

  if (!prefixHtml && !plainBody) return ''

  const bodyHtml = plainBody
    ? `<div class="user-plain-text">${escapeHtml(plainBody)}</div>`
    : ''

  return `${prefixHtml}${bodyHtml}`
}

export function renderChatMarkdown(text: string, sessionId?: string | null): string {
  const html = renderCachedMarkdown(text)
  if (!sessionId || !html.includes('/mnt/user-data/outputs/')) return html

  // 两层 Markdown 缓存按内容共享，会话地址只能在取出缓存之后绑定。
  const endpoint = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/output-image?path=`
  return html.replace(/<img src="(?:sandbox:)?\/mnt\/user-data\/outputs\/([^"?#]+)"/g, (tag, path: string) => {
    try {
      const relative = decodeURIComponent(path.replace(/&amp;/g, '&'))
      const url = appendAuthToken(endpoint + encodeURIComponent(relative))
      return `<img src="${escapeHtml(url)}"`
    } catch (error) {
      if (error instanceof URIError) return tag
      throw error
    }
  })
}

function renderCachedMarkdown(text: string): string {
  if (!text) return ''

  const cached = MD_CACHE.get(text)
  if (cached !== undefined) {
    MD_CACHE.delete(text)
    MD_CACHE.set(text, cached)
    return cached
  }

  let cleaned = text
  if (cleaned.includes('<think')) {
    cleaned = cleaned
      .replace(/<think[^>]*>[\s\S]*?<\/think>/gi, '')
      .replace(/<think[^>]*>/gi, '')
      .replace(/<\/think[^>]*>/gi, '')
  }

  if (!cleaned.trim()) return ''

  let html: string
  // 较长文本（常见于流式长回答）：按顶层已完成块做缓存，只重新编译尾部仍在增长的那一块
  if (cleaned.length >= 256) {
    const tokens = marked.lexer(cleaned)
    const hasRefLinks = tokens.links && Object.keys(tokens.links).length > 0
    if (tokens.length > 1 && !hasRefLinks) {
      const parts: string[] = []
      const lastIdx = tokens.length - 1
      for (let i = 0; i < lastIdx; i += 1) {
        const token = tokens[i]
        if (token.type === 'space') continue
        const key = token.raw
        let blockHtml = BLOCK_HTML_CACHE.get(key)
        if (blockHtml === undefined) {
          const singleList = Object.assign([token], { links: {} }) as TokensList
          blockHtml = ensureLinksOpenInNewTab(sanitizeAndRestoreCopyBtn(marked.parser(singleList)))
          setLru(BLOCK_HTML_CACHE, key, blockHtml, MAX_BLOCK_CACHE_SIZE)
        } else {
          BLOCK_HTML_CACHE.delete(key)
          BLOCK_HTML_CACHE.set(key, blockHtml)
        }
        parts.push(blockHtml)
      }
      const tailToken = tokens[lastIdx]
      if (tailToken.type !== 'space') {
        const tailList = Object.assign([tailToken], { links: tokens.links || {} }) as TokensList
        parts.push(ensureLinksOpenInNewTab(sanitizeAndRestoreCopyBtn(marked.parser(tailList))))
      }
      html = parts.join('')
    } else {
      html = ensureLinksOpenInNewTab(sanitizeAndRestoreCopyBtn(marked.parse(cleaned) as string))
    }
  } else {
    html = ensureLinksOpenInNewTab(sanitizeAndRestoreCopyBtn(marked.parse(cleaned) as string))
  }

  if (
    _lastStreamingPrefixKey
    && text.length > _lastStreamingPrefixKey.length
    && text.length - _lastStreamingPrefixKey.length <= 512
    && text.startsWith(_lastStreamingPrefixKey)
  ) {
    MD_CACHE.delete(_lastStreamingPrefixKey)
  }
  _lastStreamingPrefixKey = text
  setLru(MD_CACHE, text, html, MAX_MD_CACHE_SIZE)

  return html
}
