/**
 * dailyTokenFx — DailyTokenBadge「流金碎尘 · 磁吸焚炉」轻量 Canvas 微粒引擎。
 *
 * 设计要点：
 * - 零外部依赖，仅作用于胶囊局部高 DPI 透明叠加层（pointer-events: none）
 * - 静置时 0% CPU：所有粒子/余烬/光环播完后自动停帧，不常驻 requestAnimationFrame
 * - 亮/暗双主题矿物古铜金专色盘：亮色宣纸底采用沉厚古铜/琥珀确保清晰锐利，暗色底叠加微发光
 * - 34px 顶栏安全高度约束：弧线曲率与余烬上升高度严格限制在顶栏视区内，不被窗口上沿生硬裁切
 * - 在 jsdom / 无 Canvas / prefers-reduced-motion 环境下零报错静默降级
 */

export type TokenHeatTier = 1 | 2 | 3

export interface Point2D {
  x: number
  y: number
}

export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

/** 按单波累计增量或并发连击次数划分为三档燃度：T1 轻燃 / T2 炽金 / T3 熔炉。 */
export function computeTokenHeatTier(accumulatedTokens: number, hitCount: number): TokenHeatTier {
  if (accumulatedTokens >= 100_000 || hitCount >= 3) return 3
  if (accumulatedTokens >= 35_000 || hitCount >= 2) return 2
  return 1
}

interface DustParticle {
  x: number
  y: number
  sx: number
  sy: number
  px: number
  py: number
  midX: number
  midY: number
  tx: number
  ty: number
  t: number
  dur: number
  r: number
  color: string
  trail: Point2D[]
  maxTrail: number
  isVanguard: boolean
  impacted: boolean
  onImpact?: () => void
}

interface EmberParticle {
  x: number
  y: number
  vx: number
  vy: number
  wobble: number
  r: number
  age: number
  life: number
  color: string
}

interface ImpactRing {
  x: number
  y: number
  age: number
  life: number
  maxR: number
  color: string
}

function isLightThemeActive(): boolean {
  try {
    return typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light'
  } catch {
    return false
  }
}

function getDustPalette(tier: TokenHeatTier, isLight: boolean): readonly string[] {
  if (isLight) {
    if (tier === 3) return ['#9a5b13', '#c96f14', '#e0861c', '#f5a623']
    if (tier === 2) return ['#8f6624', '#b47c22', '#cf9334']
    return ['#8f7040', '#a68550', '#b8945e']
  }
  if (tier === 3) return ['#e5b96b', '#f59e0b', '#ffcb6b', '#fff1cc']
  if (tier === 2) return ['#c4a77d', '#e5c287', '#f6d49b']
  return ['#b09670', '#c4a77d', '#dec49a']
}

export class GildedDustEngine {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private logicalWidth = 0
  private logicalHeight = 0
  private particles: DustParticle[] = []
  private embers: EmberParticle[] = []
  private rings: ImpactRing[] = []
  private rafId: number | null = null
  private lastFrameTs = 0
  private disposed = false

  attach(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas
    this.ctx = null
  }

  /** 仅在画布拥有真实布局尺寸且像素变化时惰性获取 2D 上下文并校准分辨率，静置与无布局环境零显存开销。 */
  syncSize(): DOMRect | null {
    const canvas = this.canvas
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    if (!this.ctx) {
      try {
        this.ctx = canvas.getContext('2d')
      } catch {
        this.ctx = null
      }
    }
    const ctx = this.ctx
    if (!ctx) return null
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2)
    const nextW = Math.max(1, Math.round(rect.width * dpr))
    const nextH = Math.max(1, Math.round(rect.height * dpr))
    if (canvas.width !== nextW || canvas.height !== nextH) {
      canvas.width = nextW
      canvas.height = nextH
    }
    this.logicalWidth = rect.width
    this.logicalHeight = rect.height
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    return rect
  }

  /**
   * 从单个解体字符的精确包围盒爆出流金碎尘：
   * 1) 前 24% 时长轻微向外散开，呈现真实“字符化尘”感；
   * 2) 后 76% 时长沿收束二次贝塞尔磁力弧线加速吸入火焰中心。
   */
  spawnCharDust(
    charRect: RectLike,
    targetClientPoint: Point2D,
    tier: TokenHeatTier,
    isVanguardChar: boolean,
    onImpact?: () => void,
  ): boolean {
    if (this.disposed) return false
    const canvasRect = this.syncSize()
    if (!canvasRect || !this.ctx) return false

    const isLight = isLightThemeActive()
    const palette = getDustPalette(tier, isLight)
    const txBase = targetClientPoint.x - canvasRect.left
    const tyBase = targetClientPoint.y - canvasRect.top
    const perChar = tier === 3 ? 6 : tier === 2 ? 4 : 2

    for (let i = 0; i < perChar; i++) {
      const sx = charRect.left - canvasRect.left + charRect.width * (0.2 + Math.random() * 0.65)
      const sy = charRect.top - canvasRect.top + charRect.height * (0.18 + Math.random() * 0.64)

      // 瞬间轻度外扩（严控在 34px 顶栏安全高度内）
      const spreadAngle = (Math.random() - 0.5) * 2.1
      const puffDist = (3.5 + Math.random() * 6.5) * (tier === 3 ? 1.12 : 0.88)
      const px = sx + Math.cos(spreadAngle) * puffDist * 0.45 - Math.random() * 2.5
      const py = Math.max(
        3,
        Math.min(this.logicalHeight - 3, sy + Math.sin(spreadAngle) * puffDist * 0.8),
      )

      const midX = px + (txBase - px) * (0.42 + Math.random() * 0.22)
      const arcSign = sy < tyBase ? -1 : 1
      const rawMidY = py + (tyBase - py) * 0.3 + arcSign * (4 + Math.random() * 7) + (Math.random() - 0.5) * 4
      const midY = Math.max(3, Math.min(this.logicalHeight - 3, rawMidY))

      this.particles.push({
        x: sx,
        y: sy,
        sx,
        sy,
        px,
        py,
        midX,
        midY,
        tx: txBase + (Math.random() - 0.5) * 2.4,
        ty: tyBase + (Math.random() - 0.5) * 2.4,
        t: 0,
        dur: 300 + Math.random() * 140,
        r: (tier === 3 ? 1.15 : 1.0) + Math.random() * (tier === 3 ? 1.1 : 0.85),
        color: palette[Math.floor(Math.random() * palette.length)],
        trail: [{ x: sx, y: sy }],
        maxTrail: 5,
        isVanguard: isVanguardChar && i === 0,
        impacted: false,
        onImpact,
      })
    }

    this.ensureLoop()
    return true
  }

  /** 前锋金尘撞击焰心瞬间：触发微光环 + 分级上升细余烬（严控上飘高度不撞顶栏边）。 */
  spawnIgnitionEmbers(targetClientPoint: Point2D, tier: TokenHeatTier): void {
    if (this.disposed) return
    const canvasRect = this.syncSize()
    if (!canvasRect || !this.ctx) return

    const isLight = isLightThemeActive()
    const palette = getDustPalette(tier, isLight)
    const tx = targetClientPoint.x - canvasRect.left
    const ty = targetClientPoint.y - canvasRect.top

    this.rings.push({
      x: tx,
      y: ty,
      age: 0,
      life: 300,
      maxR: tier === 3 ? 12 : tier === 2 ? 9 : 6.5,
      color: palette[palette.length - 1],
    })

    const emberCount = tier === 3 ? 5 : tier === 2 ? 2 : 0
    for (let i = 0; i < emberCount; i++) {
      this.embers.push({
        x: tx + (Math.random() - 0.5) * 5.5,
        y: ty - 1.5,
        vx: (Math.random() - 0.5) * 0.28,
        vy: -(0.22 + Math.random() * 0.26),
        wobble: Math.random() * Math.PI * 2,
        r: 0.95 + Math.random() * 0.95,
        age: 0,
        life: 500 + Math.random() * 280,
        color: palette[palette.length - 1],
      })
    }

    this.ensureLoop()
  }

  clear(): void {
    this.particles = []
    this.embers = []
    this.rings = []
    if (this.rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.ctx && this.logicalWidth > 0 && this.logicalHeight > 0) {
      this.ctx.clearRect(0, 0, this.logicalWidth, this.logicalHeight)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clear()
    this.canvas = null
    this.ctx = null
  }

  private ensureLoop(): void {
    if (this.disposed || this.rafId !== null || typeof window === 'undefined') return
    this.lastFrameTs = typeof performance !== 'undefined' ? performance.now() : Date.now()
    this.rafId = window.requestAnimationFrame(this.tick)
  }

  private tick = (now: number): void => {
    this.rafId = null
    if (this.disposed || !this.ctx) return

    const ctx = this.ctx
    const dt = Math.min(48, Math.max(1, now - this.lastFrameTs))
    this.lastFrameTs = now

    ctx.clearRect(0, 0, this.logicalWidth, this.logicalHeight)
    const isDark = !isLightThemeActive()

    // 1. 焰心撞击微光环
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const f = this.rings[i]
      f.age += dt
      const p = f.age / f.life
      if (p >= 1) {
        this.rings.splice(i, 1)
        continue
      }
      const ease = 1 - Math.pow(1 - p, 3)
      const rad = 1.8 + ease * f.maxR
      ctx.save()
      ctx.beginPath()
      ctx.arc(f.x, f.y, rad, 0, Math.PI * 2)
      ctx.strokeStyle = f.color
      ctx.globalAlpha = (1 - p) * (isDark ? 0.52 : 0.4)
      ctx.lineWidth = 1.3 * (1 - p * 0.5)
      ctx.stroke()
      ctx.restore()
    }

    // 2. 流金碎尘与微丝拖尾
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i]
      pt.t += dt / pt.dur

      if (!pt.impacted && pt.isVanguard && pt.t >= 0.84) {
        pt.impacted = true
        pt.onImpact?.()
      }
      if (pt.t >= 1) {
        this.particles.splice(i, 1)
        continue
      }

      let nx: number
      let ny: number
      if (pt.t < 0.24) {
        const u = pt.t / 0.24
        const easeOut = 1 - Math.pow(1 - u, 2)
        nx = pt.sx + (pt.px - pt.sx) * easeOut
        ny = pt.sy + (pt.py - pt.sy) * easeOut
      } else {
        const u = (pt.t - 0.24) / 0.76
        const easeIn = u * u * (0.45 + 0.55 * u)
        const inv = 1 - easeIn
        nx = inv * inv * pt.px + 2 * inv * easeIn * pt.midX + easeIn * easeIn * pt.tx
        ny = inv * inv * pt.py + 2 * inv * easeIn * pt.midY + easeIn * easeIn * pt.ty
      }

      pt.x = nx
      pt.y = ny
      pt.trail.push({ x: nx, y: ny })
      if (pt.trail.length > pt.maxTrail) pt.trail.shift()

      const fadeIn = Math.min(1, pt.t / 0.12)
      const fadeOut = pt.t > 0.84 ? Math.max(0, 1 - (pt.t - 0.84) / 0.16) : 1
      const alpha = fadeIn * fadeOut * (isDark ? 0.96 : 0.88)

      ctx.save()
      if (isDark) ctx.globalCompositeOperation = 'lighter'

      if (pt.trail.length >= 2) {
        for (let j = 1; j < pt.trail.length; j++) {
          const frac = j / pt.trail.length
          ctx.beginPath()
          ctx.moveTo(pt.trail[j - 1].x, pt.trail[j - 1].y)
          ctx.lineTo(pt.trail[j].x, pt.trail[j].y)
          ctx.strokeStyle = pt.color
          ctx.globalAlpha = alpha * frac * 0.52
          ctx.lineWidth = Math.max(0.5, pt.r * frac)
          ctx.lineCap = 'round'
          ctx.stroke()
        }
      }

      ctx.beginPath()
      ctx.arc(pt.x, pt.y, pt.r * (0.75 + 0.35 * (1 - pt.t)), 0, Math.PI * 2)
      ctx.fillStyle = pt.color
      ctx.globalAlpha = alpha
      ctx.fill()
      ctx.restore()
    }

    // 3. 焰尖轻升余烬（柔和衰减在顶栏上缘之前）
    for (let i = this.embers.length - 1; i >= 0; i--) {
      const em = this.embers[i]
      em.age += dt
      const p = em.age / em.life
      if (p >= 1) {
        this.embers.splice(i, 1)
        continue
      }
      const step = dt / 16.6
      em.wobble += 0.12 * step
      em.x += (em.vx + Math.sin(em.wobble) * 0.12) * step
      em.y = Math.max(2, em.y + em.vy * step)
      em.vy *= 0.985

      const alpha = (p < 0.18 ? p / 0.18 : 1 - (p - 0.18) / 0.82) * (isDark ? 0.94 : 0.82)
      ctx.save()
      if (isDark) ctx.globalCompositeOperation = 'lighter'
      ctx.beginPath()
      ctx.arc(em.x, em.y, em.r * (1 - p * 0.45), 0, Math.PI * 2)
      ctx.fillStyle = em.color
      ctx.globalAlpha = Math.max(0, alpha)
      ctx.fill()
      ctx.restore()
    }

    if (this.particles.length > 0 || this.embers.length > 0 || this.rings.length > 0) {
      this.rafId = window.requestAnimationFrame(this.tick)
    }
  }
}
