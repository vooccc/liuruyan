/**
 * 共创画布状态仓库（Zustand + Immer）—— V1.1 稳定性升级版。
 *
 * 按 scopeKey 严格隔离（单聊 sessionId / 议事厅 sessionId 或 scene::id），支持：
 * - 多类型产出物（gallery / html / web / markdown）
 * - 严格按原始对话消息顺序构建版本栈（v1 → v2 → v3），以稳定 `activeVersionId`
 *   保持当前选中状态，向上加载更早历史消息绝不倒置版本顺序或抢占画布焦点
 * - 历史会话静默水合 vs 实时流式新产出自动弹出（每个 versionId 仅自动弹出一次）
 * - 结构化画布引用（CanvasQuoteRef）：同时支撑简洁 UI 引用胶囊、唯一文本标识与后端资产解析
 */

import { setAutoFreeze } from 'immer'
import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'

setAutoFreeze(false)

export type CanvasArtifactKind = 'gallery' | 'html' | 'web' | 'markdown'
export type CanvasViewport = 'desktop' | 'tablet' | 'mobile' | 'card'
export type CanvasSourceRoot = 'outputs' | 'workspace' | 'virtual_workspace'

export interface CanvasGalleryImage {
  id: string
  src: string
  rawUrl?: string
  localPath?: string
  assetPath?: string
  sourceRoot?: CanvasSourceRoot
  sourceRelPath?: string
  sourceBinding?: string
  snapshotBlob?: string
  title?: string
  caption?: string
}

export interface CanvasArtifactVersion {
  versionId: string
  versionNumber: number
  createdAt: number
  sourceMessageId?: string
  agentId?: string | null
  agentName?: string
  agentAvatar?: string
  summary?: string
  viewport?: CanvasViewport
  // gallery
  images?: CanvasGalleryImage[]
  // html / svg / markdown
  format?: 'html' | 'svg'
  content?: string
  filePath?: string
  sourceRoot?: CanvasSourceRoot
  sourceRelPath?: string
  sourceBinding?: string
  snapshotId?: string
  snapshotEntry?: string
  snapshotWarnings?: string[]
  previewUrl?: string
  // web
  url?: string
  isLocalhost?: boolean
  isDevPort?: boolean
}

export interface CanvasArtifact {
  id: string
  kind: CanvasArtifactKind
  title: string
  versions: CanvasArtifactVersion[]
  /** 稳定选中版本标识（避免历史消息前插导致数组下标漂移） */
  activeVersionId: string | null
  /** 与 activeVersionId 同步维护的当前数组下标（便于渲染层与旧调用方直接索引） */
  activeVersionIndex: number
  updatedAt: number
  sourceOrigin: 'tool' | 'markdown' | 'manual'
}

export interface CanvasArtifactUpsertInput {
  id: string
  kind: CanvasArtifactKind
  title: string
  sourceOrigin: 'tool' | 'markdown' | 'manual'
  version: Omit<CanvasArtifactVersion, 'versionNumber'>
}

/** 结构化画布引用载荷：唯一定位作品、版本、作者、消息与具体卡片/路由 */
export interface CanvasQuoteRef {
  artifactId: string
  logicalId: string
  versionId: string
  versionNumber: number
  kind: CanvasArtifactKind
  title: string
  producerId?: string | null
  producerName?: string
  sourceMessageId?: string
  imageId?: string
  imageIndex?: number
  imageCount?: number
  imageTitle?: string
  imageSrc?: string
  assetPath?: string
  filePath?: string
  sourceRoot?: CanvasSourceRoot
  sourceRelPath?: string
  sourceBinding?: string
  snapshotId?: string
  snapshotEntry?: string
  snapshotBlob?: string
  url?: string
  viewport?: CanvasViewport
}

export interface CanvasComposerQuote {
  key: string
  displayLabel: string
  text: string
  ref: CanvasQuoteRef
}

export interface PendingCanvasQuote {
  nonce: number
  scopeKey: string
  text: string
  displayLabel: string
  ref?: CanvasQuoteRef
}

export interface CanvasScopeState {
  open: boolean
  artifacts: CanvasArtifact[]
  activeArtifactId: string | null
  galleryActiveIndexByArtifact: Record<string, number>
  autoOpenedVersionIds: string[]
  lastSyncSignature: string
  /** 已在标签栏关闭（隐藏）的产物 ID 列表（历史产物不删除，可随时重开） */
  closedArtifactIds: string[]
  /** 挂在输入框上方的结构化引用胶囊列表（单聊 / 议事厅发送后自动清空） */
  composerQuotes: CanvasComposerQuote[]
}

export interface CanvasStoreState {
  scopes: Record<string, CanvasScopeState>
  pendingQuote: PendingCanvasQuote | null
  quoteNonceSeq: number

  openCanvas: (
    scopeKey: string,
    artifactId?: string | null,
    opts?: { galleryIndex?: number; versionIndex?: number; versionId?: string },
  ) => void
  closeCanvas: (scopeKey: string) => void
  toggleCanvas: (scopeKey: string) => void
  selectArtifact: (scopeKey: string, artifactId: string) => void
  closeArtifactTab: (scopeKey: string, artifactId: string) => void
  reopenArtifactTab: (scopeKey: string, artifactId: string) => void
  selectVersion: (scopeKey: string, artifactId: string, versionIndex: number) => void
  setGalleryActiveIndex: (scopeKey: string, artifactId: string, index: number) => void
  setVersionPreviewUrl: (
    scopeKey: string,
    artifactId: string,
    versionId: string,
    previewUrl: string,
  ) => void
  upsertArtifact: (
    scopeKey: string,
    input: CanvasArtifactUpsertInput,
    opts?: { open?: boolean; focus?: boolean; galleryIndex?: number },
  ) => void
  syncExtractedArtifacts: (
    scopeKey: string,
    items: CanvasArtifactUpsertInput[],
    opts?: { autoOpenNewLive?: boolean; signature?: string },
  ) => void
  updateWebArtifactUrl: (scopeKey: string, artifactId: string, url: string) => void
  removeArtifact: (scopeKey: string, artifactId: string) => void
  rekeyScope: (oldScopeKey: string, newScopeKey: string) => void
  requestComposerQuote: (
    scopeKey: string,
    textOrPayload:
      | string
      | {
          text: string
          displayLabel: string
          ref: CanvasQuoteRef
        },
  ) => void
  consumeComposerQuote: (scopeKey: string, nonce: number) => void
  removeComposerQuoteChip: (scopeKey: string, key: string) => void
  clearComposerQuoteChips: (scopeKey: string) => void
}

function createEmptyScope(): CanvasScopeState {
  return {
    open: false,
    artifacts: [],
    activeArtifactId: null,
    galleryActiveIndexByArtifact: {},
    autoOpenedVersionIds: [],
    lastSyncSignature: '',
    closedArtifactIds: [],
    composerQuotes: [],
  }
}

function ensureScope(draft: CanvasStoreState, scopeKey: string): CanvasScopeState {
  if (!draft.scopes[scopeKey]) {
    draft.scopes[scopeKey] = createEmptyScope()
  }
  return draft.scopes[scopeKey]
}

function clampIndex(idx: number, length: number): number {
  if (length <= 0) return 0
  return Math.max(0, Math.min(length - 1, idx))
}

function syncActiveVersionSelection(artifact: CanvasArtifact, preferredVersionId?: string | null): void {
  if (artifact.versions.length === 0) {
    artifact.activeVersionId = null
    artifact.activeVersionIndex = 0
    return
  }
  const targetId = preferredVersionId ?? artifact.activeVersionId
  if (targetId) {
    const idx = artifact.versions.findIndex((v) => v.versionId === targetId)
    if (idx >= 0) {
      artifact.activeVersionId = targetId
      artifact.activeVersionIndex = idx
      return
    }
  }
  const clamped = clampIndex(artifact.activeVersionIndex, artifact.versions.length)
  artifact.activeVersionIndex = clamped
  artifact.activeVersionId = artifact.versions[clamped].versionId
}

function mergeVersionPreservingSafeRuntime(
  prev: CanvasArtifactVersion | undefined,
  incoming: Omit<CanvasArtifactVersion, 'versionNumber'>,
  versionNumber: number,
): CanvasArtifactVersion {
  if (!prev) {
    return {
      ...incoming,
      versionNumber,
    }
  }
  const contentChanged =
    (prev.content ?? '') !== (incoming.content ?? '') ||
    (prev.filePath ?? '') !== (incoming.filePath ?? '') ||
    (prev.sourceRoot ?? '') !== (incoming.sourceRoot ?? '') ||
    (prev.sourceRelPath ?? '') !== (incoming.sourceRelPath ?? '') ||
    (prev.sourceBinding ?? '') !== (incoming.sourceBinding ?? '') ||
    (prev.snapshotId ?? '') !== (incoming.snapshotId ?? '') ||
    (prev.format ?? '') !== (incoming.format ?? '')

  // 仅当内容/文件/快照未发生变更时，沿用前端刷新过的有效 previewUrl
  const effectivePreviewUrl =
    incoming.previewUrl || (!contentChanged ? prev.previewUrl : undefined)

  return {
    ...prev,
    ...incoming,
    versionNumber,
    previewUrl: effectivePreviewUrl,
  }
}

function upsertIntoScope(
  scope: CanvasScopeState,
  input: CanvasArtifactUpsertInput,
): { artifact: CanvasArtifact; isNewVersion: boolean; versionIndex: number } {
  let existing = scope.artifacts.find((item) => item.id === input.id)
  if (!existing) {
    const firstVersion: CanvasArtifactVersion = {
      ...input.version,
      versionNumber: 1,
    }
    existing = {
      id: input.id,
      kind: input.kind,
      title: input.title,
      versions: [firstVersion],
      activeVersionId: firstVersion.versionId,
      activeVersionIndex: 0,
      updatedAt: firstVersion.createdAt || Date.now(),
      sourceOrigin: input.sourceOrigin,
    }
    scope.artifacts.push(existing)
    return { artifact: existing, isNewVersion: true, versionIndex: 0 }
  }

  const existingVerIdx = existing.versions.findIndex(
    (v) => v.versionId === input.version.versionId,
  )
  if (existingVerIdx >= 0) {
    const prev = existing.versions[existingVerIdx]
    existing.versions[existingVerIdx] = mergeVersionPreservingSafeRuntime(
      prev,
      input.version,
      prev.versionNumber,
    )
    if (input.title) existing.title = input.title
    syncActiveVersionSelection(existing)
    return { artifact: existing, isNewVersion: false, versionIndex: existingVerIdx }
  }

  const nextVerNum = existing.versions.length + 1
  const nextVersion: CanvasArtifactVersion = {
    ...input.version,
    versionNumber: nextVerNum,
  }
  existing.versions.push(nextVersion)
  existing.activeVersionIndex = existing.versions.length - 1
  existing.activeVersionId = nextVersion.versionId
  existing.updatedAt = nextVersion.createdAt || Date.now()
  if (input.title) existing.title = input.title
  return {
    artifact: existing,
    isNewVersion: true,
    versionIndex: existing.versions.length - 1,
  }
}

export function buildStructuredCanvasQuote(ref: CanvasQuoteRef): CanvasComposerQuote {
  const parts: string[] = [ref.title]
  if (ref.producerName) parts.push(ref.producerName)
  parts.push(`v${ref.versionNumber}`)
  if (ref.kind === 'gallery' && typeof ref.imageIndex === 'number') {
    const cardLabel =
      typeof ref.imageCount === 'number' && ref.imageCount > 1
        ? `第 ${ref.imageIndex + 1}/${ref.imageCount} 张`
        : `第 ${ref.imageIndex + 1} 张`
    parts.push(cardLabel)
  } else if (ref.kind === 'web' && ref.url) {
    try {
      const parsed = new URL(ref.url)
      parts.push(parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : parsed.host)
    } catch {
      parts.push(ref.url.slice(0, 36))
    }
  }
  const displayLabel = parts.join(' · ')

  const idTokens: string[] = [`id:${ref.logicalId}`, `ver:${ref.versionId}`]
  if (ref.producerId) idTokens.push(`by:${ref.producerId}`)
  if (ref.imageId) idTokens.push(`card:${ref.imageId}`)
  const pathHint = ref.filePath || ref.assetPath || (ref.kind === 'web' ? ref.url : undefined)
  const pathSegment = pathHint ? ` [${pathHint}]` : ''
  const vpSegment = ref.viewport && ref.viewport !== 'desktop' ? ` (${ref.viewport})` : ''

  const text = `[画布引用 · 《${ref.title}》${ref.producerName ? ` · ${ref.producerName}` : ''} · v${ref.versionNumber}${
    ref.kind === 'gallery' && typeof ref.imageIndex === 'number'
      ? ` · 第 ${ref.imageIndex + 1} 张${ref.imageTitle ? `(${ref.imageTitle})` : ''}`
      : ''
  } (${idTokens.join(' / ')})${pathSegment}${vpSegment}] `

  const key = `${ref.artifactId}::${ref.versionId}::${ref.imageId ?? ''}`
  return { key, displayLabel, text, ref }
}

export const EMPTY_CANVAS_SCOPE: CanvasScopeState = Object.freeze({
  open: false,
  artifacts: [],
  activeArtifactId: null,
  galleryActiveIndexByArtifact: {},
  autoOpenedVersionIds: [],
  lastSyncSignature: '',
  closedArtifactIds: [],
  composerQuotes: [],
})

export const useCanvasStore = create<CanvasStoreState>()(
  immer((set) => ({
    scopes: {},
    pendingQuote: null,
    quoteNonceSeq: 0,

    openCanvas: (scopeKey, artifactId, opts) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        scope.open = true
        if (artifactId) {
          const found = scope.artifacts.find((a) => a.id === artifactId)
          if (found) {
            scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== found.id)
            scope.activeArtifactId = found.id
            if (opts?.versionId) {
              syncActiveVersionSelection(found, opts.versionId)
            } else if (typeof opts?.versionIndex === 'number') {
              const idx = clampIndex(opts.versionIndex, found.versions.length)
              found.activeVersionIndex = idx
              found.activeVersionId = found.versions[idx]?.versionId ?? null
            }
            if (typeof opts?.galleryIndex === 'number') {
              const ver = found.versions[found.activeVersionIndex]
              const count = ver?.images?.length ?? 0
              scope.galleryActiveIndexByArtifact[found.id] = clampIndex(opts.galleryIndex, count)
            }
          }
        } else {
          const openArtifacts = scope.artifacts.filter((a) => !scope.closedArtifactIds.includes(a.id))
          if (!scope.activeArtifactId || !openArtifacts.some((a) => a.id === scope.activeArtifactId)) {
            if (openArtifacts.length > 0) {
              scope.activeArtifactId = openArtifacts[openArtifacts.length - 1].id
            } else if (scope.artifacts.length > 0) {
              // 若全部标签都曾被关闭，重新打开画布时默认拉起最新一项
              const latest = scope.artifacts[scope.artifacts.length - 1]
              scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== latest.id)
              scope.activeArtifactId = latest.id
            }
          }
        }
      })
    },

    closeCanvas: (scopeKey) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        scope.open = false
      })
    },

    toggleCanvas: (scopeKey) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        scope.open = !scope.open
        if (scope.open) {
          const openArtifacts = scope.artifacts.filter((a) => !scope.closedArtifactIds.includes(a.id))
          if (openArtifacts.length > 0) {
            if (!scope.activeArtifactId || !openArtifacts.some((a) => a.id === scope.activeArtifactId)) {
              scope.activeArtifactId = openArtifacts[openArtifacts.length - 1].id
            }
          } else if (scope.artifacts.length > 0) {
            const latest = scope.artifacts[scope.artifacts.length - 1]
            scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== latest.id)
            scope.activeArtifactId = latest.id
          }
        }
      })
    },

    selectArtifact: (scopeKey, artifactId) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        if (scope.artifacts.some((a) => a.id === artifactId)) {
          scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== artifactId)
          scope.activeArtifactId = artifactId
        }
      })
    },

    closeArtifactTab: (scopeKey, artifactId) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const target = scope.artifacts.find((a) => a.id === artifactId)
        if (!target) return

        const openBefore = scope.artifacts.filter((a) => !scope.closedArtifactIds.includes(a.id))
        const closingIdx = openBefore.findIndex((a) => a.id === artifactId)

        if (target.sourceOrigin === 'manual') {
          scope.artifacts = scope.artifacts.filter((a) => a.id !== artifactId)
          delete scope.galleryActiveIndexByArtifact[artifactId]
          scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== artifactId)
        } else if (!scope.closedArtifactIds.includes(artifactId)) {
          scope.closedArtifactIds.push(artifactId)
        }

        const openAfter = scope.artifacts.filter((a) => !scope.closedArtifactIds.includes(a.id))
        if (openAfter.length === 0) {
          scope.activeArtifactId = null
          scope.open = false
          return
        }

        if (scope.activeArtifactId === artifactId || !openAfter.some((a) => a.id === scope.activeArtifactId)) {
          const fallbackIdx = Math.min(Math.max(0, closingIdx), openAfter.length - 1)
          scope.activeArtifactId = openAfter[fallbackIdx].id
        }
      })
    },

    reopenArtifactTab: (scopeKey, artifactId) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        if (!scope.artifacts.some((a) => a.id === artifactId)) return
        scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== artifactId)
        scope.activeArtifactId = artifactId
        scope.open = true
      })
    },

    selectVersion: (scopeKey, artifactId, versionIndex) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const target = scope.artifacts.find((a) => a.id === artifactId)
        if (!target) return
        const idx = clampIndex(versionIndex, target.versions.length)
        target.activeVersionIndex = idx
        target.activeVersionId = target.versions[idx]?.versionId ?? null
        const activeVer = target.versions[idx]
        if (target.kind === 'gallery' && activeVer?.images) {
          const curIdx = scope.galleryActiveIndexByArtifact[artifactId] ?? 0
          scope.galleryActiveIndexByArtifact[artifactId] = clampIndex(curIdx, activeVer.images.length)
        }
      })
    },

    setGalleryActiveIndex: (scopeKey, artifactId, index) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const target = scope.artifacts.find((a) => a.id === artifactId)
        const count = target?.versions[target.activeVersionIndex]?.images?.length ?? 0
        scope.galleryActiveIndexByArtifact[artifactId] = clampIndex(index, count)
      })
    },

    setVersionPreviewUrl: (scopeKey, artifactId, versionId, previewUrl) => {
      if (!scopeKey || !artifactId || !versionId || !previewUrl) return
      set((draft) => {
        const scope = draft.scopes[scopeKey]
        if (!scope) return
        const target = scope.artifacts.find((a) => a.id === artifactId)
        const ver = target?.versions.find((v) => v.versionId === versionId)
        if (ver) {
          ver.previewUrl = previewUrl
        }
      })
    },

    upsertArtifact: (scopeKey, input, opts) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const { artifact, versionIndex } = upsertIntoScope(scope, input)
        scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== artifact.id)
        if (opts?.focus !== false) {
          scope.activeArtifactId = artifact.id
          artifact.activeVersionIndex = versionIndex
          artifact.activeVersionId = artifact.versions[versionIndex]?.versionId ?? null
        }
        if (typeof opts?.galleryIndex === 'number') {
          const count = artifact.versions[artifact.activeVersionIndex]?.images?.length ?? 0
          scope.galleryActiveIndexByArtifact[artifact.id] = clampIndex(opts.galleryIndex, count)
        }
        if (opts?.open) {
          scope.open = true
        }
      })
    },

    syncExtractedArtifacts: (scopeKey, items, opts) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const signature = opts?.signature ?? ''
        if (signature && scope.lastSyncSignature === signature) {
          return
        }
        scope.lastSyncSignature = signature

        const prevArtifactsById = new Map<string, CanvasArtifact>()
        const prevVersionMapByArtifact = new Map<string, Map<string, CanvasArtifactVersion>>()
        const prevKnownVersionIds = new Set<string>(scope.autoOpenedVersionIds)
        for (const art of scope.artifacts) {
          prevArtifactsById.set(art.id, art)
          const vMap = new Map<string, CanvasArtifactVersion>()
          for (const v of art.versions) {
            vMap.set(v.versionId, v)
            prevKnownVersionIds.add(v.versionId)
          }
          prevVersionMapByArtifact.set(art.id, vMap)
        }

        // 计算此前已知版本在当前有序消息流中的最靠后下标：
        // 只有严格出现在该位置之后（idx > lastPreviouslyKnownIndex）的新工具版本才是真正新生成的尾部产出；
        // 出现在其之前的未见版本属于向上翻页前插的旧历史，即便此时正在生成回答也不得抢占焦点。
        let lastPreviouslyKnownIndex = -1
        for (let i = 0; i < items.length; i += 1) {
          if (prevKnownVersionIds.has(items[i].version.versionId)) {
            lastPreviouslyKnownIndex = i
          }
        }

        // 按原始消息出现顺序聚合，彻底杜绝前插历史消息导致版本倒序
        const groupedOrder: string[] = []
        const groupedItems = new Map<string, CanvasArtifactUpsertInput[]>()
        for (const item of items) {
          if (!groupedItems.has(item.id)) {
            groupedOrder.push(item.id)
            groupedItems.set(item.id, [])
          }
          groupedItems.get(item.id)!.push(item)
        }

        const rebuiltExtracted: CanvasArtifact[] = []

        for (const artifactId of groupedOrder) {
          const group = groupedItems.get(artifactId)!
          const prevArt = prevArtifactsById.get(artifactId)
          const prevVMap = prevVersionMapByArtifact.get(artifactId)
          const prevActiveVersionId =
            prevArt?.activeVersionId ??
            prevArt?.versions[prevArt.activeVersionIndex]?.versionId ??
            null

          // 同一 artifact 内按消息顺序去重（若重复 versionId 以最新条目覆盖）
          const orderedVersionIds: string[] = []
          const latestInputByVerId = new Map<string, CanvasArtifactUpsertInput>()
          for (const entry of group) {
            const vid = entry.version.versionId
            if (!latestInputByVerId.has(vid)) {
              orderedVersionIds.push(vid)
            }
            latestInputByVerId.set(vid, entry)
          }

          const versions: CanvasArtifactVersion[] = orderedVersionIds.map((vid, idx) => {
            const entry = latestInputByVerId.get(vid)!
            const prevVer = prevVMap?.get(vid)
            return mergeVersionPreservingSafeRuntime(prevVer, entry.version, idx + 1)
          })

          const lastEntry = group[group.length - 1]
          const lastVersion = versions[versions.length - 1]
          const nextArt: CanvasArtifact = {
            id: artifactId,
            kind: lastEntry.kind,
            title: lastEntry.title || prevArt?.title || '',
            versions,
            activeVersionId: prevActiveVersionId ?? lastVersion.versionId,
            activeVersionIndex: Math.max(0, versions.length - 1),
            updatedAt: lastVersion?.createdAt || prevArt?.updatedAt || Date.now(),
            sourceOrigin: lastEntry.sourceOrigin,
          }

          // 关键不变量：先严格保持此前选中的 activeVersionId，避免任何重排/前插篡改当前视图
          syncActiveVersionSelection(nextArt, prevActiveVersionId ?? lastVersion.versionId)

          if (nextArt.kind === 'gallery') {
            const activeVer = nextArt.versions[nextArt.activeVersionIndex]
            const imgCount = activeVer?.images?.length ?? 0
            if (scope.galleryActiveIndexByArtifact[artifactId] !== undefined) {
              scope.galleryActiveIndexByArtifact[artifactId] = clampIndex(
                scope.galleryActiveIndexByArtifact[artifactId],
                imgCount,
              )
            }
          }

          rebuiltExtracted.push(nextArt)
        }

        // 保留用户手动打开的 manual 产出物（例如手动输入 URL 或点代码块预览）
        const manualArtifacts = scope.artifacts.filter(
          (art) => art.sourceOrigin === 'manual' && !groupedItems.has(art.id),
        )
        scope.artifacts = [...rebuiltExtracted, ...manualArtifacts]

        // 保持当前活跃 artifact 不漂移；仅当原活跃项不存在时才回退至最新项
        if (
          scope.activeArtifactId &&
          !scope.artifacts.some((a) => a.id === scope.activeArtifactId)
        ) {
          scope.activeArtifactId =
            scope.artifacts.length > 0 ? scope.artifacts[scope.artifacts.length - 1].id : null
        } else if (!scope.activeArtifactId && scope.artifacts.length > 0) {
          scope.activeArtifactId = scope.artifacts[scope.artifacts.length - 1].id
        }

        // 无论是否实时流，都将本次出现的全部工具版本登记进已见集合（前插旧历史也不会在后续误触发自动弹出）
        const nextSeenSet = new Set(scope.autoOpenedVersionIds)
        for (const art of scope.artifacts) {
          if (art.sourceOrigin !== 'tool') continue
          for (const ver of art.versions) {
            nextSeenSet.add(ver.versionId)
          }
        }
        scope.autoOpenedVersionIds = Array.from(nextSeenSet)

        if (!opts?.autoOpenNewLive) {
          return
        }

        // 严格按原始消息时间顺序（而非按 artifact 分组顺序）挑选最后一个新到达的尾部工具版本：
        // 例如同批到达 A1 → B1 → A2，最新到达的是 A2 而非分组末尾的 B1；
        // 生成期间向上翻页前插 [old, recent] 时 old 下标小于 recent，绝不抢占焦点。
        let latestToAutoOpen: { artifactId: string; versionId: string } | null = null
        for (let i = Math.max(0, lastPreviouslyKnownIndex + 1); i < items.length; i += 1) {
          const entry = items[i]
          if (entry.sourceOrigin !== 'tool') continue
          if (prevKnownVersionIds.has(entry.version.versionId)) continue
          latestToAutoOpen = {
            artifactId: entry.id,
            versionId: entry.version.versionId,
          }
        }

        if (latestToAutoOpen) {
          scope.open = true
          scope.closedArtifactIds = scope.closedArtifactIds.filter(
            (id) => id !== latestToAutoOpen!.artifactId,
          )
          scope.activeArtifactId = latestToAutoOpen.artifactId
          const target = scope.artifacts.find((a) => a.id === latestToAutoOpen!.artifactId)
          if (target) {
            syncActiveVersionSelection(target, latestToAutoOpen.versionId)
          }
        }
      })
    },

    updateWebArtifactUrl: (scopeKey, artifactId, url) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        const target = scope.artifacts.find((a) => a.id === artifactId && a.kind === 'web')
        if (!target) return
        const ver = target.versions[target.activeVersionIndex]
        if (!ver) return
        ver.url = url
        try {
          const parsed = new URL(url)
          ver.isLocalhost = ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(parsed.hostname)
        } catch {
          /* ignore */
        }
      })
    },

    removeArtifact: (scopeKey, artifactId) => {
      if (!scopeKey || !artifactId) return
      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        scope.artifacts = scope.artifacts.filter((a) => a.id !== artifactId)
        scope.closedArtifactIds = scope.closedArtifactIds.filter((id) => id !== artifactId)
        delete scope.galleryActiveIndexByArtifact[artifactId]
        const openAfter = scope.artifacts.filter((a) => !scope.closedArtifactIds.includes(a.id))
        if (scope.activeArtifactId === artifactId) {
          scope.activeArtifactId =
            openAfter.length > 0 ? openAfter[openAfter.length - 1].id : null
        }
      })
    },

    rekeyScope: (oldScopeKey, newScopeKey) => {
      if (!oldScopeKey || !newScopeKey || oldScopeKey === newScopeKey) return
      set((draft) => {
        const oldScope = draft.scopes[oldScopeKey]
        if (!oldScope) return
        if (!draft.scopes[newScopeKey]) {
          draft.scopes[newScopeKey] = oldScope
        } else {
          const target = draft.scopes[newScopeKey]
          if (oldScope.open) target.open = true
          for (const art of oldScope.artifacts) {
            if (!target.artifacts.some((a) => a.id === art.id)) {
              target.artifacts.push(art)
            }
          }
          for (const q of oldScope.composerQuotes) {
            if (!target.composerQuotes.some((existing) => existing.key === q.key)) {
              target.composerQuotes.push(q)
            }
          }
          if (!target.activeArtifactId && oldScope.activeArtifactId) {
            target.activeArtifactId = oldScope.activeArtifactId
          }
        }
        delete draft.scopes[oldScopeKey]
        if (draft.pendingQuote?.scopeKey === oldScopeKey) {
          draft.pendingQuote.scopeKey = newScopeKey
        }
      })
    },

    requestComposerQuote: (scopeKey, textOrPayload) => {
      if (!scopeKey) return
      const payload =
        typeof textOrPayload === 'string'
          ? { text: textOrPayload, displayLabel: textOrPayload.trim(), ref: undefined }
          : textOrPayload
      if (!payload.text.trim()) return

      set((draft) => {
        const scope = ensureScope(draft, scopeKey)
        draft.quoteNonceSeq += 1
        draft.pendingQuote = {
          nonce: draft.quoteNonceSeq,
          scopeKey,
          text: payload.text,
          displayLabel: payload.displayLabel,
          ref: payload.ref,
        }
        if (payload.ref) {
          const chipKey = `${payload.ref.artifactId}::${payload.ref.versionId}::${payload.ref.imageId ?? ''}`
          if (!scope.composerQuotes.some((q) => q.key === chipKey)) {
            scope.composerQuotes.push({
              key: chipKey,
              displayLabel: payload.displayLabel,
              text: payload.text,
              ref: payload.ref,
            })
          }
        }
      })
    },

    consumeComposerQuote: (scopeKey, nonce) => {
      set((draft) => {
        if (
          draft.pendingQuote &&
          draft.pendingQuote.scopeKey === scopeKey &&
          draft.pendingQuote.nonce === nonce
        ) {
          draft.pendingQuote = null
        }
      })
    },

    removeComposerQuoteChip: (scopeKey, key) => {
      if (!scopeKey || !key) return
      set((draft) => {
        const scope = draft.scopes[scopeKey]
        if (!scope) return
        scope.composerQuotes = scope.composerQuotes.filter((q) => q.key !== key)
      })
    },

    clearComposerQuoteChips: (scopeKey) => {
      if (!scopeKey) return
      set((draft) => {
        const scope = draft.scopes[scopeKey]
        if (!scope) return
        scope.composerQuotes = []
      })
    },
  })),
)
