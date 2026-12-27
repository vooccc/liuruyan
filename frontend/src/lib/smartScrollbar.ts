/**
 * 全局智能悬浮滚动条控制器（与 ChatOverlayScrollbar 保持同一交互语义）：
 * - 静置时隐去滚动条，保持界面通透无视觉噪音；
 * - 任意容器滚动（scroll / wheel）或鼠标靠近其滚动边缘（右缘 / 底缘 28px）时立即清晰浮现；
 * - 光标停留在边缘时保持常亮，拖拽拇指时由原生 :active 保持高亮；离开边缘或停止滚动 950ms 后平滑分步淡隐；
 * - 全程仅在目标可滚元素自身切换 class（自选择器，零子树样式重算），无 React 重渲染开销。
 */

export const SMART_SCROLLBAR_HIDE_DELAY_MS = 950
export const SMART_SCROLLBAR_FADE_STEP_MS = 65
export const SMART_SCROLLBAR_EDGE_ZONE_PX = 28

const SCROLLABLE_THRESHOLD_PX = 2

const CLASS_VISIBLE = 'lr-sb-visible'
const FADE_CLASSES = ['lr-sb-fade-1', 'lr-sb-fade-2', 'lr-sb-fade-3'] as const

const OPT_OUT_CLASSES = [
  'messages-container',
  'agent-session-list',
  'collab-lane-dock-list',
  'ask-user-step-tabs',
] as const

interface ElementScrollState {
  hideTimer: number | null
  fadeTimer: number | null
  edgePinned: boolean
}

let activeCleanup: (() => void) | null = null

function isOptedOut(el: HTMLElement): boolean {
  if (el.dataset?.smartScrollbar === 'off') return true
  for (let i = 0; i < OPT_OUT_CLASSES.length; i += 1) {
    if (el.classList.contains(OPT_OUT_CLASSES[i])) return true
  }
  return false
}

function isScrollableOverflowValue(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay'
}

function hasVerticalOverflow(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + SCROLLABLE_THRESHOLD_PX
}

function hasHorizontalOverflow(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + SCROLLABLE_THRESHOLD_PX
}

function canScrollElementAxis(el: HTMLElement, axis: 'y' | 'x'): boolean {
  if (el === document.documentElement || el === document.body) {
    const scrollingEl = document.scrollingElement
    if (el !== scrollingEl) return false
    const style = window.getComputedStyle(el)
    const val = axis === 'y' ? style.overflowY : style.overflowX
    return val !== 'hidden' && val !== 'clip'
  }
  const style = window.getComputedStyle(el)
  const val = axis === 'y' ? style.overflowY : style.overflowX
  return isScrollableOverflowValue(val)
}

function isNearVerticalEdge(rect: DOMRect, clientX: number, clientY: number, zonePx: number): boolean {
  const distFromRight = rect.right - clientX
  return (
    distFromRight >= -4
    && distFromRight <= zonePx
    && clientY >= rect.top
    && clientY <= rect.bottom
  )
}

function isNearHorizontalEdge(rect: DOMRect, clientX: number, clientY: number, zonePx: number): boolean {
  const distFromBottom = rect.bottom - clientY
  return (
    distFromBottom >= -4
    && distFromBottom <= zonePx
    && clientX >= rect.left
    && clientX <= rect.right
  )
}

function toStartElement(target: EventTarget | null): HTMLElement | null {
  if (!target) return null
  if (target instanceof HTMLElement) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function resolveScrollEventElement(target: EventTarget | null): HTMLElement | null {
  if (target === document) {
    return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null
  }
  return target instanceof HTMLElement ? target : null
}

function findWheelScrollTarget(start: HTMLElement | null, deltaX: number, deltaY: number): HTMLElement | null {
  const checkY = Math.abs(deltaY) >= Math.abs(deltaX) && Math.abs(deltaY) >= 0.5
  const checkX = !checkY && Math.abs(deltaX) >= 0.5
  if (!checkY && !checkX) return null

  let boundaryFallback: HTMLElement | null = null
  let curr: HTMLElement | null = start

  while (curr) {
    if (!isOptedOut(curr)) {
      if (checkY && hasVerticalOverflow(curr) && canScrollElementAxis(curr, 'y')) {
        if (!boundaryFallback) boundaryFallback = curr
        const canMoveDown = deltaY > 0 && curr.scrollTop + curr.clientHeight < curr.scrollHeight - 1
        const canMoveUp = deltaY < 0 && curr.scrollTop > 1
        if (canMoveDown || canMoveUp) return curr
      } else if (checkX && hasHorizontalOverflow(curr) && canScrollElementAxis(curr, 'x')) {
        if (!boundaryFallback) boundaryFallback = curr
        const canMoveRight = deltaX > 0 && curr.scrollLeft + curr.clientWidth < curr.scrollWidth - 1
        const canMoveLeft = deltaX < 0 && curr.scrollLeft > 1
        if (canMoveRight || canMoveLeft) return curr
      }
    }
    curr = curr.parentElement
  }

  return boundaryFallback
}

const EDGE_MOVE_THROTTLE_MS = 90
const OVERFLOW_STYLE_CACHE_TTL_MS = 1500
const overflowStyleCache = new WeakMap<HTMLElement, { y: boolean; x: boolean; ts: number }>()

function getCachedScrollableAxes(el: HTMLElement): { y: boolean; x: boolean } {
  const now = performance.now()
  const cached = overflowStyleCache.get(el)
  if (cached && now - cached.ts < OVERFLOW_STYLE_CACHE_TTL_MS) {
    return cached
  }
  const y = canScrollElementAxis(el, 'y')
  const x = canScrollElementAxis(el, 'x')
  const entry = { y, x, ts: now }
  overflowStyleCache.set(el, entry)
  return entry
}

function findEdgeScrollTarget(start: HTMLElement | null, clientX: number, clientY: number): HTMLElement | null {
  let curr: HTMLElement | null = start

  while (curr) {
    if (!isOptedOut(curr)) {
      const axes = getCachedScrollableAxes(curr)
      if (axes.y || axes.x) {
        const overflowY = axes.y && hasVerticalOverflow(curr)
        const overflowX = axes.x && hasHorizontalOverflow(curr)
        if (overflowY || overflowX) {
          const rect = curr.getBoundingClientRect()
          const nearRight = overflowY && isNearVerticalEdge(rect, clientX, clientY, SMART_SCROLLBAR_EDGE_ZONE_PX)
          const nearBottom = overflowX && isNearHorizontalEdge(rect, clientX, clientY, SMART_SCROLLBAR_EDGE_ZONE_PX)
          if (nearRight || nearBottom) {
            return curr
          }
        }
      }
    }
    curr = curr.parentElement
  }

  return null
}

/**
 * 安装全局智能滚动条监听（幂等，多次调用安全）。
 * 返回卸载函数供测试或 HMR 清理。
 */
export function installSmartScrollbar(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }
  if (activeCleanup) return activeCleanup

  const states = new WeakMap<HTMLElement, ElementScrollState>()
  const trackedElements = new Set<HTMLElement>()
  let currentEdgeEl: HTMLElement | null = null
  let moveTimerId: number | null = null
  let lastEdgeCheckAt = -Infinity
  let lastCheckedX = -9999
  let lastCheckedY = -9999
  let pendingMoveX = 0
  let pendingMoveY = 0
  let pendingMoveTarget: EventTarget | null = null

  const getState = (el: HTMLElement): ElementScrollState => {
    let state = states.get(el)
    if (!state) {
      state = {
        hideTimer: null,
        fadeTimer: null,
        edgePinned: false,
      }
      states.set(el, state)
    }
    return state
  }

  const clearTimers = (state: ElementScrollState) => {
    if (state.hideTimer !== null) {
      window.clearTimeout(state.hideTimer)
      state.hideTimer = null
    }
    if (state.fadeTimer !== null) {
      window.clearTimeout(state.fadeTimer)
      state.fadeTimer = null
    }
  }

  const clearAllClasses = (el: HTMLElement) => {
    el.classList.remove(CLASS_VISIBLE, ...FADE_CLASSES)
    trackedElements.delete(el)
  }

  const startFadeStep = (el: HTMLElement, state: ElementScrollState, stepIndex: number) => {
    state.fadeTimer = null
    if (state.edgePinned) return
    if (!el.isConnected) {
      clearTimers(state)
      clearAllClasses(el)
      return
    }

    if (stepIndex === 0) {
      el.classList.remove(CLASS_VISIBLE)
    } else {
      el.classList.remove(FADE_CLASSES[stepIndex - 1])
    }

    if (stepIndex < FADE_CLASSES.length) {
      el.classList.add(FADE_CLASSES[stepIndex])
      state.fadeTimer = window.setTimeout(() => {
        startFadeStep(el, state, stepIndex + 1)
      }, SMART_SCROLLBAR_FADE_STEP_MS)
    } else {
      trackedElements.delete(el)
    }
  }

  const scheduleHide = (el: HTMLElement, state: ElementScrollState) => {
    clearTimers(state)
    if (state.edgePinned) return
    if (!el.isConnected) {
      clearAllClasses(el)
      return
    }
    state.hideTimer = window.setTimeout(() => {
      state.hideTimer = null
      startFadeStep(el, state, 0)
    }, SMART_SCROLLBAR_HIDE_DELAY_MS)
  }

  const revealElement = (el: HTMLElement, autoHide: boolean) => {
    const state = getState(el)
    clearTimers(state)
    el.classList.remove(...FADE_CLASSES)
    el.classList.add(CLASS_VISIBLE)
    trackedElements.add(el)
    if (autoHide && !state.edgePinned) {
      scheduleHide(el, state)
    }
  }

  const releaseEdgePin = () => {
    if (!currentEdgeEl) return
    const prev = currentEdgeEl
    currentEdgeEl = null
    const prevState = states.get(prev)
    if (prevState) {
      prevState.edgePinned = false
      scheduleHide(prev, prevState)
    } else {
      clearAllClasses(prev)
    }
  }

  const handleScroll = (event: Event) => {
    const el = resolveScrollEventElement(event.target)
    if (!el || isOptedOut(el)) return
    if (!hasVerticalOverflow(el) && !hasHorizontalOverflow(el)) return
    revealElement(el, true)
  }

  const handleWheel = (event: WheelEvent) => {
    const start = toStartElement(event.target)
    const el = findWheelScrollTarget(start, event.deltaX, event.deltaY)
    if (!el) return
    revealElement(el, true)
  }

  const flushEdgeHoverCheck = () => {
    moveTimerId = null
    lastEdgeCheckAt = performance.now()
    lastCheckedX = pendingMoveX
    lastCheckedY = pendingMoveY
    if (currentEdgeEl && !currentEdgeEl.isConnected) {
      const stale = currentEdgeEl
      currentEdgeEl = null
      const staleState = states.get(stale)
      if (staleState) {
        staleState.edgePinned = false
        clearTimers(staleState)
      }
      clearAllClasses(stale)
    }

    const start = toStartElement(pendingMoveTarget)
    const nextEdgeEl = findEdgeScrollTarget(start, pendingMoveX, pendingMoveY)
    if (nextEdgeEl === currentEdgeEl) return

    releaseEdgePin()
    if (nextEdgeEl) {
      currentEdgeEl = nextEdgeEl
      const state = getState(nextEdgeEl)
      state.edgePinned = true
      revealElement(nextEdgeEl, false)
    }
  }

  const handleMouseMove = (event: MouseEvent) => {
    if (
      Math.abs(event.clientX - lastCheckedX) < 4
      && Math.abs(event.clientY - lastCheckedY) < 4
    ) {
      return
    }
    pendingMoveX = event.clientX
    pendingMoveY = event.clientY
    pendingMoveTarget = event.target
    if (moveTimerId !== null) return
    const elapsed = performance.now() - lastEdgeCheckAt
    const wait = elapsed >= EDGE_MOVE_THROTTLE_MS ? 0 : EDGE_MOVE_THROTTLE_MS - elapsed
    moveTimerId = window.setTimeout(flushEdgeHoverCheck, wait)
  }

  const handleLeaveOrBlur = () => {
    releaseEdgePin()
  }

  document.addEventListener('scroll', handleScroll, { capture: true, passive: true })
  document.addEventListener('wheel', handleWheel, { passive: true })
  document.addEventListener('mousemove', handleMouseMove, { passive: true })
  document.addEventListener('mouseleave', handleLeaveOrBlur)
  window.addEventListener('blur', handleLeaveOrBlur)

  const cleanup = () => {
    document.removeEventListener('scroll', handleScroll, true)
    document.removeEventListener('wheel', handleWheel)
    document.removeEventListener('mousemove', handleMouseMove)
    document.removeEventListener('mouseleave', handleLeaveOrBlur)
    window.removeEventListener('blur', handleLeaveOrBlur)

    if (moveTimerId !== null) {
      window.clearTimeout(moveTimerId)
      moveTimerId = null
    }
    currentEdgeEl = null

    for (const el of Array.from(trackedElements)) {
      const state = states.get(el)
      if (state) clearTimers(state)
      clearAllClasses(el)
    }

    if (activeCleanup === cleanup) {
      activeCleanup = null
    }
  }

  activeCleanup = cleanup
  return cleanup
}
