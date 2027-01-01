import { beforeEach, describe, expect, it } from 'vitest'
import { useCanvasStore, type CanvasArtifactUpsertInput } from './canvasStore'

function makeGalleryItem(versionId: string, count: number, id = 'cvs:diary-cards'): CanvasArtifactUpsertInput {
  return {
    id,
    kind: 'gallery',
    title: 'AI 年终日记',
    sourceOrigin: 'tool',
    version: {
      versionId,
      createdAt: Date.now(),
      images: Array.from({ length: count }, (_, idx) => ({
        id: `img-${idx + 1}`,
        src: `https://example.com/${versionId}-${idx + 1}.png`,
        title: `0${idx + 1} / 09`,
      })),
    },
  }
}

describe('canvasStore', () => {
  beforeEach(() => {
    useCanvasStore.setState({ scopes: {}, pendingQuote: null, quoteNonceSeq: 0 })
  })

  it('isolates scopes between single chat and council room and stacks versions for same id', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact('chat-1', makeGalleryItem('v1', 6), { open: true })
    store.upsertArtifact('chat-1', makeGalleryItem('v2', 6), { open: true })
    store.upsertArtifact('council-1', {
      id: 'cvs:landing',
      kind: 'html',
      title: '原型',
      sourceOrigin: 'tool',
      version: {
        versionId: 'h1',
        createdAt: 1000,
        format: 'html',
        content: '<h1>Hello</h1>',
        agentName: '如烟大帝',
      },
    }, { open: false })

    const state = useCanvasStore.getState()
    expect(state.scopes['chat-1'].open).toBe(true)
    expect(state.scopes['chat-1'].artifacts).toHaveLength(1)
    expect(state.scopes['chat-1'].artifacts[0].versions).toHaveLength(2)
    expect(state.scopes['chat-1'].artifacts[0].activeVersionIndex).toBe(1)

    expect(state.scopes['council-1'].open).toBe(false)
    expect(state.scopes['council-1'].artifacts).toHaveLength(1)
    expect(state.scopes['council-1'].artifacts[0].versions[0].agentName).toBe('如烟大帝')

    // 切回 v1
    store.selectVersion('chat-1', 'cvs:diary-cards', 0)
    expect(useCanvasStore.getState().scopes['chat-1'].artifacts[0].activeVersionIndex).toBe(0)
  })

  it('hydrates history silently and auto-opens only once for new live tool artifacts', () => {
    const store = useCanvasStore.getState()
    // 历史水合：不自动弹出画布
    store.syncExtractedArtifacts('sess-hist', [makeGalleryItem('old-v1', 3)], {
      autoOpenNewLive: false,
      signature: 'sig-1',
    })
    expect(useCanvasStore.getState().scopes['sess-hist'].open).toBe(false)
    expect(useCanvasStore.getState().scopes['sess-hist'].artifacts).toHaveLength(1)

    // 流式新产出 v2：自动弹出画布并切到 v2
    store.syncExtractedArtifacts(
      'sess-hist',
      [makeGalleryItem('old-v1', 3), makeGalleryItem('live-v2', 4)],
      { autoOpenNewLive: true, signature: 'sig-2' },
    )
    const afterLive = useCanvasStore.getState().scopes['sess-hist']
    expect(afterLive.open).toBe(true)
    expect(afterLive.artifacts[0].activeVersionIndex).toBe(1)

    // 用户手动关闭后，同版本再次 sync 不会强行弹回
    store.closeCanvas('sess-hist')
    store.syncExtractedArtifacts(
      'sess-hist',
      [makeGalleryItem('old-v1', 3), makeGalleryItem('live-v2', 4)],
      { autoOpenNewLive: true, signature: 'sig-3' },
    )
    expect(useCanvasStore.getState().scopes['sess-hist'].open).toBe(false)
  })

  it('rekeys collab scope and delivers composer quote cleanly', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact('scene::s1', makeGalleryItem('v1', 2), { open: true })
    store.requestComposerQuote('scene::s1', '[画布引用 · 第 1 张] ')
    store.rekeyScope('scene::s1', 'real-collab-id')

    const state = useCanvasStore.getState()
    expect(state.scopes['scene::s1']).toBeUndefined()
    expect(state.scopes['real-collab-id'].open).toBe(true)
    expect(state.pendingQuote?.scopeKey).toBe('real-collab-id')

    store.consumeComposerQuote('real-collab-id', state.pendingQuote!.nonce)
    expect(useCanvasStore.getState().pendingQuote).toBeNull()
  })

  it('preserves chronological version order and activeVersionId when prepending earlier history', () => {
    const store = useCanvasStore.getState()
    const oldItem = makeGalleryItem('old-v1', 2, 'cvs:same')
    const newItem = makeGalleryItem('new-v2', 3, 'cvs:same')

    // 先加载最新一页消息
    store.syncExtractedArtifacts('sess-p', [newItem], { autoOpenNewLive: false, signature: 's1' })
    store.openCanvas('sess-p', 'cvs:same')
    expect(useCanvasStore.getState().scopes['sess-p'].artifacts[0].activeVersionId).toBe('new-v2')

    // 向上翻页前插更早的历史消息：顺序必须是 [old-v1, new-v2] 且焦点仍停在 new-v2
    store.syncExtractedArtifacts('sess-p', [oldItem, newItem], { autoOpenNewLive: false, signature: 's2' })
    const art = useCanvasStore.getState().scopes['sess-p'].artifacts[0]
    expect(art.versions.map((v) => v.versionId)).toEqual(['old-v1', 'new-v2'])
    expect(art.activeVersionId).toBe('new-v2')
    expect(art.activeVersionIndex).toBe(1)
  })

  it('ignores prepended history during live generation and selects chronological latest in multi-artifact batch', () => {
    const store = useCanvasStore.getState()
    const recent = makeGalleryItem('recent', 2, 'cvs:post')
    const old = makeGalleryItem('old', 2, 'cvs:post')

    store.syncExtractedArtifacts('sess-live', [recent], { autoOpenNewLive: false, signature: 'l1' })
    store.openCanvas('sess-live', 'cvs:post')
    // 正在生成期间前插旧消息，绝不跳去 old
    store.syncExtractedArtifacts('sess-live', [old, recent], { autoOpenNewLive: true, signature: 'l2' })
    expect(useCanvasStore.getState().scopes['sess-live'].artifacts[0].activeVersionId).toBe('recent')

    // 同批到达 A1 -> B1 -> A2：按原始顺序最后一个到达的是 A2 而非 B1
    const a1 = makeGalleryItem('a1', 1, 'cvs:A')
    const b1 = makeGalleryItem('b1', 1, 'cvs:B')
    const a2 = makeGalleryItem('a2', 2, 'cvs:A')
    store.syncExtractedArtifacts('sess-batch', [a1], { autoOpenNewLive: false, signature: 'b1' })
    store.openCanvas('sess-batch', 'cvs:A')
    store.syncExtractedArtifacts('sess-batch', [a1, b1, a2], { autoOpenNewLive: true, signature: 'b2' })
    const batchScope = useCanvasStore.getState().scopes['sess-batch']
    expect(batchScope.activeArtifactId).toBe('cvs:A')
    expect(batchScope.artifacts.find((a) => a.id === 'cvs:A')?.activeVersionId).toBe('a2')
  })

  it('closes individual tabs without deleting historical artifacts and supports reopening', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact('sess-tabs', makeGalleryItem('v1', 2, 'cvs:A'), { open: true })
    store.upsertArtifact('sess-tabs', makeGalleryItem('v2', 2, 'cvs:B'), { open: true })

    // 关闭激活的 B 标签 → 自动切回 A，但 B 仍保存在历史产出列表里
    store.closeArtifactTab('sess-tabs', 'cvs:B')
    let scope = useCanvasStore.getState().scopes['sess-tabs']
    expect(scope.open).toBe(true)
    expect(scope.activeArtifactId).toBe('cvs:A')
    expect(scope.closedArtifactIds).toEqual(['cvs:B'])
    expect(scope.artifacts.map((a) => a.id)).toEqual(['cvs:A', 'cvs:B'])

    // 关闭最后一个标签 A → 画布顺势收起
    store.closeArtifactTab('sess-tabs', 'cvs:A')
    scope = useCanvasStore.getState().scopes['sess-tabs']
    expect(scope.open).toBe(false)
    expect(scope.closedArtifactIds).toEqual(['cvs:B', 'cvs:A'])

    // 从历史产出抽屉重开 B → 恢复打开并聚焦 B
    store.reopenArtifactTab('sess-tabs', 'cvs:B')
    scope = useCanvasStore.getState().scopes['sess-tabs']
    expect(scope.open).toBe(true)
    expect(scope.activeArtifactId).toBe('cvs:B')
    expect(scope.closedArtifactIds).toEqual(['cvs:A'])
  })
})
