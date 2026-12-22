/**
 * 无布局塌陷的 `<textarea>` 自动增高工具。
 *
 * 背景：传统做法直接对流内 textarea 执行 `el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'`，
 * 读取 `scrollHeight` 会强制同步重排——那一瞬间 textarea 塌缩回单行，父输入区变矮、上方 `flex: 1`
 * 的消息滚动容器 `clientHeight` 瞬间撑大，Chromium 会立刻把已贴底的 `scrollTop` 向下截断（clamp）
 * 并排队派发 `scroll` 事件；随后再把高度设回去时 `scrollTop` 不会自动恢复，而且净高度未变时
 * `ResizeObserver` 也不会触发，最终表现为：
 *   1. 输入多行文字时，上方对话内容反复跳动 / 底部被遮挡；
 *   2. 11px 原生滚动条在临界行宽来回显隐引发折行抖动；
 *   3. 按回车发送清空多行草稿时，输入区收缩 clamp 叠加新消息撑高，易误触发上滑锁导致回复不再贴底。
 *
 * 策略：
 * - 空值直接清掉内联 height + 隐藏纵向滚动条，交回 CSS `min-height`（兼容空态/非空态不同高度）；
 * - 已达上限且明显溢出时走快路径，不塌缩、不动 `scrollTop`；
 * - 需要测量时先锁定直接父容器的 `minHeight`（使用 `getBoundingClientRect().height` 保留高 DPI 小数像素）
 *   并临时 `overflowY: hidden`，保证整个测量重排期间输入区总高度 0 变化、上方滚动容器零 clamp；
 * - 测量后恢复溢出滚动条与光标/滚动位置，最后在 `finally` 释放父容器 `minHeight`。
 */
export interface SyncTextareaAutoHeightOptions {
  maxHeight: number
  minHeight?: number
}

const DEEP_OVERFLOW_FAST_PATH_MARGIN_PX = 32

export function syncTextareaAutoHeight(
  el: HTMLTextAreaElement | null,
  options: SyncTextareaAutoHeightOptions,
): void {
  if (!el) return
  const { maxHeight, minHeight = 0 } = options

  if (!el.value) {
    el.style.height = minHeight > 0 ? `${minHeight}px` : ''
    el.style.overflowY = 'hidden'
    return
  }

  const maxHeightPx = `${maxHeight}px`
  if (
    el.style.height === maxHeightPx
    && el.scrollHeight > maxHeight + DEEP_OVERFLOW_FAST_PATH_MARGIN_PX
  ) {
    if (el.style.overflowY !== 'auto') {
      el.style.overflowY = 'auto'
    }
    return
  }

  const prevScrollTop = el.scrollTop
  const parent = el.parentElement
  const parentHeight = parent ? parent.getBoundingClientRect().height : 0
  const prevParentMinHeight = parent ? parent.style.minHeight : ''

  if (parent && parentHeight > 0) {
    parent.style.minHeight = `${parentHeight}px`
  }

  try {
    // 测量期间先隐藏纵向滚动条，避免滚动条占宽导致临界行来回折行
    el.style.overflowY = 'hidden'
    el.style.height = '0px'

    const contentHeight = el.scrollHeight
    const overflows = contentHeight > maxHeight
    const resolvedHeight = contentHeight > 0
      ? Math.max(minHeight, Math.min(contentHeight, maxHeight))
      : minHeight

    el.style.height = resolvedHeight > 0 ? `${resolvedHeight}px` : ''
    el.style.overflowY = overflows ? 'auto' : 'hidden'

    if (overflows) {
      if (prevScrollTop > 0) {
        el.scrollTop = prevScrollTop
      } else if (
        typeof document !== 'undefined'
        && document.activeElement === el
        && el.selectionStart === el.value.length
        && el.selectionEnd === el.value.length
      ) {
        el.scrollTop = el.scrollHeight
      }
    }
  } finally {
    if (parent && parentHeight > 0) {
      parent.style.minHeight = prevParentMinHeight
    }
  }
}
