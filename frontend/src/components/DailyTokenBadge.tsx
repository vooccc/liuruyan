/**
 * DailyTokenBadge — 顶栏实时「今日 Token 用量」精密计量仪胶囊与速览浮层。
 *
 * 设计考量：
 * - 位于全局 .top-bar 右侧（窗口控制按钮左侧），单聊 / 议事厅 / 设置页全视图常驻可见
 * - 绝对固定数值宽度零重排：统一三位有效数字（999K → 1.00M → 10.0M → 100M → 1.00B），跨数量级 0px 抖动
 * - 循环机械里程表滚轮（CyclicDigitWheel）：20 格双循环轨道，正常增长始终向前进位（9→0 只前进一步），
 *   高频更新从当前实时视觉位置平滑接续，不反向倒滚、不复位跳变
 * - 「流金碎尘 · 磁吸焚炉」视觉入账动效（A × C 融合）：
 *   1) 350ms 并发窗口内左侧无框鎏金字原位蓄能微弹并按体量分三档升温（T1 轻燃 / T2 炽金 / T3 熔炉，连击显 ×N）；
 *   2) 停留后按右→左逐字剥离瓦解，经局部高 DPI Canvas 迸发流金碎尘沿磁力弧线卷入焰心；
 *   3) 前锋金尘触焰瞬间同步触发：实心琥珀焰芯点燃 + T2/T3 流金绕边描边与暖金扫光 + 上升微余烬 + 滚轮顺势进位；
 *   4) 底层 Store、aria-label 与展开浮层均保持 0ms 即时入账，仅胶囊表盘滚轮与撞击节拍对齐；静置时 Canvas 0% CPU。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { Activity, ArrowUpRight, Flame, RefreshCw } from 'lucide-react'
import { formatTokenCount, formatTokenExact } from '../api/tokenUsage'
import { getAgentsLocal, type Agent } from '../api/chat'
import { useDailyTokenStore } from '../stores/dailyTokenStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { parseAcpAvatarEngine } from './AcpEngineIcon'
import { computeTokenHeatTier, GildedDustEngine, type TokenHeatTier } from './dailyTokenFx'
import { useI18n } from '../i18n'
import './DailyTokenBadge.css'

const RANK_ROW_HEIGHT = 26
const RANK_ROW_GAP = 8
const RANK_MAX_VISIBLE_ROWS = 7
const DEFAULT_RANK_MAX_HEIGHT =
  RANK_MAX_VISIBLE_ROWS * RANK_ROW_HEIGHT + (RANK_MAX_VISIBLE_ROWS - 1) * RANK_ROW_GAP
const POPOVER_VIEWPORT_MARGIN = 12

// 20 格双循环数字盘（0..9 + 0..9），支持 9→0 顺向进位与无痕归位
const CYCLIC_DIGIT_REEL = [
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
] as const

const BURST_MERGE_WINDOW_MS = 350
const DELTA_ENTER_MS = 180
const DELTA_LINGER_MS = 500
const CHAR_SHATTER_STAGGER_MS = 28
const CHAR_SHATTER_DURATION_MS = 175
const IMPACT_FALLBACK_MS = 260
const IGNITION_DURATION_MS = 740
const ROLL_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const ROLL_EASING_OVERSHOOT = 'cubic-bezier(0.22, 1.16, 0.36, 1)'

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  } catch {
    return false
  }
}

/** 读取滚轮轨道当前真实视觉位置（0..20 浮点格），用于高频更新时从当前位置无缝接续。 */
function readVisualReelPosition(el: HTMLElement, fallbackPos: number): number {
  const totalHeight = el.clientHeight
  if (!totalHeight || totalHeight <= 0) return fallbackPos
  try {
    const transform = window.getComputedStyle(el).transform
    if (!transform || transform === 'none') return fallbackPos
    let ty = 0
    if (transform.startsWith('matrix3d(')) {
      const parts = transform.slice(9, -1).split(',')
      ty = parseFloat(parts[13] ?? '0')
    } else if (transform.startsWith('matrix(')) {
      const parts = transform.slice(7, -1).split(',')
      ty = parseFloat(parts[5] ?? '0')
    } else {
      return fallbackPos
    }
    if (!Number.isFinite(ty)) return fallbackPos
    const rowHeight = totalHeight / CYCLIC_DIGIT_REEL.length
    if (rowHeight <= 0) return fallbackPos
    const pos = -ty / rowHeight
    if (Number.isFinite(pos) && pos >= -0.05 && pos <= CYCLIC_DIGIT_REEL.length + 0.05) {
      return Math.max(0, Math.min(CYCLIC_DIGIT_REEL.length - 0.001, pos))
    }
  } catch {
    /* ignore */
  }
  return fallbackPos
}

interface CyclicDigitWheelProps {
  digit: number
  direction: 1 | -1
  animate: boolean
  overshoot: boolean
  delayMs: number
}

function CyclicDigitWheel({ digit, direction, animate, overshoot, delayMs }: CyclicDigitWheelProps) {
  const stripRef = useRef<HTMLSpanElement | null>(null)
  const posRef = useRef<number>(digit)
  const targetDigitRef = useRef<number>(digit)
  const mountedRef = useRef<boolean>(false)

  useLayoutEffect(() => {
    const el = stripRef.current
    if (!el) return

    // 首次挂载直接静置到初始数字，不播放入场乱转
    if (!mountedRef.current) {
      mountedRef.current = true
      posRef.current = digit
      targetDigitRef.current = digit
      el.style.transition = 'none'
      el.style.transform = `translate3d(0, -${digit * 5}%, 0)`
      return
    }

    // 该数位未发生变化时保持当前静置或进行中的动画，绝不被父组件重渲染打断
    if (digit === targetDigitRef.current) {
      return
    }
    targetDigitRef.current = digit

    const shouldAnimate = animate && !prefersReducedMotion()
    if (!shouldAnimate) {
      posRef.current = digit
      el.style.transition = 'none'
      el.style.transform = `translate3d(0, -${digit * 5}%, 0)`
      return
    }

    const curVisual = readVisualReelPosition(el, posRef.current)
    let startPos = curVisual
    let nextPos: number

    if (direction >= 0) {
      // 顺向进位：9→0 只向前滚动 1 格（9 → 10），绝不倒转 9→0
      const baseDecade = Math.floor(curVisual / 10) * 10
      nextPos = baseDecade + digit
      if (nextPos < curVisual - 0.01) {
        nextPos += 10
      }
      // 连续高速滚动超过 20 格边界时，先同帧无痕归位到等价前十格再继续前滚
      if (nextPos >= CYCLIC_DIGIT_REEL.length) {
        startPos = curVisual - 10
        nextPos -= 10
        el.style.transition = 'none'
        el.style.transform = `translate3d(0, -${startPos * 5}%, 0)`
        void el.offsetHeight
      }
    } else {
      // 回退（如跨午夜归零）：最短路径向后滚，0→9 只后退 1 格
      const baseDecade = Math.floor(curVisual / 10) * 10
      nextPos = baseDecade + digit
      if (nextPos > curVisual + 0.01) {
        nextPos -= 10
      }
      if (nextPos < 0) {
        startPos = curVisual + 10
        nextPos += 10
        el.style.transition = 'none'
        el.style.transform = `translate3d(0, -${startPos * 5}%, 0)`
        void el.offsetHeight
      }
    }

    const travel = Math.abs(nextPos - startPos)
    // 限制大跨度单次可见滚动距离（最多平滑滚过 5 格，避免老虎机式猛转）
    if (travel > 5 && direction >= 0) {
      startPos = nextPos - 5
      if (startPos < 0) {
        startPos += 10
        nextPos += 10
      }
      el.style.transition = 'none'
      el.style.transform = `translate3d(0, -${startPos * 5}%, 0)`
      void el.offsetHeight
    }

    const effectiveTravel = Math.abs(nextPos - startPos)
    const durationMs = Math.round(380 + Math.min(effectiveTravel, 5) * 20) // 380..480ms
    const easing = overshoot ? ROLL_EASING_OVERSHOOT : ROLL_EASING
    posRef.current = nextPos
    el.style.transition = `transform ${durationMs}ms ${easing} ${delayMs}ms`
    el.style.transform = `translate3d(0, -${nextPos * 5}%, 0)`
  }, [digit, direction, animate, overshoot, delayMs])

  const handleTransitionEnd = () => {
    const el = stripRef.current
    if (!el) return
    if (posRef.current >= 10) {
      const normalized = posRef.current % 10
      posRef.current = normalized
      el.style.transition = 'none'
      el.style.transform = `translate3d(0, -${normalized * 5}%, 0)`
    }
  }

  return (
    <span className="daily-token-roll__window">
      <span
        ref={stripRef}
        className="daily-token-roll__strip"
        onTransitionEnd={handleTransitionEnd}
      >
        {CYCLIC_DIGIT_REEL.map((d, idx) => (
          <span className="daily-token-roll__digit" key={idx}>
            {d}
          </span>
        ))}
      </span>
    </span>
  )
}

interface RollingTokenNumberProps {
  value: string
  numericValue: number
  animate: boolean
  overshoot?: boolean
  className?: string
}

/**
 * 机械里程表风格数字滚轮：
 * - 屏幕阅读器与纯文本断言读取 `.daily-token-sr-only` 中的精确文本；
 * - 视觉层使用 20 格双循环数字盘，正常增长始终向前滚动、右起 20ms 微错峰。
 */
function RollingTokenNumber({
  value,
  numericValue,
  animate,
  overshoot = false,
  className,
}: RollingTokenNumberProps) {
  const prevNumericRef = useRef<number>(numericValue)
  const direction: 1 | -1 = numericValue < prevNumericRef.current ? -1 : 1
  useEffect(() => {
    prevNumericRef.current = numericValue
  }, [numericValue])

  const chars = useMemo(() => Array.from(value), [value])
  const digitIndices = useMemo(() => {
    const out: number[] = []
    chars.forEach((ch, idx) => {
      if (ch >= '0' && ch <= '9') out.push(idx)
    })
    return out
  }, [chars])
  const totalDigits = digitIndices.length

  return (
    <span className={`daily-token-roll${className ? ` ${className}` : ''}`}>
      <span className="daily-token-sr-only">{value}</span>
      <span className="daily-token-roll__visual" aria-hidden="true">
        {chars.map((ch, idx) => {
          const keyFromRight = chars.length - 1 - idx
          if (ch >= '0' && ch <= '9') {
            const digit = Number(ch)
            const orderInDigits = digitIndices.indexOf(idx)
            const delayMs = animate ? Math.max(0, (totalDigits - 1 - orderInDigits) * 20) : 0
            return (
              <CyclicDigitWheel
                key={`d-${keyFromRight}`}
                digit={digit}
                direction={direction}
                animate={animate}
                overshoot={overshoot}
                delayMs={delayMs}
              />
            )
          }
          const staticModifier =
            ch === '.'
              ? ' daily-token-roll__static--dot'
              : /[A-Za-z]/.test(ch)
                ? ' daily-token-roll__static--unit'
                : ''
          return (
            <span className={`daily-token-roll__static${staticModifier}`} key={`s-${keyFromRight}-${ch}`}>
              {ch}
            </span>
          )
        })}
      </span>
    </span>
  )
}

type FloatPhase = 'entering' | 'visible' | 'exiting'

interface BurstDeltaState {
  sessionId: number
  accumulated: number
  hitCount: number
  tier: TokenHeatTier
  phase: FloatPhase
  mergeTick: number
}

interface IgnitionState {
  seq: number
  tier: TokenHeatTier
  active: boolean
}

interface DailyTokenBadgeProps {
  agents?: Agent[]
  backendOnline?: boolean
  onOpenObservability?: () => void
}

export function DailyTokenBadge({
  agents,
  backendOnline = true,
  onOpenObservability,
}: DailyTokenBadgeProps) {
  const { t } = useI18n()
  const today = useDailyTokenStore((s) => s.today)
  const loading = useDailyTokenStore((s) => s.loading)
  const hydrated = useDailyTokenStore((s) => s.hydrated)
  const lastTickAt = useDailyTokenStore((s) => s.lastTickAt)
  const lastDeltaTokens = useDailyTokenStore((s) => s.lastDeltaTokens)
  const refreshToday = useDailyTokenStore((s) => s.refreshToday)

  const total = today?.total_tokens ?? 0

  const [isOpen, setIsOpen] = useState(false)
  const [ignition, setIgnition] = useState<IgnitionState>({ seq: 0, tier: 1, active: false })
  const [burstDelta, setBurstDelta] = useState<BurstDeltaState | null>(null)
  const [visualTotal, setVisualTotal] = useState<number>(total)
  const [rollReady, setRollReady] = useState(false)
  const [breakdownMode, setBreakdownMode] = useState<'models' | 'agents'>('models')
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number | undefined>(undefined)
  const [rankMaxHeight, setRankMaxHeight] = useState<number>(DEFAULT_RANK_MAX_HEIGHT)
  const [hasMoreBelow, setHasMoreBelow] = useState(false)

  const anchorRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const rankListRef = useRef<HTMLDivElement | null>(null)
  const fxCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const deltaFloatRef = useRef<HTMLSpanElement | null>(null)
  const flameWrapRef = useRef<HTMLSpanElement | null>(null)
  const fxEngineRef = useRef<GildedDustEngine | null>(null)

  const burstSessionRef = useRef(0)
  const lastBurstAtRef = useRef(0)
  const handledTickAtRef = useRef(0)
  const activeBurstRef = useRef<BurstDeltaState | null>(null)
  const latestTotalRef = useRef<number>(total)
  latestTotalRef.current = total

  const enterTimerRef = useRef<number | null>(null)
  const lingerTimerRef = useRef<number | null>(null)
  const exitTimerRef = useRef<number | null>(null)
  const impactTimerRef = useRef<number | null>(null)
  const shatterTimersRef = useRef<number[]>([])
  const ignitionTimerRef = useRef<number | null>(null)

  const clearBurstTimers = useCallback(() => {
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current)
      enterTimerRef.current = null
    }
    if (lingerTimerRef.current !== null) {
      window.clearTimeout(lingerTimerRef.current)
      lingerTimerRef.current = null
    }
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
    if (impactTimerRef.current !== null) {
      window.clearTimeout(impactTimerRef.current)
      impactTimerRef.current = null
    }
    if (shatterTimersRef.current.length > 0) {
      shatterTimersRef.current.forEach((id) => window.clearTimeout(id))
      shatterTimersRef.current = []
    }
  }, [])

  // 挂载局部流金碎尘 Canvas 引擎（静置时 0% CPU，卸载时彻底释放）
  useEffect(() => {
    const engine = new GildedDustEngine()
    engine.attach(fxCanvasRef.current)
    fxEngineRef.current = engine
    return () => {
      engine.dispose()
      fxEngineRef.current = null
    }
  }, [])

  // 首次就绪与后端恢复在线时自动水合今日快照
  useEffect(() => {
    if (!backendOnline) return
    void refreshToday()
  }, [backendOnline, refreshToday])

  // 首次水合稳定后再开启滚轮动画，避免应用启动瞬间从 0 狂转
  useEffect(() => {
    if (!hydrated || rollReady) return
    const raf = window.requestAnimationFrame(() => setRollReady(true))
    return () => window.cancelAnimationFrame(raf)
  }, [hydrated, rollReady])

  // 窗口切回前台时顺手校准（覆盖跨午夜或睡眠唤醒场景）
  useEffect(() => {
    const onFocus = () => {
      if (backendOnline) void refreshToday()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [backendOnline, refreshToday])

  // 合并累加时触发原地微弹（复用同一 DOM 节点，不重播入场淡入）；进入碎裂态时清理微弹类
  useLayoutEffect(() => {
    const el = deltaFloatRef.current
    if (!el) return
    if (burstDelta?.phase === 'exiting') {
      el.classList.remove('is-bump')
      return
    }
    const tick = burstDelta?.mergeTick ?? 0
    if (tick <= 0 || prefersReducedMotion()) return
    el.classList.remove('is-bump')
    void el.offsetWidth
    el.classList.add('is-bump')
  }, [burstDelta?.mergeTick, burstDelta?.phase])

  const fireIgnition = useCallback((sessionSeq: number, tier: TokenHeatTier, targetTotal: number) => {
    setVisualTotal(targetTotal)
    setIgnition({ seq: sessionSeq, tier, active: true })

    if (!prefersReducedMotion()) {
      const flameEl = flameWrapRef.current
      if (flameEl) {
        const fr = flameEl.getBoundingClientRect()
        if (fr.width > 0 && fr.height > 0) {
          fxEngineRef.current?.spawnIgnitionEmbers(
            { x: fr.left + fr.width * 0.5, y: fr.top + fr.height * 0.52 },
            tier,
          )
        }
      }
    }

    if (ignitionTimerRef.current !== null) window.clearTimeout(ignitionTimerRef.current)
    ignitionTimerRef.current = window.setTimeout(() => {
      ignitionTimerRef.current = null
      setIgnition((prev) => (prev.seq === sessionSeq ? { ...prev, active: false } : prev))
    }, IGNITION_DURATION_MS)
  }, [])

  // 「流金碎尘 · 磁吸焚炉」四节拍编排（必须声明在 total 同步 effect 之前，避免同次更新提前抢滚）：
  // 1) 350ms 并发窗口内原位蓄能微弹与分级升温（T1/T2/T3 + ×N）；
  // 2) 停留读清后右→左逐字剥离瓦解并向焰心迸发流金碎尘；
  // 3) 前锋金尘撞击焰心瞬间（或保底计时器到达时）点燃焰芯、扫流金边并同步滚动表盘数字。
  useEffect(() => {
    handledTickAtRef.current = lastTickAt
    if (!lastTickAt) {
      clearBurstTimers()
      if (ignitionTimerRef.current !== null) {
        window.clearTimeout(ignitionTimerRef.current)
        ignitionTimerRef.current = null
      }
      fxEngineRef.current?.clear()
      activeBurstRef.current = null
      lastBurstAtRef.current = 0
      setBurstDelta(null)
      setIgnition({ seq: 0, tier: 1, active: false })
      setVisualTotal(latestTotalRef.current)
      return
    }
    if (lastDeltaTokens <= 0) return

    const reduced = prefersReducedMotion()
    const now = Date.now()
    const prev = activeBurstRef.current
    const canMerge =
      prev !== null &&
      prev.phase !== 'exiting' &&
      now - lastBurstAtRef.current <= BURST_MERGE_WINDOW_MS

    lastBurstAtRef.current = now

    if (canMerge && prev) {
      const nextAccum = prev.accumulated + lastDeltaTokens
      const nextHits = prev.hitCount + 1
      const merged: BurstDeltaState = {
        ...prev,
        accumulated: nextAccum,
        hitCount: nextHits,
        tier: computeTokenHeatTier(nextAccum, nextHits),
        mergeTick: prev.mergeTick + 1,
      }
      activeBurstRef.current = merged
      setBurstDelta(merged)
      if (reduced) {
        setVisualTotal(latestTotalRef.current)
      }
    } else {
      // 上一波若尚未完成撞击入账时又开启新一波（无论正处停留期或碎裂期）：
      // 先把上一波对应基线结算到表盘，确保前后两波数值严格接续不丢账
      if (prev) {
        const baselineBeforeNew = Math.max(0, latestTotalRef.current - lastDeltaTokens)
        setVisualTotal(baselineBeforeNew)
      }
      clearBurstTimers()
      burstSessionRef.current += 1
      const nextSession = burstSessionRef.current
      const nextTier = computeTokenHeatTier(lastDeltaTokens, 1)
      const fresh: BurstDeltaState = {
        sessionId: nextSession,
        accumulated: lastDeltaTokens,
        hitCount: 1,
        tier: nextTier,
        phase: 'entering',
        mergeTick: 0,
      }
      activeBurstRef.current = fresh
      setBurstDelta(fresh)

      if (reduced) {
        setVisualTotal(latestTotalRef.current)
      }

      enterTimerRef.current = window.setTimeout(() => {
        enterTimerRef.current = null
        const cur = activeBurstRef.current
        if (cur && cur.sessionId === nextSession && cur.phase === 'entering') {
          const vis: BurstDeltaState = { ...cur, phase: 'visible' }
          activeBurstRef.current = vis
          setBurstDelta(vis)
        }
      }, DELTA_ENTER_MS)
    }

    // 重置本波最后一笔后的蓄能停留计时
    if (lingerTimerRef.current !== null) window.clearTimeout(lingerTimerRef.current)
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
    if (impactTimerRef.current !== null) {
      window.clearTimeout(impactTimerRef.current)
      impactTimerRef.current = null
    }

    const targetSession = activeBurstRef.current?.sessionId
    const lingerWaitMs = canMerge ? DELTA_LINGER_MS : DELTA_ENTER_MS + DELTA_LINGER_MS

    lingerTimerRef.current = window.setTimeout(() => {
      lingerTimerRef.current = null
      const cur = activeBurstRef.current
      if (!cur || cur.sessionId !== targetSession) return

      const exiting: BurstDeltaState = { ...cur, phase: 'exiting' }
      activeBurstRef.current = exiting
      setBurstDelta(exiting)

      let impactFired = false
      const fireImpactOnce = () => {
        if (impactFired || burstSessionRef.current !== cur.sessionId) return
        impactFired = true
        if (impactTimerRef.current !== null) {
          window.clearTimeout(impactTimerRef.current)
          impactTimerRef.current = null
        }
        fireIgnition(cur.sessionId, cur.tier, latestTotalRef.current)
      }

      const floatEl = deltaFloatRef.current
      const flameEl = flameWrapRef.current
      const charEls = floatEl
        ? Array.from(floatEl.querySelectorAll<HTMLElement>('.daily-token-delta-char'))
        : []
      const reversedChars = charEls.slice().reverse()
      const charCount = Math.max(reversedChars.length, 4)

      if (!reduced && reversedChars.length > 0 && flameEl) {
        const fr = flameEl.getBoundingClientRect()
        const charRects = reversedChars.map((el) => el.getBoundingClientRect())
        const hasLayout = fr.width > 0 && fr.height > 0 && charRects.some((r) => r.width > 0)
        if (hasLayout) {
          const targetPt = { x: fr.left + fr.width * 0.5, y: fr.top + fr.height * 0.52 }
          reversedChars.forEach((_, rIdx) => {
            const rect = charRects[rIdx]
            if (rect.width <= 0 && rect.height <= 0) return
            const tid = window.setTimeout(() => {
              fxEngineRef.current?.spawnCharDust(
                rect,
                targetPt,
                cur.tier,
                rIdx === 0,
                rIdx === 0 ? fireImpactOnce : undefined,
              )
            }, rIdx * CHAR_SHATTER_STAGGER_MS)
            shatterTimersRef.current.push(tid)
          })
        }
      }

      // 保底撞击触发：无动效模式即时触发；正常模式兜底后台标签页 rAF 降频或无 Canvas 场景
      impactTimerRef.current = window.setTimeout(() => {
        impactTimerRef.current = null
        fireImpactOnce()
      }, reduced ? 0 : IMPACT_FALLBACK_MS)

      const cleanupMs = reduced
        ? 180
        : charCount * CHAR_SHATTER_STAGGER_MS + CHAR_SHATTER_DURATION_MS + 45

      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null
        if (activeBurstRef.current?.sessionId === targetSession) {
          activeBurstRef.current = null
          setBurstDelta(null)
        }
      }, cleanupMs)
    }, lingerWaitMs)
  }, [lastTickAt, lastDeltaTokens, clearBurstTimers, fireIgnition])

  // 非蓄能态、降噪模式或跨午夜回落时，胶囊视觉读数与真实总量立即同步
  useEffect(() => {
    if (
      (activeBurstRef.current === null && lastTickAt === handledTickAtRef.current) ||
      prefersReducedMotion() ||
      total < visualTotal
    ) {
      setVisualTotal(total)
    }
  }, [total, visualTotal, lastTickAt])

  // Esc / 点击外部 / 焦点移出收起浮层（捕获阶段监听，避免被页面内 stopPropagation 吞掉）
  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false)
      }
    }
    const onOutsideDown = (e: Event) => {
      const target = e.target
      if (target instanceof Node && anchorRef.current && !anchorRef.current.contains(target)) {
        setIsOpen(false)
      }
    }
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget
      if (next instanceof Node && anchorRef.current && !anchorRef.current.contains(next)) {
        setIsOpen(false)
      }
    }
    const anchor = anchorRef.current
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onOutsideDown, true)
    document.addEventListener('touchstart', onOutsideDown, true)
    anchor?.addEventListener('focusout', onFocusOut)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onOutsideDown, true)
      document.removeEventListener('touchstart', onOutsideDown, true)
      anchor?.removeEventListener('focusout', onFocusOut)
    }
  }, [isOpen])

  useEffect(() => {
    return () => {
      clearBurstTimers()
      if (ignitionTimerRef.current !== null) window.clearTimeout(ignitionTimerRef.current)
    }
  }, [clearBurstTimers])

  const agentMap = useMemo(() => {
    const map: Record<string, Agent> = {}
    const list = agents && agents.length > 0 ? agents : (() => {
      try {
        return getAgentsLocal()
      } catch {
        return []
      }
    })()
    for (const a of list) {
      map[a.id] = a
    }
    return map
  }, [agents])

  const openFullObservability = () => {
    setIsOpen(false)
    if (onOpenObservability) {
      onOpenObservability()
      return
    }
    try {
      window.dispatchEvent(
        new CustomEvent('lry:open-settings', {
          detail: { tab: 'observability', subTab: 'tokens' },
        }),
      )
    } catch { /* ignore */ }
  }

  const calls = today?.call_count ?? 0
  const inputTokens = today?.input_tokens ?? 0
  const outputTokens = today?.output_tokens ?? 0
  const cacheRead = today?.cache_read ?? 0
  const cacheCreate = today?.cache_create ?? 0
  const hitPct = today ? Math.round(today.hit_ratio * 100) : 0

  const segTotal = Math.max(total, 1)
  const pctInput = (inputTokens / segTotal) * 100
  const pctOutput = (outputTokens / segTotal) * 100
  const pctCacheRead = (cacheRead / segTotal) * 100
  const pctCacheCreate = (cacheCreate / segTotal) * 100

  const allModels = today?.top_models ?? []
  const allAgents = today?.top_agents ?? []
  const displayValue = !hydrated && loading ? '…' : formatTokenCount(visualTotal)

  const deltaChars = useMemo(() => {
    if (!burstDelta) return []
    const text = `+${formatTokenCount(burstDelta.accumulated)}`
    return Array.from(text)
  }, [burstDelta?.accumulated])

  const isChargingHeat = Boolean(
    burstDelta && burstDelta.phase !== 'exiting' && burstDelta.tier >= 2,
  )
  const isIgniting = ignition.active
  const ignitionTier = ignition.tier

  const syncScrollFade = useCallback(() => {
    const el = rankListRef.current
    if (!el) {
      setHasMoreBelow(false)
      return
    }
    setHasMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 2)
  }, [])

  // 根据视口剩余高度动态约束整卡高度，并将排行榜高度对齐到完整行高（空间足够时完整展示 7 行，绝不半行截断）
  useLayoutEffect(() => {
    if (!isOpen) return

    const updateLayoutBounds = () => {
      const pop = popoverRef.current
      if (!pop || typeof window === 'undefined') return
      const popTop = pop.getBoundingClientRect().top
      const vh = window.innerHeight
      if (vh <= 0) return

      const availablePop = Math.max(200, Math.floor(vh - Math.max(0, popTop) - POPOVER_VIEWPORT_MARGIN))
      setPopoverMaxHeight(availablePop)

      const headerEl = pop.querySelector('.daily-token-pop__header') as HTMLElement | null
      const heroEl = pop.querySelector('.daily-token-pop__hero') as HTMLElement | null
      const gridEl = pop.querySelector('.daily-token-pop__grid') as HTMLElement | null
      const sectionEl = pop.querySelector('.daily-token-pop__section') as HTMLElement | null
      const sectionHeadEl = pop.querySelector('.daily-token-pop__section-head') as HTMLElement | null
      const ctaEl = pop.querySelector('.daily-token-pop__cta') as HTMLElement | null

      const measuredBase =
        (headerEl?.offsetHeight ?? 0) +
        (heroEl?.offsetHeight ?? 0) +
        (gridEl?.offsetHeight ?? 0) +
        (ctaEl?.offsetHeight ?? 0)

      // jsdom 无真实布局尺寸时保持默认 7 行上限
      if (measuredBase <= 0) {
        setRankMaxHeight(DEFAULT_RANK_MAX_HEIGHT)
        syncScrollFade()
        return
      }

      let sectionChrome = sectionHeadEl?.offsetHeight ?? 0
      if (sectionEl) {
        const cs = window.getComputedStyle(sectionEl)
        sectionChrome +=
          (Number.parseFloat(cs.paddingTop) || 0) +
          (Number.parseFloat(cs.paddingBottom) || 0) +
          (Number.parseFloat(cs.rowGap || cs.gap) || 0)
      }

      const remainingForRank = availablePop - measuredBase - Math.ceil(sectionChrome)
      const rowPitch = RANK_ROW_HEIGHT + RANK_ROW_GAP
      const fitRows = Math.floor((remainingForRank + RANK_ROW_GAP) / rowPitch)
      const visibleRows = Math.max(1, Math.min(RANK_MAX_VISIBLE_ROWS, fitRows))
      const snappedHeight =
        visibleRows * RANK_ROW_HEIGHT + Math.max(0, visibleRows - 1) * RANK_ROW_GAP
      setRankMaxHeight(snappedHeight)
    }

    updateLayoutBounds()
    window.addEventListener('resize', updateLayoutBounds)
    return () => window.removeEventListener('resize', updateLayoutBounds)
  }, [isOpen, breakdownMode, allModels.length, allAgents.length, total, syncScrollFade])

  // 切换标签时复位滚动位置并重新计算底部渐隐提示
  useLayoutEffect(() => {
    if (!isOpen) return
    if (rankListRef.current) {
      rankListRef.current.scrollTop = 0
    }
    syncScrollFade()
  }, [isOpen, breakdownMode, rankMaxHeight, allModels.length, allAgents.length, syncScrollFade])

  return (
    <div
      ref={anchorRef}
      className={`daily-token-anchor${isOpen ? ' is-open' : ''}`}
      data-no-drag
      data-tauri-drag-region={false}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* 局部透明流金碎尘画布（仅在打散吸入与余烬期间运转，静置 0% CPU） */}
      <canvas ref={fxCanvasRef} className="daily-token-fx-canvas" aria-hidden="true" />

      {/* 脱离文档流的左侧无框鎏金增量：蓄能分级升温 → 从右向左逐字剥离打散化尘吸入焰心 */}
      {burstDelta && (
        <span
          key={burstDelta.sessionId}
          ref={deltaFloatRef}
          className={`daily-token-delta-float is-${burstDelta.phase} tier-${burstDelta.tier}`}
          data-merge-tick={burstDelta.mergeTick}
          data-tier={burstDelta.tier}
          aria-hidden="true"
        >
          {deltaChars.map((ch, idx) => {
            const totalUnits = deltaChars.length + (burstDelta.hitCount >= 2 ? 1 : 0)
            const orderFromRight = totalUnits - 1 - idx
            const isShattering = burstDelta.phase === 'exiting'
            const jy = (((idx * 7) % 5) - 2) * 1.1
            const jy2 = (((idx * 11) % 7) - 3) * 1.4
            return (
              <span
                key={`${idx}-${ch}`}
                className={`daily-token-delta-char${ch === '+' ? ' daily-token-delta-float__plus' : ''}${isShattering ? ' is-shattering' : ''}`}
                style={
                  isShattering
                    ? ({
                        animationDelay: `${orderFromRight * CHAR_SHATTER_STAGGER_MS}ms`,
                        '--dtb-jy': `${jy.toFixed(1)}px`,
                        '--dtb-jy2': `${jy2.toFixed(1)}px`,
                      } as CSSProperties)
                    : undefined
                }
              >
                {ch}
              </span>
            )
          })}
          {burstDelta.hitCount >= 2 && (
            <span
              className={`daily-token-delta-char daily-token-delta-combo${burstDelta.phase === 'exiting' ? ' is-shattering' : ''}`}
              style={
                burstDelta.phase === 'exiting'
                  ? ({
                      animationDelay: '0ms',
                      '--dtb-jy': '-2px',
                      '--dtb-jy2': '-3.5px',
                    } as CSSProperties)
                  : undefined
              }
            >
              ×{burstDelta.hitCount}
            </span>
          )}
          <span className="daily-token-delta-underline" aria-hidden="true" />
        </span>
      )}

      <div className="daily-token-pill-wrap">
        {isIgniting && ignitionTier >= 2 && (
          <span
            key={`rim-${ignition.seq}`}
            className={`daily-token-pill__rim tier-${ignitionTier}`}
            aria-hidden="true"
          />
        )}
        <button
          type="button"
          className={`daily-token-pill${isChargingHeat ? ' is-charging' : ''}${isIgniting ? ` is-pulsing tier-${ignitionTier}` : ''}${total === 0 ? ' is-empty' : ''}${isOpen ? ' is-active' : ''}`}
          onClick={() => setIsOpen((v) => !v)}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          aria-label={t('tokenBadge.ariaLabel', { exact: formatTokenExact(total), calls })}
          title={t('tokenBadge.title')}
        >
          {isIgniting && (
            <span
              key={`sheen-${ignition.seq}`}
              className={`daily-token-pill__sheen tier-${ignitionTier}`}
              aria-hidden="true"
            />
          )}
          <span ref={flameWrapRef} className="daily-token-pill__flame-wrap" aria-hidden="true">
            <Flame size={12.5} strokeWidth={2} className="daily-token-pill__icon" />
          </span>
          <span className="daily-token-pill__prefix">{t('tokenBadge.prefix')}</span>
          <span className="daily-token-pill__value">
            <RollingTokenNumber
              value={displayValue}
              numericValue={visualTotal}
              animate={rollReady}
              overshoot={isIgniting && ignitionTier >= 2}
            />
          </span>
        </button>
      </div>

      {isOpen && (
        <div
          ref={popoverRef}
          className="daily-token-popover"
          style={popoverMaxHeight !== undefined ? { maxHeight: `${popoverMaxHeight}px` } : undefined}
          role="dialog"
          aria-label={t('tokenBadge.dialogAria')}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="daily-token-pop__header">
            <div className="daily-token-pop__title-group">
              <span className="daily-token-pop__title">{t('tokenBadge.headerTitle')}</span>
              <span className="daily-token-pop__date">{today?.date ?? t('tokenBadge.today')}</span>
            </div>
            <div className="daily-token-pop__header-actions">
              <button
                type="button"
                className="daily-token-pop__icon-btn"
                onClick={() => void refreshToday()}
                disabled={loading}
                title={t('tokenBadge.refreshTitle')}
                aria-label={t('tokenBadge.refreshAria')}
              >
                <RefreshCw size={12} className={loading ? 'daily-token-spin' : undefined} />
              </button>
            </div>
          </div>

          <div className="daily-token-pop__hero">
            <div className="daily-token-pop__hero-top">
              <div className="daily-token-pop__hero-num">
                <span className="daily-token-pop__big">
                  <RollingTokenNumber value={formatTokenCount(total)} numericValue={total} animate={rollReady} />
                </span>
                <span className="daily-token-pop__unit">tokens</span>
              </div>
              <span className="daily-token-pop__exact">{formatTokenExact(total)}</span>
            </div>
            <div className="daily-token-pop__hero-meta">
              <span>{t('tokenBadge.calls', { count: calls })}</span>
              {today && today.active_sessions > 0 && (
                <>
                  <span className="sep">·</span>
                  <span>{t('tokenBadge.sessions', { count: today.active_sessions })}</span>
                </>
              )}
            </div>

            {/* 精密刻度构成条 */}
            {total > 0 && (
              <div className="daily-token-pop__stackbar" aria-hidden="true">
                {pctInput > 0 && (
                  <span className="seg seg-input" style={{ width: `${Math.max(pctInput, 1.4)}%` }} />
                )}
                {pctOutput > 0 && (
                  <span className="seg seg-output" style={{ width: `${Math.max(pctOutput, 1.4)}%` }} />
                )}
                {pctCacheRead > 0 && (
                  <span className="seg seg-cache-read" style={{ width: `${Math.max(pctCacheRead, 1.4)}%` }} />
                )}
                {pctCacheCreate > 0 && (
                  <span className="seg seg-cache-create" style={{ width: `${Math.max(pctCacheCreate, 1.4)}%` }} />
                )}
              </div>
            )}
          </div>

          {/* 2×2 无框十字发丝线明细网格 */}
          <div className="daily-token-pop__grid">
            <div className={`daily-token-pop__cell${inputTokens === 0 ? ' is-zero' : ''}`}>
              <span className="daily-token-pop__cell-label">
                <i className="swatch dot-input" />
                {t('tokenBadge.uncachedInput')}
              </span>
              <span className="daily-token-pop__cell-val">{formatTokenCount(inputTokens)}</span>
            </div>
            <div className={`daily-token-pop__cell${outputTokens === 0 ? ' is-zero' : ''}`}>
              <span className="daily-token-pop__cell-label">
                <i className="swatch dot-output" />
                {t('tokenBadge.modelOutput')}
              </span>
              <span className="daily-token-pop__cell-val">{formatTokenCount(outputTokens)}</span>
            </div>
            <div className={`daily-token-pop__cell${cacheRead === 0 ? ' is-zero' : ''}`}>
              <span className="daily-token-pop__cell-label">
                <i className="swatch dot-cache-read" />
                {t('tokenBadge.cacheHit')}
              </span>
              <span className="daily-token-pop__cell-val">
                {formatTokenCount(cacheRead)}
                {cacheRead > 0 && <em className="daily-token-pop__hit-badge">{hitPct}%</em>}
              </span>
            </div>
            <div className={`daily-token-pop__cell${cacheCreate === 0 ? ' is-zero' : ''}`}>
              <span className="daily-token-pop__cell-label">
                <i className="swatch dot-cache-create" />
                {t('tokenBadge.cacheWrite')}
              </span>
              <span className="daily-token-pop__cell-val">{formatTokenCount(cacheCreate)}</span>
            </div>
          </div>

          {/* 完整今日分布（按模型 / 按角色切换；6 人局 / 多模型全部展示，超出高度平滑滚动） */}
          {(allModels.length > 0 || allAgents.length > 0) && (
            <div className="daily-token-pop__section">
              <div className="daily-token-pop__section-head">
                <span className="daily-token-pop__section-title">{t('tokenBadge.breakdownTitle')}</span>
                <div className="daily-token-pop__mini-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={breakdownMode === 'models'}
                    className={breakdownMode === 'models' ? 'active' : ''}
                    onClick={() => setBreakdownMode('models')}
                  >
                    {t('tokenBadge.byModel')}
                    {allModels.length > 0 && (
                      <span className="daily-token-pop__tab-count">{allModels.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={breakdownMode === 'agents'}
                    className={breakdownMode === 'agents' ? 'active' : ''}
                    onClick={() => setBreakdownMode('agents')}
                  >
                    {t('tokenBadge.byAgent')}
                    {allAgents.length > 0 && (
                      <span className="daily-token-pop__tab-count">{allAgents.length}</span>
                    )}
                  </button>
                </div>
              </div>

              <div className={`daily-token-pop__rank-wrap${hasMoreBelow ? ' has-more' : ''}`}>
                <div
                  ref={rankListRef}
                  className="daily-token-pop__rank"
                  style={{ maxHeight: `${rankMaxHeight}px` }}
                  onScroll={syncScrollFade}
                >
                  {breakdownMode === 'models'
                    ? allModels.map((item, idx) => {
                        const rawPct = total > 0 ? (item.total_tokens / total) * 100 : 0
                        const pctLabel = rawPct > 0 && rawPct < 1 ? '<1%' : `${Math.round(rawPct)}%`
                        const fillWidth = rawPct > 0 ? Math.max(rawPct, 1.5) : 0
                        const isMinor = idx > 0
                        return (
                          <div className="daily-token-pop__rank-row" key={item.model}>
                            <div className="daily-token-pop__rank-top">
                              <span
                                className={`daily-token-pop__rank-name is-mono${isMinor ? ' is-minor' : ''}`}
                                title={item.model}
                              >
                                {item.model}
                              </span>
                              <span className="daily-token-pop__rank-val">
                                {formatTokenCount(item.total_tokens)} <span>· {pctLabel}</span>
                              </span>
                            </div>
                            <div className="daily-token-pop__rank-track">
                              <span
                                className={`daily-token-pop__rank-fill${isMinor ? ' is-minor' : ''}`}
                                style={{ width: `${fillWidth}%` }}
                              />
                            </div>
                          </div>
                        )
                      })
                    : allAgents.map((item, idx) => {
                        const rawPct = total > 0 ? (item.total_tokens / total) * 100 : 0
                        const pctLabel = rawPct > 0 && rawPct < 1 ? '<1%' : `${Math.round(rawPct)}%`
                        const fillWidth = rawPct > 0 ? Math.max(rawPct, 1.5) : 0
                        const isMinor = idx > 0
                        const agent = agentMap[item.agent_id]
                        const label = agent?.name || item.agent_id
                        const avatarSrc = getAvatarSrc(agent)
                        const avatarFallback = getAvatarFallback(agent)
                        const isAcpBrand = Boolean(
                          avatarSrc &&
                            !agent?.avatar_url &&
                            (parseAcpAvatarEngine(agent?.avatar) || agent?.runtime?.type === 'acp'),
                        )
                        return (
                          <div className="daily-token-pop__rank-row is-agent" key={item.agent_id}>
                            <span className="daily-token-pop__rank-avatar" aria-hidden="true">
                              <AgentAvatar
                                name={label}
                                src={avatarSrc}
                                avatar={avatarFallback}
                                wrapperClassName="daily-token-pop__rank-avatar-wrap"
                                imageClassName={`daily-token-pop__rank-avatar-img${isAcpBrand ? ' is-acp-brand' : ''}`}
                                plainClassName="daily-token-pop__rank-avatar-fallback"
                              />
                            </span>
                            <div className="daily-token-pop__rank-main">
                              <div className="daily-token-pop__rank-top">
                                <span
                                  className={`daily-token-pop__rank-name${isMinor ? ' is-minor' : ''}`}
                                  title={label}
                                >
                                  {label}
                                </span>
                                <span className="daily-token-pop__rank-val">
                                  {formatTokenCount(item.total_tokens)} <span>· {pctLabel}</span>
                                </span>
                              </div>
                              <div className="daily-token-pop__rank-track">
                                <span
                                  className={`daily-token-pop__rank-fill${isMinor ? ' is-minor' : ''}`}
                                  style={{ width: `${fillWidth}%` }}
                                />
                              </div>
                            </div>
                          </div>
                        )
                      })}
                </div>
                <span className="daily-token-pop__rank-fade" aria-hidden="true" />
              </div>
            </div>
          )}

          {total === 0 && (
            <div className="daily-token-pop__empty">
              {t('tokenBadge.empty')}
            </div>
          )}

          <button
            type="button"
            className="daily-token-pop__cta"
            onClick={openFullObservability}
          >
            <span className="daily-token-pop__cta-lead">
              <Activity size={12.5} className="daily-token-pop__cta-icon" />
              {t('tokenBadge.openObservability')}
            </span>
            <ArrowUpRight size={12.5} className="daily-token-pop__cta-arrow" />
          </button>
        </div>
      )}
    </div>
  )
}

export default DailyTokenBadge
