/**
 * 会话尾部快照 IndexedDB 热缓存（Stale-While-Revalidate）
 *
 * 设计目标：
 * - 应用重启或 RAM LRU 驱逐后，切入最近常聊的会话仍能在 ~2–5ms 内先出内容，
 *   同时后台静默向服务端对账（updatedAt / historyRevision / nextMessageSeq）。
 * - 仅缓存最近 MAX_SNAPSHOT_MESSAGES 条尾部消息 + 分页元信息，且单条快照超 1.5MB 自动跳过，
 *   防止含大量 base64 图片的会话撑爆 IndexedDB 或拖慢写入。
 * - 严格保留最近 MAX_CACHED_SESSIONS = 20 个会话（按 accessedAt LRU 淘汰）。
 * - 无 indexedDB 环境（jsdom 单测 / 隐私模式禁用）完全静默降级为 no-op，绝不抛错。
 */

import type { Message as ChatMessage } from '../api/chat'
import type { ChatSessionMessageMeta } from '../stores/useAppStore'

const DB_NAME = 'liuruyan_session_snapshots'
const DB_VERSION = 1
const STORE_NAME = 'snapshots'
const MAX_CACHED_SESSIONS = 20
const MAX_SNAPSHOT_MESSAGES = 30
const MAX_SNAPSHOT_BYTES = 1_500_000

export interface CachedSessionSnapshot {
  sessionId: string
  messages: ChatMessage[]
  meta: ChatSessionMessageMeta
  accessedAt: number
}

let dbPromise: Promise<IDBDatabase | null> | null = null

function openSnapshotDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'sessionId' })
          store.createIndex('accessedAt', 'accessedAt', { unique: false })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => {
        dbPromise = null
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })

  return dbPromise
}

export async function readSessionSnapshot(sessionId: string): Promise<CachedSessionSnapshot | null> {
  if (!sessionId) return null
  const db = await openSnapshotDb()
  if (!db) return null

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.get(sessionId)
      req.onsuccess = () => {
        const record = req.result as CachedSessionSnapshot | undefined
        if (!record || !Array.isArray(record.messages) || record.messages.length === 0) {
          resolve(null)
          return
        }
        resolve(record)
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function writeSessionSnapshot(
  sessionId: string,
  messages: ChatMessage[],
  meta: ChatSessionMessageMeta,
): Promise<void> {
  if (!sessionId || !messages.length) return
  // 正在流式输出或包含未落盘 ephemeral 态时跳过写热缓存，等稳定落盘再写
  const cleanMessages = messages.filter((m) => !m.ephemeral && !m.isStreaming)
  if (!cleanMessages.length) return

  const tailSlice = cleanMessages.slice(-MAX_SNAPSHOT_MESSAGES)
  const trimmedCount = cleanMessages.length - tailSlice.length
  const baseStart = typeof meta.loadedStartIndex === 'number' ? meta.loadedStartIndex : 0
  const snapshotStartIndex = baseStart + trimmedCount
  const snapshotMeta: ChatSessionMessageMeta = {
    ...meta,
    loadedStartIndex: snapshotStartIndex,
    hasMoreHistory: Boolean(meta.hasMoreHistory) || snapshotStartIndex > 0,
  }

  // 体积护栏：跳过含超大 base64 的快照，避免卡住 IndexedDB 序列化
  try {
    const approxSize = JSON.stringify(tailSlice).length
    if (approxSize > MAX_SNAPSHOT_BYTES) return
  } catch {
    return
  }

  const db = await openSnapshotDb()
  if (!db) return

  const record: CachedSessionSnapshot = {
    sessionId,
    messages: tailSlice,
    meta: snapshotMeta,
    accessedAt: Date.now(),
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      store.put(record)

      // 简单 LRU 淘汰：超过 MAX_CACHED_SESSIONS 时清掉最早访问的多余条目
      const countReq = store.count()
      countReq.onsuccess = () => {
        const overflow = countReq.result - MAX_CACHED_SESSIONS
        if (overflow <= 0) return
        const index = store.index('accessedAt')
        let removed = 0
        const cursorReq = index.openCursor()
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result
          if (!cursor || removed >= overflow) return
          if (cursor.primaryKey !== sessionId) {
            cursor.delete()
            removed += 1
          }
          cursor.continue()
        }
      }

      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function deleteSessionSnapshot(sessionId: string): Promise<void> {
  if (!sessionId) return
  const db = await openSnapshotDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).delete(sessionId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}
