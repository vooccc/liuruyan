// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasArtifact } from '../../stores/canvasStore'

const resolveCanvasQuoteOnBackendMock = vi.fn()
const resolveSessionCanvasFileMock = vi.fn()

vi.mock('../../api/canvas', () => ({
  resolveCanvasQuoteOnBackend: (...args: unknown[]) => resolveCanvasQuoteOnBackendMock(...args),
  resolveSessionCanvasFile: (...args: unknown[]) => resolveSessionCanvasFileMock(...args),
}))

import {
  getShortFileNameFromPath,
  hasCopyableCanvasSource,
  isOverwrittenHistoryVersion,
  resolveCanvasSourceTarget,
} from './canvasSourcePath'

describe('canvasSourcePath', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('resolves workspace and outputs virtual HTML files to real local OS paths', async () => {
    resolveCanvasQuoteOnBackendMock.mockResolvedValueOnce({
      artifact_id: 'demo',
      version_id: 'v1',
      kind: 'html',
      editable_available: true,
      resolved_editable_path: './data\\outputs\\demo.html',
      snapshot_exists: true,
      resolved_snapshot_path: './data\\canvas_snapshots\\revs\\v1\\demo.html',
    })

    const art: CanvasArtifact = {
      id: 'cvs:demo',
      kind: 'html',
      title: '演示页',
      sourceOrigin: 'tool',
      activeVersionId: 'v1',
      activeVersionIndex: 0,
      updatedAt: 1000,
      versions: [
        {
          versionId: 'v1',
          versionNumber: 1,
          createdAt: 1000,
          format: 'html',
          filePath: '/mnt/user-data/outputs/demo.html',
          sourceRoot: 'outputs',
          sourceRelPath: 'demo.html',
          snapshotId: 'v1',
          snapshotEntry: 'demo.html',
        },
      ],
    }

    expect(hasCopyableCanvasSource(art, art.versions[0])).toBe(true)
    const res = await resolveCanvasSourceTarget({
      artifact: art,
      version: art.versions[0],
      sessionId: 'sess-1',
    })
    expect(res).toEqual({
      value: './data\\outputs\\demo.html',
      kind: 'editable',
      isLocalFile: true,
    })
  })

  it('resolves inline canvas_present HTML (snapshot only) to real snapshot disk path', async () => {
    resolveCanvasQuoteOnBackendMock.mockResolvedValueOnce({
      artifact_id: 'inline-card',
      version_id: 'cvs_abc',
      kind: 'html',
      editable_available: false,
      resolved_editable_path: null,
      snapshot_exists: true,
      resolved_snapshot_path: './data\\canvas_snapshots\\revs\\cvs_abc\\index.html',
    })

    const art: CanvasArtifact = {
      id: 'cvs:inline-card',
      kind: 'html',
      title: '内联卡片',
      sourceOrigin: 'tool',
      activeVersionId: 'cvs_abc',
      activeVersionIndex: 0,
      updatedAt: 1000,
      versions: [
        {
          versionId: 'cvs_abc',
          versionNumber: 1,
          createdAt: 1000,
          format: 'html',
          content: '<html><body>hi</body></html>',
          snapshotId: 'cvs_abc',
          snapshotEntry: 'index.html',
        },
      ],
    }

    expect(hasCopyableCanvasSource(art, art.versions[0])).toBe(true)
    const res = await resolveCanvasSourceTarget({
      artifact: art,
      version: art.versions[0],
      sessionId: 'sess-1',
    })
    expect(res).toEqual({
      value: './data\\canvas_snapshots\\revs\\cvs_abc\\index.html',
      kind: 'snapshot',
      isLocalFile: true,
    })
  })

  it('prefers immutable snapshot path when viewing an overwritten historical version, but keeps editable path for distinct files or latest version', async () => {
    const overwrittenArt: CanvasArtifact = {
      id: 'cvs:collab',
      kind: 'html',
      title: '协作页',
      sourceOrigin: 'tool',
      activeVersionId: 'v1',
      activeVersionIndex: 0,
      updatedAt: 2000,
      versions: [
        {
          versionId: 'v1',
          versionNumber: 1,
          createdAt: 1000,
          filePath: '_preview/collab.html',
          sourceRoot: 'workspace',
          sourceRelPath: '_preview/collab.html',
          snapshotId: 'snap-v1',
          snapshotEntry: '_preview/collab.html',
        },
        {
          versionId: 'v2',
          versionNumber: 2,
          createdAt: 2000,
          filePath: '_preview/collab.html',
          sourceRoot: 'workspace',
          sourceRelPath: '_preview/collab.html',
          snapshotId: 'snap-v2',
          snapshotEntry: '_preview/collab.html',
        },
      ],
    }

    expect(isOverwrittenHistoryVersion(overwrittenArt, overwrittenArt.versions[0])).toBe(true)
    expect(isOverwrittenHistoryVersion(overwrittenArt, overwrittenArt.versions[1])).toBe(false)

    resolveCanvasQuoteOnBackendMock.mockResolvedValueOnce({
      editable_available: true,
      resolved_editable_path: 'D:\\repo\\_preview\\collab.html',
      snapshot_exists: true,
      resolved_snapshot_path: 'D:\\repo\\data\\canvas_snapshots\\revs\\snap-v1\\_preview\\collab.html',
    })

    const v1Res = await resolveCanvasSourceTarget({
      artifact: overwrittenArt,
      version: overwrittenArt.versions[0],
      sessionId: 'sess-1',
    })
    expect(v1Res).toEqual({
      value: 'D:\\repo\\data\\canvas_snapshots\\revs\\snap-v1\\_preview\\collab.html',
      kind: 'snapshot',
      isLocalFile: true,
    })

    const distinctFilesArt: CanvasArtifact = {
      ...overwrittenArt,
      versions: [
        {
          ...overwrittenArt.versions[0],
          filePath: '_preview/collab_v1.html',
          sourceRelPath: '_preview/collab_v1.html',
        },
        {
          ...overwrittenArt.versions[1],
          filePath: '_preview/collab_v2.html',
          sourceRelPath: '_preview/collab_v2.html',
        },
      ],
    }
    expect(isOverwrittenHistoryVersion(distinctFilesArt, distinctFilesArt.versions[0])).toBe(false)
  })

  it('falls back to resolveSessionCanvasFile for absolute ACP cwd files without sourceBinding', async () => {
    resolveCanvasQuoteOnBackendMock.mockResolvedValueOnce({
      editable_available: false,
      resolved_editable_path: null,
      snapshot_exists: false,
      resolved_snapshot_path: null,
    })
    resolveSessionCanvasFileMock.mockResolvedValueOnce({
      exists: true,
      local_path: 'D:\\ACP_Work\\preview\\page.html',
    })

    const art: CanvasArtifact = {
      id: 'local-html:d:/acp_work/preview/page.html',
      kind: 'html',
      title: '外部目录页',
      sourceOrigin: 'manual',
      activeVersionId: 'v1',
      activeVersionIndex: 0,
      updatedAt: 1000,
      versions: [
        {
          versionId: 'v1',
          versionNumber: 1,
          createdAt: 1000,
          filePath: 'D:/ACP_Work/preview/page.html',
          sourceRoot: 'workspace',
          sourceRelPath: 'preview/page.html',
        },
      ],
    }

    const res = await resolveCanvasSourceTarget({
      artifact: art,
      version: art.versions[0],
      sessionId: 'sess-1',
    })
    expect(res).toEqual({
      value: 'D:\\ACP_Work\\preview\\page.html',
      kind: 'editable',
      isLocalFile: true,
    })
  })

  it('identifies pure inline markdown code blocks as having no copyable source file', async () => {
    const inlineArt: CanvasArtifact = {
      id: 'md-code:m1:html:1',
      kind: 'html',
      title: 'HTML 预览 #1',
      sourceOrigin: 'markdown',
      activeVersionId: 'm1-code-html-1',
      activeVersionIndex: 0,
      updatedAt: 1000,
      versions: [
        {
          versionId: 'm1-code-html-1',
          versionNumber: 1,
          createdAt: 1000,
          format: 'html',
          content: '<!doctype html><html><body>inline</body></html>',
        },
      ],
    }

    expect(hasCopyableCanvasSource(inlineArt, inlineArt.versions[0])).toBe(false)
    expect(
      await resolveCanvasSourceTarget({
        artifact: inlineArt,
        version: inlineArt.versions[0],
        sessionId: 'sess-1',
      }),
    ).toBeNull()
  })

  it('handles gallery local images, remote images, web URLs, and short filenames', async () => {
    resolveCanvasQuoteOnBackendMock.mockResolvedValueOnce({
      editable_available: true,
      resolved_editable_path: 'D:\\repo\\data\\outputs\\card_01.png',
      snapshot_exists: true,
      resolved_snapshot_path: 'D:\\repo\\data\\canvas_snapshots\\blobs\\aa\\aa.png',
    })

    const galleryArt: CanvasArtifact = {
      id: 'cvs:deck',
      kind: 'gallery',
      title: '卡片集',
      sourceOrigin: 'tool',
      activeVersionId: 'v1',
      activeVersionIndex: 0,
      updatedAt: 1000,
      versions: [
        {
          versionId: 'v1',
          versionNumber: 1,
          createdAt: 1000,
          images: [
            {
              id: 'img-1',
              src: 'http://127.0.0.1:8001/sessions/s1/canvas-snapshot/blob/aa.png',
              assetPath: '/mnt/user-data/outputs/card_01.png',
              sourceRoot: 'outputs',
              sourceRelPath: 'card_01.png',
              snapshotBlob: 'aa.png',
            },
            {
              id: 'img-2',
              src: 'https://example.com/pic.png',
              rawUrl: 'https://example.com/pic.png',
            },
          ],
        },
      ],
    }

    const localImgRes = await resolveCanvasSourceTarget({
      artifact: galleryArt,
      version: galleryArt.versions[0],
      sessionId: 'sess-1',
      activeImage: galleryArt.versions[0].images![0],
    })
    expect(localImgRes).toEqual({
      value: 'D:\\repo\\data\\outputs\\card_01.png',
      kind: 'editable',
      isLocalFile: true,
    })

    const remoteImgRes = await resolveCanvasSourceTarget({
      artifact: galleryArt,
      version: galleryArt.versions[0],
      sessionId: 'sess-1',
      activeImage: galleryArt.versions[0].images![1],
    })
    expect(remoteImgRes).toEqual({
      value: 'https://example.com/pic.png',
      kind: 'url',
      isLocalFile: false,
    })

    expect(getShortFileNameFromPath('./_preview\\collab_v3.html')).toBe(
      'collab_v3.html',
    )
    expect(getShortFileNameFromPath('http://localhost:5173/settings')).toBe(
      'localhost:5173/settings',
    )
  })
})
