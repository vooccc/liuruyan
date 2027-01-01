/**
 * 会话本地存储路径复制与打开工具（单聊侧栏 Sidebar + 议事厅侧栏 RoundtableList 共用）。
 *
 * - 复制路径：默认复制 `transcript.jsonl`（若尚未落盘则复制会话目录），也支持显式复制会话目录路径；
 * - 打开目录：桌面端优先用 `revealLocalFile(transcript_path)` 直接进入会话目录并高亮选中 `transcript.jsonl`，
 *   Web 端或尚未生成 `transcript.jsonl` 时无缝回落到后端 `POST /sessions/{id}/open-folder`。
 */

import {
  getSessionStoragePath,
  openSessionFolder,
  type SessionStoragePathInfo,
} from '../api/sessions'
import { copyTextToClipboard } from '../components/canvas/canvasSourcePath'
import { revealLocalFile } from './externalLinks'

export type SessionPathCopyMode = 'primary' | 'transcript' | 'dir'

export interface CopySessionPathResult {
  ok: boolean
  path: string
  info: SessionStoragePathInfo | null
  error?: string
}

export async function copySessionPath(
  sessionId: string,
  mode: SessionPathCopyMode = 'primary',
): Promise<CopySessionPathResult> {
  if (!sessionId) return { ok: false, path: '', info: null }
  try {
    const info = await getSessionStoragePath(sessionId)
    let targetPath = ''
    if (mode === 'dir') {
      targetPath = info.session_dir
    } else if (mode === 'transcript') {
      targetPath = info.transcript_exists ? info.transcript_path : info.session_dir
    } else {
      targetPath = info.primary_path || (info.transcript_exists ? info.transcript_path : info.session_dir)
    }
    if (!targetPath) {
      return { ok: false, path: '', info }
    }
    const ok = await copyTextToClipboard(targetPath)
    return { ok, path: targetPath, info }
  } catch (err) {
    return {
      ok: false,
      path: '',
      info: null,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export interface OpenSessionPathResult {
  ok: boolean
  path?: string
  error?: string
}

export async function openSessionPathInExplorer(
  sessionId: string,
): Promise<OpenSessionPathResult> {
  if (!sessionId) return { ok: false }
  try {
    const info = await getSessionStoragePath(sessionId)
    if (info.transcript_exists && info.transcript_path) {
      const revealed = await revealLocalFile(info.transcript_path)
      if (revealed) {
        return { ok: true, path: info.transcript_path }
      }
    }
    const res = await openSessionFolder(sessionId)
    return {
      ok: Boolean(res.success),
      path: res.path || info.session_dir,
      error: res.error,
    }
  } catch (err) {
    // 若 /path 查询失败仍尝试直接调用后端打开目录
    try {
      const res = await openSessionFolder(sessionId)
      return {
        ok: Boolean(res.success),
        path: res.path,
        error: res.error,
      }
    } catch {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
