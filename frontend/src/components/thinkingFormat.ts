/**
 * 思考内容（thinking / reasoning summary）前端排版规整工具。
 *
 * 解决两类问题：
 * 1. 兼容已落盘的历史消息或未拆段的 Responses 代理：把粘连在一起的连续粗体小标题
 *    （如 `**步骤一****步骤二**`）还原为逐行排布；
 * 2. 流式思考期间（`streaming: true`）补全末尾尚未闭合的粗体小标题（或隐藏孤立 `*`/`**`），
 *    避免用户在思考过程中看到闪烁的裸露星号。
 */

const SENTENCE_END_CHAR_RE = /[。！？.!?]/
const STANDALONE_BOLD_LINE_RE = /^([ \t]*)\*\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*\*([ \t]*)$/
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/

/**
 * 在单行非代码文本上做线性扫描：
 * 1. 仅当已处于打开的 `**...` 粗体上下文中遇到 `****` 且左右紧贴非空白字符时，
 *    将 `****` 拆为 `**\n**`（并开启下一段粗体上下文）；
 *    `138****5678`、`sk-****abcd`、`****`、`这是**重点**，密钥 sk-****abcd` 均不受影响。
 * 2. 若某行以句末标点紧接一个收尾的独立 `**小标题**` 结束（如 `检查完成。**下一步**`），
 *    在小标题前补 `\n\n` 换行。
 */
function transformPlainChunk(chunk: string): string {
  if (!chunk.includes('**')) return chunk

  let out = ''
  let openStart = -1
  let lastClosedSpanStart = -1
  let lastClosedSpanEnd = -1
  const len = chunk.length
  let i = 0

  while (i < len) {
    if (chunk[i] === '*') {
      let runEnd = i + 1
      while (runEnd < len && chunk[runEnd] === '*') {
        runEnd += 1
      }
      const runLen = runEnd - i

      if (runLen === 2) {
        if (openStart < 0) {
          if (runEnd < len && !/\s/.test(chunk[runEnd])) {
            openStart = out.length
          }
          out += '**'
        } else if (i > 0 && !/\s/.test(chunk[i - 1])) {
          out += '**'
          lastClosedSpanStart = openStart
          lastClosedSpanEnd = out.length
          openStart = -1
        } else {
          out += '**'
        }
      } else if (
        runLen === 4
        && openStart >= 0
        && i > 0
        && !/\s/.test(chunk[i - 1])
        && runEnd < len
        && !/\s/.test(chunk[runEnd])
      ) {
        out += '**\n'
        openStart = out.length
        out += '**'
        lastClosedSpanStart = -1
        lastClosedSpanEnd = -1
      } else {
        out += chunk.slice(i, runEnd)
      }

      i = runEnd
      continue
    }

    out += chunk[i]
    i += 1
  }

  // 若行尾是「句末标点 + 独立粗体小标题」（且该小标题一直延续到行尾），在小标题前分段
  if (
    lastClosedSpanStart > 0
    && lastClosedSpanEnd > lastClosedSpanStart
    && out.slice(lastClosedSpanEnd).trim() === ''
    && SENTENCE_END_CHAR_RE.test(out[lastClosedSpanStart - 1])
  ) {
    out = `${out.slice(0, lastClosedSpanStart)}\n\n${out.slice(lastClosedSpanStart)}`
  }

  return out
}

function splitInlineCodeAndTransform(line: string, transform: (chunk: string) => string): string {
  if (!line.includes('`')) return transform(line)
  let out = ''
  let i = 0
  let plainStart = 0
  const len = line.length

  while (i < len) {
    if (line[i] === '`') {
      let tickCount = 1
      while (i + tickCount < len && line[i + tickCount] === '`') {
        tickCount += 1
      }
      const fence = '`'.repeat(tickCount)
      const closeIdx = line.indexOf(fence, i + tickCount)
      if (closeIdx >= 0) {
        if (i > plainStart) {
          out += transform(line.slice(plainStart, i))
        }
        out += line.slice(i, closeIdx + tickCount)
        i = closeIdx + tickCount
        plainStart = i
        continue
      }
      i += tickCount
      continue
    }
    i += 1
  }

  if (plainStart < len) {
    out += transform(line.slice(plainStart))
  }
  return out
}

function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.replace(/^[ \t]{0,3}/, '')
  if (!trimmed.startsWith(fenceChar)) return false
  let count = 0
  while (count < trimmed.length && trimmed[count] === fenceChar) {
    count += 1
  }
  return count >= fenceLen && trimmed.slice(count).trim() === ''
}

function mapNonCodeLines(
  text: string,
  transformLine: (line: string) => string,
): { result: string; endedInFence: boolean } {
  const lines = text.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  const mapped = lines.map((line) => {
    if (!inFence) {
      const m = line.match(FENCE_OPEN_RE)
      if (m) {
        inFence = true
        fenceChar = m[1][0]
        fenceLen = m[1].length
        return line
      }
      return transformLine(line)
    }
    if (isFenceClose(line, fenceChar, fenceLen)) {
      inFence = false
      fenceChar = ''
      fenceLen = 0
    }
    return line
  })

  return { result: mapped.join('\n'), endedInFence: inFence }
}

/**
 * 规整粘连的思考小标题为逐行 Markdown，保留代码块、行内代码与常规正文不变。
 */
export function normalizeThinkingContent(raw: string): string {
  if (!raw || !raw.includes('**')) return raw

  const normalizedNewlines = raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw
  const { result } = mapNonCodeLines(normalizedNewlines, (line) => {
    if (!line.includes('**')) return line
    return splitInlineCodeAndTransform(line, transformPlainChunk)
  })
  return result
}

/**
 * 准备传给 Markdown 渲染器的思考文本：
 * - 非流式：仅规整粘连小标题；
 * - 流式：额外处理末尾正在输出的未闭合粗体小标题（避免流式阶段裸露 `**` 闪烁）。
 */
export function prepareThinkingMarkdown(
  raw: string,
  options?: { streaming?: boolean },
): string {
  const normalized = normalizeThinkingContent(raw)
  if (!options?.streaming || !normalized.includes('*')) return normalized

  const { endedInFence } = mapNonCodeLines(normalized, (line) => line)
  if (endedInFence) return normalized

  const lastNl = normalized.lastIndexOf('\n')
  const head = lastNl >= 0 ? normalized.slice(0, lastNl) : ''
  const lastLine = lastNl >= 0 ? normalized.slice(lastNl + 1) : normalized

  // 行内代码尚未闭合时不介入
  const tickCount = (lastLine.match(/`/g) || []).length
  if (tickCount % 2 === 1) return normalized

  const leadingWsLen = lastLine.length - lastLine.trimStart().length
  const leadingWs = lastLine.slice(0, leadingWsLen)
  const trimmedStart = lastLine.slice(leadingWsLen)

  // 刚吐出孤立的 `*` 或 `**` 时暂不渲染该半截符号，避免首字到来前闪一下星号
  if (trimmedStart === '*' || trimmedStart === '**') {
    return lastNl >= 0 ? head : ''
  }

  // 行首是未闭合的 `**小标题...`（兼容尾部刚吐出半个闭合 `*` 的瞬间）
  if (trimmedStart.startsWith('**')) {
    const rest = trimmedStart.slice(2)
    if (rest.length > 0 && !/^\s/.test(rest) && !rest.startsWith('*') && !rest.includes('**')) {
      const strippedTail = (rest.endsWith('*') ? rest.slice(0, -1) : rest).trimEnd()
      if (!strippedTail) {
        return lastNl >= 0 ? head : ''
      }
      const closedLine = `${leadingWs}**${strippedTail}**`
      return lastNl >= 0 ? `${head}\n${closedLine}` : closedLine
    }
  }

  return normalized
}

/**
 * 纯文本思考容器（如议事厅思绪轨）展示格式：拆分粘连小标题并剥离整行粗体标记 `**...**`。
 */
export function formatThinkingPlainText(
  raw: string,
  options?: { streaming?: boolean },
): string {
  const prepared = prepareThinkingMarkdown(raw, options).trimStart()
  if (!prepared.includes('**')) return prepared

  const { result } = mapNonCodeLines(prepared, (line) => {
    const m = line.match(STANDALONE_BOLD_LINE_RE)
    if (!m) return line
    return `${m[1]}${m[2]}${m[3]}`
  })
  return result
}

/** 提取思考块折叠态单行首句预览（自动去掉外层粗体星号）。 */
export function extractThinkingPreviewLine(raw: string): string {
  const plain = formatThinkingPlainText(raw)
  return plain.split(/\r?\n/).find((line) => line.trim())?.trim() || ''
}
