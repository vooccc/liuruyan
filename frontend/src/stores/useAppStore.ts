/**
 * 主应用 Store（Phase 1A）
 *
 * 设计：handover §3 架构图
 *   - sessions  → 1v1 会话（messages, status, lastEventId, ...）
 *   - rooms     → 协作房间（同上 + participants, speakerTargets, paused）
 *   - agents    → agent 元数据（tick, lastActive, joined）
 *   - panorama  → 全局活动聚合
 *
 * 不变量：
 *   - 所有 mutation 走 actions（avoid 在组件层散写）
 *   - 用 immer 做不可变更新
 *   - 消息以 server 为唯一真值（前端永远不持久化未来本窗口不接 Chat.tsx）
 *
 * 本窗口范围：仅定义 schema + 基础 actions，给下窗口切 Chat.tsx 时填血肉。
 */

import { setAutoFreeze } from 'immer';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { Message as ChatMessage } from '../api/chat';
// P1.4b（架构重构 2026-05-23）：仅 type-only 引入；编译期被 erase，无运行时依赖循环。
import type { RitualMarker } from '../components/chatExternalHandle';

// 大会话 chatMessages / segments 动辄上千嵌套对象（数 MB）。关闭 dev 模式
// recursive Object.freeze，避免每次水合或切 loading 状态深度遍历冻结整棵树。
setAutoFreeze(false);

// ─────── 通用类型 ─────────

export type SessionStatus = 'idle' | 'connecting' | 'streaming' | 'error' | 'closed';

/**
 * 最小消息形态（下窗口切 Chat.tsx 时会扩展为带 segments 的完整结构）。
 * 当前先用通用 record 形态，避免与 Chat.tsx 类型耦合。
 */
export interface StoreMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** 业务字段全部走 payload，避免硬编码 schema */
  payload: Record<string, unknown>;
  /** server 分配，前端只读 */
  eventId?: number;
  /** server 时间戳 */
  timestamp?: number;
}

// ─────── Token usage slice（per-session 累计 LLM 消耗）─────────

/**
 * 每次 LLM 调用累加，跨重启保留（后端 session.json meta 持久化）。
 * 由 useDispatchEventConsumer 监听 SSE `session_token_usage` 事件维护。
 *
 * 字段口径（normalize 后两协议统一）：
 * - input/output：入参 / 出参 token 累加值
 * - cacheRead/cacheCreate：仅 Anthropic 原生协议有；OpenAI 兼容协议为 0
 * - total：4 字段累加和（含 cache）
 * - calls：LLM 调用次数（按"一轮 chat"计，工具循环每轮 +1）
 */
/**
 * 历史压缩状态（与后端 memory_manager.check_conversation_overflow 同口径）。
 */
export interface CompactionState {
  status: 'ok' | 'warning' | 'overflow';
  historyTokens: number;
  warningThreshold: number;
  overflowThreshold: number;
  count: number;
  lastTokensBefore?: number;
  lastTokensAfter?: number;
  lastFreed?: number;
  coveredMessages?: number;
  lastDecisionTokens?: number;
  lastDecisionStatus?: 'ok' | 'warning' | 'overflow';
}

export interface ToolsMeta {
  count: number;
  mcpCount: number;
  deferredActive: boolean;
}

export interface BreakdownDetailItem {
  label: string;
  tokens: number;
  meta?: string;
}

export type BreakdownDetailKey =
  | 'tools'
  | 'system'
  | 'checkpoint'
  | 'rulesSkills'
  | 'memory'
  | 'messages'
  | 'toolResults'
  | 'dynamic';

export type BreakdownDetailsMap = Partial<Record<BreakdownDetailKey, BreakdownDetailItem[]>>;

/**
 * 上下文构成估算（v2 按稳定前缀 → 动态尾部严格互斥拆分，随每轮工具循环实时刷新）。
 * 兼容旧版 v1 四分段（system / extra / messages / tools）。
 */
export interface ContextBreakdown {
  version?: number;
  tools: number;            // 01 工具定义（当轮实际下发的内置/MCP/已激活延迟工具）
  system: number;           // 02 系统提示（核心人设与基础系统指令）
  checkpoint?: number;      // 03 压缩摘要（已生效的上下文检查点）
  rulesSkills?: number;     // 04 规则与技能（项目规则、工作流、技能清单、项目笔记）
  memory?: number;          // 05 记忆上下文（稳定记忆 + 本轮动态记忆）
  messages: number;         // 06 对话消息（历史与本轮 user/assistant 消息）
  toolResults?: number;     // 07 工具结果（工具返回与读图结果）
  dynamic?: number;         // 08 动态注入（尾部挂载的工作模式/Todo/跨会话/回忆等）
  extra: number;            // 旧字段兼容（v2 下镜像 dynamic，绝不二次计入 total）
  total: number;
  model?: string;
  contextLength?: number;
  compactThreshold?: number;
  compactWarningThreshold?: number;
  compaction?: CompactionState | null;
  toolsMeta?: ToolsMeta | null;
  details?: BreakdownDetailsMap | null;
  round?: number;
}

/** 最近一次主对话 LLM 调用的真实单次用量（来自上游响应 usage）。 */
export interface LastCallUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  promptTokens: number;
}

export interface TokenUsageState {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  total: number;
  calls: number;
  lastCallAt?: string;
  lastCall?: LastCallUsage | null;
  contextBreakdown?: ContextBreakdown | null;
}

/** 统一解析后端 session_token_usage SSE / listSessions 返回的 token_usage 对象。 */
export function parseTokenUsagePayload(raw: Record<string, unknown>): TokenUsageState {
  const cb = raw.context_breakdown as Record<string, unknown> | null | undefined;
  const lc = raw.last_call as Record<string, unknown> | null | undefined;

  let lastCall: LastCallUsage | undefined;
  if (lc && typeof lc === 'object') {
    const lcIn = Math.max(0, Number(lc.input) || 0);
    const lcOut = Math.max(0, Number(lc.output) || 0);
    const lcCr = Math.max(0, Number(lc.cache_read) || 0);
    const lcCc = Math.max(0, Number(lc.cache_create) || 0);
    const lcPrompt = Math.max(0, Number(lc.prompt_tokens) || lcIn + lcCr + lcCc);
    lastCall = {
      input: lcIn,
      output: lcOut,
      cacheRead: lcCr,
      cacheCreate: lcCc,
      promptTokens: lcPrompt,
    };
  }

  let contextBreakdown: ContextBreakdown | undefined;
  if (cb && typeof cb === 'object') {
    const rawComp = cb.compaction as Record<string, unknown> | null | undefined;
    let compaction: CompactionState | undefined;
    if (rawComp && typeof rawComp === 'object') {
      const rawStatus = String(rawComp.status || 'ok');
      const status: CompactionState['status'] =
        rawStatus === 'overflow' || rawStatus === 'warning' ? rawStatus : 'ok';
      const rawDecisionStatus = String(rawComp.last_decision_status || '');
      const lastDecisionStatus: CompactionState['lastDecisionStatus'] =
        rawDecisionStatus === 'ok' || rawDecisionStatus === 'warning' || rawDecisionStatus === 'overflow'
          ? rawDecisionStatus
          : undefined;
      compaction = {
        status,
        historyTokens: Math.max(0, Number(rawComp.history_tokens) || 0),
        warningThreshold: Math.max(0, Number(rawComp.warning_threshold) || 0),
        overflowThreshold: Math.max(0, Number(rawComp.overflow_threshold) || 0),
        count: Math.max(0, Number(rawComp.count) || 0),
        lastTokensBefore:
          typeof rawComp.last_tokens_before === 'number' ? rawComp.last_tokens_before : undefined,
        lastTokensAfter:
          typeof rawComp.last_tokens_after === 'number' ? rawComp.last_tokens_after : undefined,
        lastFreed: typeof rawComp.last_freed === 'number' ? rawComp.last_freed : undefined,
        coveredMessages:
          typeof rawComp.covered_messages === 'number' ? rawComp.covered_messages : undefined,
        lastDecisionTokens:
          typeof rawComp.last_decision_tokens === 'number' ? rawComp.last_decision_tokens : undefined,
        lastDecisionStatus,
      };
    }

    const rawTm = cb.tools_meta as Record<string, unknown> | null | undefined;
    const toolsMeta: ToolsMeta | undefined =
      rawTm && typeof rawTm === 'object'
        ? {
            count: Math.max(0, Number(rawTm.count) || 0),
            mcpCount: Math.max(0, Number(rawTm.mcp_count) || 0),
            deferredActive: Boolean(rawTm.deferred_active),
          }
        : undefined;

    const rawDetails = cb.details as Record<string, unknown> | null | undefined;
    let details: BreakdownDetailsMap | undefined;
    if (rawDetails && typeof rawDetails === 'object') {
      const keyMap: Array<[string, BreakdownDetailKey]> = [
        ['tools', 'tools'],
        ['system', 'system'],
        ['checkpoint', 'checkpoint'],
        ['rules_skills', 'rulesSkills'],
        ['memory', 'memory'],
        ['messages', 'messages'],
        ['tool_results', 'toolResults'],
        ['dynamic', 'dynamic'],
      ];
      const parsedDetails: BreakdownDetailsMap = {};
      let hasAnyDetail = false;
      for (const [srcKey, dstKey] of keyMap) {
        const arr = rawDetails[srcKey];
        if (!Array.isArray(arr)) continue;
        const clean: BreakdownDetailItem[] = [];
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          const tokens = Math.max(0, Number(rec.tokens) || 0);
          if (!label || tokens <= 0) continue;
          const meta = typeof rec.meta === 'string' && rec.meta.trim() ? rec.meta.trim() : undefined;
          clean.push(meta ? { label, tokens, meta } : { label, tokens });
        }
        if (clean.length > 0) {
          parsedDetails[dstKey] = clean;
          hasAnyDetail = true;
        }
      }
      if (hasAnyDetail) {
        details = parsedDetails;
      }
    }

    const dynamicVal =
      typeof cb.dynamic === 'number' ? Math.max(0, cb.dynamic) : Math.max(0, Number(cb.extra) || 0);

    contextBreakdown = {
      version: typeof cb.version === 'number' ? cb.version : undefined,
      tools: Math.max(0, Number(cb.tools) || 0),
      system: Math.max(0, Number(cb.system) || 0),
      checkpoint: typeof cb.checkpoint === 'number' ? Math.max(0, cb.checkpoint) : undefined,
      rulesSkills: typeof cb.rules_skills === 'number' ? Math.max(0, cb.rules_skills) : undefined,
      memory: typeof cb.memory === 'number' ? Math.max(0, cb.memory) : undefined,
      messages: Math.max(0, Number(cb.messages) || 0),
      toolResults: typeof cb.tool_results === 'number' ? Math.max(0, cb.tool_results) : undefined,
      dynamic: typeof cb.dynamic === 'number' ? dynamicVal : undefined,
      extra: dynamicVal,
      total: Math.max(0, Number(cb.total) || 0),
      model: typeof cb.model === 'string' && cb.model ? cb.model : undefined,
      contextLength: Number(cb.context_length) || undefined,
      compactThreshold: Number(cb.compact_threshold) || undefined,
      compactWarningThreshold: Number(cb.compact_warning_threshold) || undefined,
      compaction,
      toolsMeta,
      details,
      round: typeof cb.round === 'number' ? Math.max(0, cb.round) : undefined,
    };
  }

  return {
    input: Number(raw.input) || 0,
    output: Number(raw.output) || 0,
    cacheRead: Number(raw.cache_read) || 0,
    cacheCreate: Number(raw.cache_create) || 0,
    total: Number(raw.total) || 0,
    calls: Number(raw.calls) || 0,
    lastCallAt: typeof raw.last_call_at === 'string' ? raw.last_call_at : undefined,
    lastCall,
    contextBreakdown,
  };
}

// ─────── Session slice ─────────

export interface SessionState {
  key: string;                 // SessionKey 字符串形式
  messages: StoreMessage[];
  /**
   * Phase 1B-2 阶段 D：messages 真值字段（ref 层已删）。
   * 阶段 B 起 Chat.tsx 切读这个字段；阶段 D 后讨论是否合并 messages/chatMessages。
   * 与 messages 的差异：messages 用 StoreMessage（schema 化但当前无消费者），
   * chatMessages 用 Message（Chat.tsx 渲染口径，含 segments / streaming 状态等）。
   */
  chatMessages?: ChatMessage[];
  /**
   * Token 累计消耗（per-session 独立、跨重启保留）。
   * SSE `session_token_usage` 事件覆盖式更新（payload 是累加后的总值，前端不做累加）。
   */
  tokenUsage?: TokenUsageState | null;
  status: SessionStatus;
  /** 最后收到的 event_id，用于断线续传 */
  lastEventId?: number;
  error?: string;
  /**
   * P1.1（架构重构 2026-05-23）：per-sid in-flight loading。
   * 之前在 Chat 组件内 useRef Map<sid,boolean> 持有，Chat unmount → 整 map 蒸发，
   * 切走切回（切到议事厅 / 多视图共存）后停止按钮失效、isLoading 状态不正确。
   * 提到 store 后跟 Chat 组件 lifecycle 解耦：Chat 仅订阅，Chat unmount 不影响。
   * 设计参考 references/provider-models 的 loadingMap。
   */
  loading?: boolean;
  /**
   * P1.2（架构重构 2026-05-23）：per-sid message meta（updatedAt / messageCount）。
   * 之前在 Chat 组件内 useRef Map<sid, meta> 持有，Chat unmount → 整 map 蒸发，
   * 导致 cacheIsFresh 判断错乱、切回时拉不到 backend 真值（"光标一闪一闪没结果" bug）。
   * 提到 store 后即使 Chat unmount，meta 仍持久，新 mount 切回时能正确判 cache 新鲜度。
   */
  messageMeta?: ChatSessionMessageMeta;
  /**
   * P1.4a（架构重构 2026-05-23）：worker / dispatch 外部流的 streamId → messageId 映射。
   * 之前在 Chat 组件内 useRef<Record<sid::streamId, number>> 持有（外部流 SSE 推 thinking /
   * content / final / error 事件时，前端按 streamId 找现有 message 累加，没有就新建）。
   * Chat unmount → 整 map 丢 → 切回时同一个 worker 的下一帧事件被误判为新流 → 重复创建
   * 占位 message 或注入到错的 message id。提到 store 后跟 Chat lifecycle 解耦。
   *
   * key = streamId（不含 sid 前缀，因为已经在 sessions[sid] 下了）；value = messageId。
   * 终态事件（onWorkerFinal / onWorkerError）后 callsite 调 removeSessionExternalStreamMessageId 清掉。
   */
  externalStreamMessageIds?: Record<string, number>;
  /**
   * P1.4b（架构重构 2026-05-23）：per-sid 仪式 marker 列表（consult_start / consult_end /
   * consult_error 等子代理/咨询场景的时间线标记）。之前在 Chat 组件内 useRef<Record<sid, RitualMarker[]>>
   * 持有，Chat unmount → 整 map 丢 → 切回时 timeline 失去这些标记。
   * 提到 store 后跟 Chat lifecycle 解耦。
   */
  timelineMarkers?: RitualMarker[];
}

/**
 * P1.2（架构重构 2026-05-23）：session message meta 类型上提到 store 层。
 * 之前定义在 useChatSessionRuntime.ts，导致 store 与组件互相依赖。
 * 现在 store 是真值层，组件 re-export 该类型保持兼容。
 */
export interface ChatSessionMessageMeta {
  updatedAt?: string;
  messageCount?: number;
  historyRevision?: number;
  nextMessageSeq?: number;
  /** 尾部游标分页状态：是否还有更早未从后端拉取的历史消息 */
  hasMoreHistory?: boolean;
  /** 当前已加载消息在后端完整会话中的起始全局下标（0 表示已到顶） */
  loadedStartIndex?: number;
  /** 后端完整会话的组装后消息总数 */
  totalMessages?: number;
}

// ─────── Room slice ─────────

export type RoomStatus = 'idle' | 'active' | 'paused' | 'closed';

export interface RoomParticipant {
  type: 'user' | 'agent';
  id: string;
  platform?: string;
  displayName?: string;
}

export interface RoomState {
  id: string;
  title: string;
  participants: RoomParticipant[];
  speakerTargets?: string[];
  messages: StoreMessage[];
  status: RoomStatus;
  pausedReason?: string;
  lastEventId?: number;
}

// ─────── Agent slice ─────────

export interface AgentState {
  id: string;
  /** UTC 秒，最近一次活动时间（agent 主动 / 被动） */
  lastActiveAt?: number;
  /** 心跳间隔（s），未配置则使用默认 3600 */
  tickIntervalSec?: number;
  /** 当前是否 online（actor.running） */
  online: boolean;
  joinedSessions: string[];
  joinedRooms: string[];
}

// ─────── Panorama slice ─────────

export interface PanoramaEntry {
  id: string;            // 通常是 event_id 字符串
  type: string;          // 业务事件类型
  source: string;        // 来源 channel（session:xxx / room:xxx / agent:xxx）
  summary: string;
  timestamp: number;
}

// ─────── Store shape ─────────

/**
 * 后端写改通知（自进化护网 D）：角色 write_file/patch/edit_file/notebook_edit
 * 命中 backend/* 时，后端 SSE 推 backend_modified 事件，前端 toast 提示用户。
 *
 * 全局队列（不挂 session）——任何 session 触发的写都集中到一个 UI 区显示。
 */
export interface BackendToast {
  id: string;
  ts: number;
  agentId?: string;
  toolName: string;
  path: string;
  filename: string;
  charsBefore: number;
  charsAfter: number;
  linesBefore: number;
  linesAfter: number;
  created: boolean;
  backupPath?: string;
}

interface AppStoreState {
  sessions: Record<string, SessionState>;
  rooms: Record<string, RoomState>;
  agents: Record<string, AgentState>;
  panorama: PanoramaEntry[];
  backendToasts: BackendToast[];
}

interface AppStoreActions {
  // session actions
  ensureSession: (key: string) => void;
  appendSessionMessage: (key: string, msg: StoreMessage) => void;
  replaceSessionMessages: (key: string, messages: StoreMessage[]) => void;
  setSessionStatus: (key: string, status: SessionStatus, error?: string) => void;
  setSessionLastEventId: (key: string, eventId: number) => void;
  resetSessionLastEventId: (key: string, eventId: number) => void;
  /**
   * Phase 1B-2 阶段 D：messages 唯一写入入口。
   * 调用方走 readSessionChatMessages / writeSessionChatMessages helper（in useChatSessionRuntime）。
   */
  setSessionChatMessages: (key: string, messages: ChatMessage[]) => void;
  hydrateSessionChatMessages: (key: string, messages: ChatMessage[], meta: ChatSessionMessageMeta) => void;
  /** 向上翻页：将更早一页历史消息前置拼入现有 chatMessages，并更新分页游标 */
  prependSessionChatMessages: (
    key: string,
    olderMessages: ChatMessage[],
    metaPatch: Pick<ChatSessionMessageMeta, 'hasMoreHistory' | 'loadedStartIndex' | 'totalMessages'>,
  ) => void;
  /** Token usage：覆盖式写入（payload 是累加后的总值） */
  setSessionTokenUsage: (key: string, usage: TokenUsageState | null) => void;
  /** 批量同步 listSessions 返回的 tokenUsage（浅比较跳过无变化项，合并成单次 Immer set） */
  hydrateSessionsTokenUsage: (entries: Array<{ key: string; usage: TokenUsageState }>) => void;
  /**
   * P1.1（架构重构 2026-05-23）：写入 per-sid loading。
   * 入参 `key` 是 session id；前端 sendMessage 起设 true，[DONE] / abort / error 设 false。
   */
  setSessionLoading: (key: string, loading: boolean) => void;
  /**
   * P1.2（架构重构 2026-05-23）：写入 per-sid message meta（updatedAt / messageCount）。
   * 切会话 / refreshSessionState / syncSessionSnapshot 完成后同步真值。
   * 传 null 表示清掉（用于 clearSession 类操作）。
   */
  setSessionMessageMeta: (key: string, meta: ChatSessionMessageMeta | null) => void;
  /**
   * P1.4a（架构重构 2026-05-23）：set 单个 streamId 的 messageId 映射。
   * 外部流第一帧到达时由 callsite 分配 messageId 并写入；后续帧通过 read helper 找到同一条。
   */
  setSessionExternalStreamMessageId: (key: string, streamId: string, messageId: number) => void;
  /**
   * P1.4a：删除单个 streamId 的映射（终态事件后）。
   */
  removeSessionExternalStreamMessageId: (key: string, streamId: string) => void;
  /**
   * P1.4b（架构重构 2026-05-23）：覆盖 per-sid 仪式 marker 列表。
   * 传 null 清空（取代 delete sessionTimelineMarkersMapRef.current[sid]）。
   */
  setSessionTimelineMarkers: (key: string, markers: RitualMarker[] | null) => void;
  clearSession: (key: string) => void;

  // room actions
  ensureRoom: (room: Omit<RoomState, 'messages' | 'status'> & Partial<Pick<RoomState, 'messages' | 'status'>>) => void;
  appendRoomMessage: (id: string, msg: StoreMessage) => void;
  setRoomStatus: (id: string, status: RoomStatus, pausedReason?: string) => void;
  setRoomLastEventId: (id: string, eventId: number) => void;
  clearRoom: (id: string) => void;

  // agent actions
  upsertAgent: (state: Partial<AgentState> & Pick<AgentState, 'id'>) => void;
  setAgentOnline: (id: string, online: boolean) => void;
  recordAgentActivity: (id: string, at?: number) => void;

  // panorama actions
  pushPanoramaEntry: (entry: PanoramaEntry, maxKeep?: number) => void;
  clearPanorama: () => void;

  // backend toast actions
  pushBackendToast: (toast: BackendToast, maxKeep?: number) => void;
  dismissBackendToast: (id: string) => void;
  clearBackendToasts: () => void;

  // dev / tests
  resetAll: () => void;
}

export type AppStore = AppStoreState & AppStoreActions;

// ─────── 初始 state ─────────

const initialState: AppStoreState = {
  sessions: {},
  rooms: {},
  agents: {},
  panorama: [],
  backendToasts: [],
};

// ─────── Store ─────────

const _MAX_CACHED_CHAT_SESSIONS = 24;
const _sessionTouchOrder: string[] = [];
let _pinnedSessionKey: string | null = null;

/** 锁定当前正在阅读的会话，防止侧栏悬停预取大量会话时把当前视口里的消息驱逐导致闪回欢迎页。 */
export function setPinnedChatSessionId(key: string | null): void {
  _pinnedSessionKey = key || null;
}

function _touchAndPruneChatMessages(
  sessions: Record<string, SessionState>,
  activeKey: string,
): void {
  const idx = _sessionTouchOrder.indexOf(activeKey);
  if (idx !== -1) _sessionTouchOrder.splice(idx, 1);
  _sessionTouchOrder.push(activeKey);

  if (_sessionTouchOrder.length <= _MAX_CACHED_CHAT_SESSIONS) return;
  for (let i = 0; i < _sessionTouchOrder.length && _sessionTouchOrder.length > _MAX_CACHED_CHAT_SESSIONS; ) {
    const candidate = _sessionTouchOrder[i];
    if (candidate === activeKey || candidate === _pinnedSessionKey) {
      i += 1;
      continue;
    }
    const s = sessions[candidate];
    if (s?.loading) {
      // 正在流式生成的会话绝不驱逐消息
      i += 1;
      continue;
    }
    if (s && s.chatMessages && s.chatMessages.length > 0) {
      s.chatMessages = undefined;
      s.messageMeta = undefined;
    }
    _sessionTouchOrder.splice(i, 1);
  }
}

export const useAppStore = create<AppStore>()(
  immer((set, get) => ({
    ...initialState,

    // ───── session ─────
    ensureSession: (key) =>
      set((state) => {
        if (!state.sessions[key]) {
          state.sessions[key] = {
            key,
            messages: [],
            status: 'idle',
          };
        }
      }),

    appendSessionMessage: (key, msg) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [msg],
            status: 'streaming',
            lastEventId: msg.eventId,
          };
          return;
        }
        s.messages.push(msg);
        if (msg.eventId !== undefined) s.lastEventId = msg.eventId;
      }),

    replaceSessionMessages: (key, messages) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [...messages],
            status: 'idle',
          };
          return;
        }
        s.messages = [...messages];
      }),

    setSessionStatus: (key, status, error) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            status,
            error,
          };
          return;
        }
        s.status = status;
        s.error = error;
      }),

    setSessionLastEventId: (key, eventId) =>
      set((state) => {
        const s = state.sessions[key];
        if (s) s.lastEventId = Math.max(s.lastEventId ?? 0, eventId);
      }),

    resetSessionLastEventId: (key, eventId) =>
      set((state) => {
        const s = state.sessions[key];
        if (s) s.lastEventId = Math.max(0, eventId);
      }),

    setSessionChatMessages: (key, messages) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            chatMessages: [...messages],
            status: 'idle',
          };
          return;
        }
        s.chatMessages = [...messages];
        _touchAndPruneChatMessages(state.sessions, key);
      }),


    hydrateSessionChatMessages: (key, messages, meta) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            chatMessages: [...messages],
            messageMeta: { ...meta },
            status: 'idle',
          };
          _touchAndPruneChatMessages(state.sessions, key);
          return;
        }
        const currentRevision = s.messageMeta?.historyRevision;
        const nextRevision = meta.historyRevision;
        if (typeof currentRevision === 'number') {
          if (typeof nextRevision !== 'number' || nextRevision < currentRevision) return;
          if (
            nextRevision === currentRevision
            && typeof s.messageMeta?.nextMessageSeq === 'number'
            && typeof meta.nextMessageSeq === 'number'
            && meta.nextMessageSeq < s.messageMeta.nextMessageSeq
          ) return;
        }
        s.chatMessages = [...messages];
        s.messageMeta = { ...meta };
        _touchAndPruneChatMessages(state.sessions, key);
      }),

    prependSessionChatMessages: (key, olderMessages, metaPatch) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) return;
        const existing = s.chatMessages || [];
        const existingSeqs = new Set<number>();
        for (const m of existing) {
          if (typeof m.message_seq === 'number' && m.message_seq > 0) {
            existingSeqs.add(m.message_seq);
          }
        }
        const dedupOlder = olderMessages.filter((m) => (
          !(typeof m.message_seq === 'number' && m.message_seq > 0 && existingSeqs.has(m.message_seq))
        ));
        if (dedupOlder.length > 0) {
          s.chatMessages = [...dedupOlder, ...existing];
        }
        s.messageMeta = {
          ...(s.messageMeta || {}),
          ...metaPatch,
        };
        _touchAndPruneChatMessages(state.sessions, key);
      }),

    setSessionLoading: (key, loading) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          if (!loading) return;
          // 还没 ensureSession 就被设 loading（提交流程的早期路径）→ 顺手建一个
          // 骨架，避免 callsite 必须先 ensureSession 才能写。下游字段保持空。
          state.sessions[key] = {
            key,
            messages: [],
            status: 'idle',
            loading,
          };
          return;
        }
        if (Boolean(s.loading) === loading) return;
        s.loading = loading;
      }),

    setSessionMessageMeta: (key, meta) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            status: 'idle',
            messageMeta: meta ? { ...meta } : undefined,
          };
          return;
        }
        s.messageMeta = meta ? { ...meta } : undefined;
      }),

    setSessionExternalStreamMessageId: (key, streamId, messageId) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            status: 'idle',
            externalStreamMessageIds: { [streamId]: messageId },
          };
          return;
        }
        if (!s.externalStreamMessageIds) {
          s.externalStreamMessageIds = {};
        }
        s.externalStreamMessageIds[streamId] = messageId;
      }),

    removeSessionExternalStreamMessageId: (key, streamId) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s || !s.externalStreamMessageIds) return;
        delete s.externalStreamMessageIds[streamId];
      }),

    setSessionTimelineMarkers: (key, markers) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            status: 'idle',
            timelineMarkers: markers ? [...markers] : undefined,
          };
          return;
        }
        s.timelineMarkers = markers ? [...markers] : undefined;
      }),

    setSessionTokenUsage: (key, usage) =>
      set((state) => {
        const s = state.sessions[key];
        if (!s) {
          state.sessions[key] = {
            key,
            messages: [],
            tokenUsage: usage ? { ...usage } : null,
            status: 'idle',
          };
          return;
        }
        s.tokenUsage = usage ? { ...usage } : null;
      }),

    hydrateSessionsTokenUsage: (entries) => {
      if (!entries.length) return;
      const curSessions = get().sessions;
      const changed: Array<{ key: string; usage: TokenUsageState }> = [];
      for (const item of entries) {
        const prev = curSessions[item.key]?.tokenUsage;
        const next = item.usage;
        const prevCb = prev?.contextBreakdown;
        const nextCb = next.contextBreakdown;
        const prevLc = prev?.lastCall;
        const nextLc = next.lastCall;
        const same =
          prev != null &&
          prev.input === next.input &&
          prev.output === next.output &&
          prev.cacheRead === next.cacheRead &&
          prev.cacheCreate === next.cacheCreate &&
          prev.total === next.total &&
          prev.calls === next.calls &&
          prev.lastCallAt === next.lastCallAt &&
          (prevLc?.promptTokens ?? 0) === (nextLc?.promptTokens ?? 0) &&
          (prevLc?.cacheRead ?? 0) === (nextLc?.cacheRead ?? 0) &&
          (prevCb?.version ?? 0) === (nextCb?.version ?? 0) &&
          (prevCb?.total ?? 0) === (nextCb?.total ?? 0) &&
          (prevCb?.round ?? 0) === (nextCb?.round ?? 0) &&
          (prevCb?.model ?? '') === (nextCb?.model ?? '') &&
          (prevCb?.contextLength ?? 0) === (nextCb?.contextLength ?? 0) &&
          (prevCb?.compaction?.historyTokens ?? 0) === (nextCb?.compaction?.historyTokens ?? 0) &&
          (prevCb?.compaction?.count ?? 0) === (nextCb?.compaction?.count ?? 0) &&
          Object.keys(prevCb?.details ?? {}).length === Object.keys(nextCb?.details ?? {}).length;
        if (!same) {
          changed.push(item);
        }
      }
      if (!changed.length) return;
      set((state) => {
        for (const { key, usage } of changed) {
          const s = state.sessions[key];
          if (!s) {
            state.sessions[key] = {
              key,
              messages: [],
              tokenUsage: { ...usage },
              status: 'idle',
            };
          } else {
            s.tokenUsage = { ...usage };
          }
        }
      });
    },

    clearSession: (key) =>
      set((state) => {
        delete state.sessions[key];
        const idx = _sessionTouchOrder.indexOf(key);
        if (idx !== -1) _sessionTouchOrder.splice(idx, 1);
      }),

    // ───── room ─────
    ensureRoom: (room) =>
      set((state) => {
        if (state.rooms[room.id]) return;
        state.rooms[room.id] = {
          messages: [],
          status: 'idle',
          ...room,
        };
      }),

    appendRoomMessage: (id, msg) =>
      set((state) => {
        const r = state.rooms[id];
        if (!r) return;
        r.messages.push(msg);
        if (msg.eventId !== undefined) r.lastEventId = msg.eventId;
      }),

    setRoomStatus: (id, status, pausedReason) =>
      set((state) => {
        const r = state.rooms[id];
        if (!r) return;
        r.status = status;
        r.pausedReason = pausedReason;
      }),

    setRoomLastEventId: (id, eventId) =>
      set((state) => {
        const r = state.rooms[id];
        if (r) r.lastEventId = eventId;
      }),

    clearRoom: (id) =>
      set((state) => {
        delete state.rooms[id];
      }),

    // ───── agent ─────
    upsertAgent: (partial) =>
      set((state) => {
        const existing = state.agents[partial.id];
        if (!existing) {
          state.agents[partial.id] = {
            id: partial.id,
            online: partial.online ?? false,
            joinedSessions: partial.joinedSessions ?? [],
            joinedRooms: partial.joinedRooms ?? [],
            lastActiveAt: partial.lastActiveAt,
            tickIntervalSec: partial.tickIntervalSec,
          };
          return;
        }
        Object.assign(existing, partial);
      }),

    setAgentOnline: (id, online) =>
      set((state) => {
        const a = state.agents[id];
        if (a) a.online = online;
      }),

    recordAgentActivity: (id, at) =>
      set((state) => {
        const a = state.agents[id];
        if (a) a.lastActiveAt = at ?? Date.now() / 1000;
      }),

    // ───── panorama ─────
    pushPanoramaEntry: (entry, maxKeep = 200) =>
      set((state) => {
        state.panorama.push(entry);
        if (state.panorama.length > maxKeep) {
          state.panorama.splice(0, state.panorama.length - maxKeep);
        }
      }),

    clearPanorama: () =>
      set((state) => {
        state.panorama = [];
      }),

    // ───── backend toasts ─────
    pushBackendToast: (toast, maxKeep = 30) =>
      set((state) => {
        state.backendToasts.push(toast);
        if (state.backendToasts.length > maxKeep) {
          state.backendToasts.splice(0, state.backendToasts.length - maxKeep);
        }
      }),

    dismissBackendToast: (id) =>
      set((state) => {
        state.backendToasts = state.backendToasts.filter((t) => t.id !== id);
      }),

    clearBackendToasts: () =>
      set((state) => {
        state.backendToasts = [];
      }),

    // ───── reset ─────
    resetAll: () =>
      set((state) => {
        state.sessions = {};
        state.rooms = {};
        state.agents = {};
        state.panorama = [];
        state.backendToasts = [];
      }),
  })),
);

// dev-only：把 store 暴露到 window，方便 DevTools console 直接查影子双写一致性
// 用法：useAppStore.getState().sessions[sid].chatMessages
if (import.meta.env.DEV) {
  (window as unknown as { useAppStore?: typeof useAppStore }).useAppStore = useAppStore;
}
