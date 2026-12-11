import { memo, useEffect, useRef, type MouseEvent as ReactMouseEvent, type MutableRefObject } from 'react'

interface ChatOverlayScrollbarProps {
  containerRef: MutableRefObject<HTMLDivElement | null>
  wrapperRef: MutableRefObject<HTMLDivElement | null>
  /** 会话或条目数变化时触发一次几何重新测量 */
  contentKey?: string | number
  /** 用户通过拖拽/点击轨道向上滚动时通知上层锁定不自动贴底 */
  onUserScrollUp?: () => void
}

const MIN_THUMB_HEIGHT = 32
const AUTO_HIDE_DELAY_MS = 950
const EDGE_REVEAL_ZONE_PX = 32

/**
 * macOS 风格无占位悬浮自动淡隐滚动条（方案 2）：
 * - 全程通过 DOM ref + rAF 直接更新 thumb 高度与 translate3d，滚动帧零 React re-render
 * - 内容不溢出时彻底隐藏；静置 950ms 自动淡出；滚动、鼠标靠近右缘 28px 或拖拽时优雅浮现
 * - 支持直接拖拽与点击轨道跳转，拖拽向上时主动通知上层设置 userScrolledUpRef
 */
function ChatOverlayScrollbar({
  containerRef,
  wrapperRef,
  contentKey,
  onUserScrollUp,
}: ChatOverlayScrollbarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const thumbRef = useRef<HTMLDivElement | null>(null)
  const scrollableRef = useRef(false)
  const isHoveredRef = useRef(false)
  const isNearEdgeRef = useRef(false)
  const isDraggingRef = useRef(false)
  const hideTimerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const lastScrollTopRef = useRef<number | null>(null)
  const onUserScrollUpRef = useRef(onUserScrollUp)
  onUserScrollUpRef.current = onUserScrollUp
  const dragCleanupRef = useRef<(() => void) | null>(null)

  const clearHideTimer = () => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }

  const scheduleHide = () => {
    clearHideTimer()
    if (isHoveredRef.current || isNearEdgeRef.current || isDraggingRef.current) return
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null
      if (!isHoveredRef.current && !isNearEdgeRef.current && !isDraggingRef.current) {
        trackRef.current?.classList.remove('is-visible')
      }
    }, AUTO_HIDE_DELAY_MS)
  }

  const reveal = (autoHide: boolean) => {
    if (!scrollableRef.current) return
    trackRef.current?.classList.add('is-visible')
    if (autoHide) {
      scheduleHide()
    } else {
      clearHideTimer()
    }
  }

  const syncMetrics = () => {
    const container = containerRef.current
    const track = trackRef.current
    const thumb = thumbRef.current
    if (!container || !track || !thumb) return

    const { scrollHeight, clientHeight, scrollTop } = container
    const maxScroll = scrollHeight - clientHeight
    const scrollable = maxScroll > 2
    scrollableRef.current = scrollable
    track.classList.toggle('is-scrollable', scrollable)

    if (!scrollable) {
      clearHideTimer()
      track.classList.remove('is-visible', 'is-hovered', 'is-dragging')
      return
    }

    const trackHeight = track.clientHeight || Math.max(0, clientHeight - 16)
    if (trackHeight <= 0) return

    const ratio = clientHeight / scrollHeight
    const thumbHeight = Math.max(
      MIN_THUMB_HEIGHT,
      Math.min(trackHeight, Math.round(trackHeight * ratio)),
    )
    const maxThumbTravel = Math.max(0, trackHeight - thumbHeight)
    const progress = maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0
    const thumbTop = Math.round(progress * maxThumbTravel)

    thumb.style.height = `${thumbHeight}px`
    thumb.style.transform = `translate3d(0, ${thumbTop}px, 0)`
  }

  const scheduleSync = () => {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      syncMetrics()
    })
  }

  useEffect(() => {
    const container = containerRef.current
    const wrapper = wrapperRef.current
    if (!container) return

    lastScrollTopRef.current = container.scrollTop
    syncMetrics()

    const handleScroll = () => {
      const nextTop = container.scrollTop
      const prevTop = lastScrollTopRef.current
      lastScrollTopRef.current = nextTop
      syncMetrics()
      if (prevTop !== null && Math.abs(nextTop - prevTop) > 1) {
        reveal(true)
      }
    }

    const handleWrapperMouseMove = (event: MouseEvent) => {
      if (!wrapper || !scrollableRef.current) return
      const rect = wrapper.getBoundingClientRect()
      const distFromRight = rect.right - event.clientX
      const near = (
        distFromRight >= -4
        && distFromRight <= EDGE_REVEAL_ZONE_PX
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom
      )
      if (near !== isNearEdgeRef.current) {
        isNearEdgeRef.current = near
        if (near) {
          syncMetrics()
          reveal(false)
        } else {
          scheduleHide()
        }
      }
    }

    const handleWrapperMouseLeave = () => {
      if (!isNearEdgeRef.current) return
      isNearEdgeRef.current = false
      scheduleHide()
    }

    container.addEventListener('scroll', handleScroll, { passive: true })
    wrapper?.addEventListener('mousemove', handleWrapperMouseMove, { passive: true })
    wrapper?.addEventListener('mouseleave', handleWrapperMouseLeave)
    window.addEventListener('resize', scheduleSync, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleSync()
      })
      resizeObserver.observe(container)
      if (trackRef.current) {
        resizeObserver.observe(trackRef.current)
      }
    }

    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => {
        scheduleSync()
      })
      mutationObserver.observe(container, { childList: true, subtree: true })
    }

    return () => {
      container.removeEventListener('scroll', handleScroll)
      wrapper?.removeEventListener('mousemove', handleWrapperMouseMove)
      wrapper?.removeEventListener('mouseleave', handleWrapperMouseLeave)
      window.removeEventListener('resize', scheduleSync)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      clearHideTimer()
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (dragCleanupRef.current) {
        dragCleanupRef.current()
        dragCleanupRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, wrapperRef])

  useEffect(() => {
    const container = containerRef.current
    if (container) {
      lastScrollTopRef.current = container.scrollTop
    }
    scheduleSync()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentKey])

  const handleTrackMouseEnter = () => {
    isHoveredRef.current = true
    if (scrollableRef.current) {
      syncMetrics()
      trackRef.current?.classList.add('is-hovered', 'is-visible')
      clearHideTimer()
    }
  }

  const handleTrackMouseLeave = () => {
    isHoveredRef.current = false
    trackRef.current?.classList.remove('is-hovered')
    scheduleHide()
  }

  const handleTrackMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target !== trackRef.current) return
    const container = containerRef.current
    const track = trackRef.current
    if (!container || !track || !scrollableRef.current) return

    event.preventDefault()
    syncMetrics()

    const rect = track.getBoundingClientRect()
    const trackHeight = rect.height || track.clientHeight
    if (trackHeight <= 0) return

    const { scrollHeight, clientHeight, scrollTop } = container
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    if (maxScroll <= 0) return

    const thumbHeight = Math.max(
      MIN_THUMB_HEIGHT,
      Math.min(trackHeight, Math.round(trackHeight * (clientHeight / scrollHeight))),
    )
    const maxThumbTravel = Math.max(1, trackHeight - thumbHeight)
    const clickY = event.clientY - rect.top
    const desiredThumbTop = Math.max(0, Math.min(maxThumbTravel, clickY - thumbHeight / 2))
    const targetScrollTop = (desiredThumbTop / maxThumbTravel) * maxScroll

    if (targetScrollTop < scrollTop - 1) {
      onUserScrollUpRef.current?.()
    }

    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetScrollTop, behavior: 'smooth' })
    } else {
      container.scrollTop = targetScrollTop
    }
    reveal(true)
  }

  const handleThumbMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    const container = containerRef.current
    const track = trackRef.current
    if (!container || !track || !scrollableRef.current) return

    event.preventDefault()
    event.stopPropagation()
    syncMetrics()

    const startY = event.clientY
    const startScrollTop = container.scrollTop
    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor

    isDraggingRef.current = true
    clearHideTimer()
    track.classList.add('is-dragging', 'is-visible')
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'default'

    const handleWindowMouseMove = (moveEvent: MouseEvent) => {
      const { scrollHeight, clientHeight } = container
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const trackHeight = track.clientHeight || Math.max(1, clientHeight - 16)
      if (maxScroll <= 0 || trackHeight <= 0) return

      const thumbHeight = Math.max(
        MIN_THUMB_HEIGHT,
        Math.min(trackHeight, Math.round(trackHeight * (clientHeight / scrollHeight))),
      )
      const maxThumbTravel = Math.max(1, trackHeight - thumbHeight)
      const deltaY = moveEvent.clientY - startY
      const nextScrollTop = Math.max(
        0,
        Math.min(maxScroll, startScrollTop + (deltaY / maxThumbTravel) * maxScroll),
      )

      if (nextScrollTop < container.scrollTop - 1) {
        onUserScrollUpRef.current?.()
      }
      container.scrollTop = nextScrollTop
    }

    const cleanup = () => {
      window.removeEventListener('mousemove', handleWindowMouseMove)
      window.removeEventListener('mouseup', handleWindowMouseUp)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
      isDraggingRef.current = false
      track.classList.remove('is-dragging')
      dragCleanupRef.current = null
      scheduleHide()
    }

    const handleWindowMouseUp = () => {
      cleanup()
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('mousemove', handleWindowMouseMove)
    window.addEventListener('mouseup', handleWindowMouseUp)
  }

  return (
    <div
      ref={trackRef}
      className="chat-overlay-scrollbar"
      aria-hidden="true"
      onMouseEnter={handleTrackMouseEnter}
      onMouseLeave={handleTrackMouseLeave}
      onMouseDown={handleTrackMouseDown}
    >
      <div
        ref={thumbRef}
        className="chat-overlay-scrollbar-thumb"
        onMouseDown={handleThumbMouseDown}
      />
    </div>
  )
}

export default memo(ChatOverlayScrollbar)
