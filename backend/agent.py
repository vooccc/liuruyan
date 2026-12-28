"""
智能体核心 - 整合配置、记忆、LLM，实现对话和记忆更新
支持多智能体实例，每个智能体拥有独立的配置和记忆

v2: 记忆系统改造
- 对话历史溢出检测和自动裁剪
- 记忆上下文预算控制
- get_context_for_chat() 不再无限制加载
"""
from collections import OrderedDict
from typing import List, Dict, AsyncIterator, Optional, Any, Awaitable, Callable
from contextvars import ContextVar
import asyncio
import json
import logging
import os
import threading
import uuid
from datetime import datetime
import re

logger = logging.getLogger(__name__)

# 任务级「纯净盲审」开关：为 True 时跳过历史记忆（MEMORY.md / 命名空间记忆）与跨会话感知注入，
# 保证同进程并发会话互不串味、零单例实例态污染。
_skip_memory_context_var: ContextVar[bool] = ContextVar(
    "_skip_memory_context_var",
    default=False,
)

from .config import get_config_loader
from .memory_manager import (
    get_memory_manager,
    estimate_tokens,
    estimate_history_tokens,
    align_cutoff_to_round_boundary,
    slim_history_tool_results,
    slim_history_epoch_pinned,
    resolve_conversation_thresholds,
    resolve_keep_recent_token_budget,
    HISTORY_SLIM_PROTECT_RECENT,
    CONVERSATION_KEEP_RECENT_MIN,
    CONVERSATION_KEEP_RECENT_TOKEN_BUDGET,
    CONVERSATION_KEEP_RECENT_WARNING,
    CONVERSATION_KEEP_RECENT_OVERFLOW,
)
from .llm_client import get_llm_client, _active_call_config_var
from .providers.capabilities import infer_context_length
from .context_checkpoint import make_context_checkpoint
from .runtime_protocol import build_runtime_trace_event
from .skill_loader import get_skill_loader
from .agent_config import get_agent_manager
from .memory_refiner_v2 import MemoryRefinerV2
from .llm_adapters import (
    history_entry_to_openai_std,
    normalize_history_to_openai_std,
    to_anthropic_messages,
    to_openai_messages,
    infer_provider_kind,
    ProviderKind,
)


def _advance_history_index_by_non_system(
    history: List[Dict[str, Any]],
    start_index: int,
    non_system_count: int,
) -> int:
    """把压缩器的非 system 覆盖数映射回原始 transcript 历史索引。"""
    index = max(0, min(start_index, len(history)))
    remaining = max(0, int(non_system_count or 0))
    while index < len(history) and remaining > 0:
        if history[index].get("role") != "system":
            remaining -= 1
        index += 1
    return index


_PROMPT_SECTION_SEPARATOR = "\n\n---\n\n"

# 每个 session 独立的 Epoch-Pinned 微压缩截断点：(covered_message_count, pinned_cutoff)。
# 有界 dict（最多 512 个活跃 session），不挂在 Agent 单例上以遵循并发隔离红线。
_SESSION_SLIM_EPOCHS: Dict[str, tuple[int, int]] = {}
_MAX_SLIM_EPOCHS = 512

# 会话级前缀快照（Phase 0 KV-Cache 动静分离）：
# 同一 session 在未切换项目/未触发检查点压缩/用户未手工编辑记忆前，冻结
# dynamic system 段与稳定记忆段，避免后台 MemoryRefinerV2 中途改写
# USER.md / REFLECTIONS.md / FACTS.md / GLOBAL.md 导致跨轮前缀缓存全部失效；
# 同时维护 surfaced_keys，避免每轮尾部挂载重复塞入已出现过的专题树叉。
_SESSION_CONTEXT_SNAPSHOTS: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_SESSION_SNAPSHOT_LOCK = threading.Lock()
_MAX_SESSION_SNAPSHOTS = 512
_RUNTIME_CONTEXT_OPEN = "<runtime-context>"
_RUNTIME_CONTEXT_CLOSE = "</runtime-context>"


def _get_or_init_session_snapshot(session_id: str, agent_id: str) -> Dict[str, Any]:
    with _SESSION_SNAPSHOT_LOCK:
        snap = _SESSION_CONTEXT_SNAPSHOTS.get(session_id)
        if snap is not None and snap.get("agent_id") == agent_id:
            _SESSION_CONTEXT_SNAPSHOTS.move_to_end(session_id)
            return snap
        snap = {
            "agent_id": agent_id,
            "workspace": None,
            "bound_ns": None,
            "dynamic_prompt": None,
            "stable_memory": None,
            "surfaced_keys": set(),
        }
        _SESSION_CONTEXT_SNAPSHOTS[session_id] = snap
        while len(_SESSION_CONTEXT_SNAPSHOTS) > _MAX_SESSION_SNAPSHOTS:
            _SESSION_CONTEXT_SNAPSHOTS.popitem(last=False)
        return snap


def invalidate_session_context_snapshot(
    session_id: Optional[str] = None,
    agent_id: Optional[str] = None,
) -> None:
    """失效会话级记忆/系统快照（用户手工编辑记忆、切换项目绑定或提交新检查点时调用）。"""
    with _SESSION_SNAPSHOT_LOCK:
        if session_id:
            _SESSION_CONTEXT_SNAPSHOTS.pop(session_id, None)
            return
        if agent_id:
            stale = [
                sid
                for sid, snap in _SESSION_CONTEXT_SNAPSHOTS.items()
                if snap.get("agent_id") == agent_id
            ]
            for sid in stale:
                _SESSION_CONTEXT_SNAPSHOTS.pop(sid, None)
            return
        _SESSION_CONTEXT_SNAPSHOTS.clear()


def _attach_tail_context_to_last_user(
    messages: List[Dict[str, Any]],
    tail_text: str,
    *,
    provider_kind: str = "openai_compat",
) -> bool:
    """以 append-only 方式把本轮易变上下文挂载到最后一条 user 消息尾部（零改写历史前缀）。

    不原地修改上游历史 dict / list 对象，防止污染调用方 conversation_history 或 transcript。
    """
    clean_tail = (tail_text or "").strip()
    if not clean_tail or not messages:
        return False

    target_idx = -1
    for i in range(len(messages) - 1, -1, -1):
        if isinstance(messages[i], dict) and messages[i].get("role") == "user":
            target_idx = i
            break
    if target_idx < 0:
        return False

    wrapped = f"{_RUNTIME_CONTEXT_OPEN}\n{clean_tail}\n{_RUNTIME_CONTEXT_CLOSE}"
    orig = messages[target_idx]
    content = orig.get("content")

    if provider_kind == "anthropic" or isinstance(content, list):
        if isinstance(content, list):
            new_blocks = list(content)
        elif isinstance(content, str) and content:
            new_blocks = [{"type": "text", "text": content}]
        else:
            new_blocks = []
        new_blocks.append({"type": "text", "text": wrapped})
        messages[target_idx] = {**orig, "content": new_blocks}
        return True

    base_str = str(content or "")
    combined = f"{base_str}\n\n{wrapped}" if base_str else wrapped
    messages[target_idx] = {**orig, "content": combined}
    return True


def _get_session_slim_cutoff(session_id: Optional[str], covered_count: int, tail_len: int) -> int:
    if not session_id:
        return 0
    entry = _SESSION_SLIM_EPOCHS.get(session_id)
    if entry is None:
        return 0
    saved_covered, saved_cutoff = entry
    if saved_covered != covered_count or saved_cutoff > tail_len:
        _SESSION_SLIM_EPOCHS.pop(session_id, None)
        return 0
    return saved_cutoff


def _set_session_slim_cutoff(session_id: Optional[str], covered_count: int, cutoff: int) -> None:
    if not session_id:
        return
    if len(_SESSION_SLIM_EPOCHS) >= _MAX_SLIM_EPOCHS and session_id not in _SESSION_SLIM_EPOCHS:
        # 弹出最早插入的 key（Python 3.7+ dict 保序）
        _SESSION_SLIM_EPOCHS.pop(next(iter(_SESSION_SLIM_EPOCHS)), None)
    _SESSION_SLIM_EPOCHS[session_id] = (covered_count, max(0, int(cutoff)))


def _compose_system_prompt_with_checkpoint(
    prompt_data: Dict[str, Any],
    checkpoint_summary: Optional[str],
) -> str:
    """把稳定检查点放在 static 之后、dynamic 之前，保护最长缓存前缀。"""
    if not isinstance(checkpoint_summary, str) or not checkpoint_summary.strip():
        return str(prompt_data.get("full") or "")
    parts = [
        str(prompt_data.get("static") or "").strip(),
        checkpoint_summary.strip(),
        str(prompt_data.get("dynamic") or "").strip(),
    ]
    return _PROMPT_SECTION_SEPARATOR.join(part for part in parts if part)


# ════════════════════════════════════════════════════════════════════════
# 工作模式检测：把"做事档位"的纪律从 SOUL 里的软规则，
# 升级成由代码触发的硬注入。
#
# 设计动机：
# SOUL.md 写的纪律是 always-on 但软强度，模型在长对话里会自然稀释。
# 这里通过"信号触发 → 追加 system_extra 块"把纪律重新强化到当前轮的
# 显著位置（system 末尾，离 user 消息最近 → 注意力权重更高）。
#
# 信号分两档：
#   强信号（必触发）：最近轮有 tool_call、本会话有 in_progress 任务
#   弱信号（关键词）：消息含工作动词 + 技术名词；情感词强时反而不触发
# ════════════════════════════════════════════════════════════════════════

# 工作动词：用户表达"想让 agent 干技术活"的动作词
_WORK_VERB_PATTERNS = [
    # 中文：典型委派句式
    r'帮我\s*(写|改|修|做|实现|查|看|分析|读|跑|测|调|排查|定位|优化|重构|部署|review|debug|fix|审|加|删|加上|去掉)',
    r'(写|改|修|实现|查|看|分析|读|跑|测|调|排查|定位|优化|重构|部署)\s*(下|个|一下|代码|脚本|函数|接口|文件|bug|错误|问题|报错|异常)',
    # 命令式句首
    r'^(写|改|修|实现|查|看|分析|读|跑|测|调|排查|定位|优化|重构|部署)',
    # 英文动词
    r'\b(implement|fix|debug|refactor|analyze|optimize|deploy|review|investigate|build)\b',
]

# 技术名词/格式：消息里含"明显的代码/技术内容"
_WORK_TECH_PATTERNS = [
    r'\b(bug|error|exception|traceback|stack|log|warning)\b',
    r'\.(py|ts|tsx|js|jsx|md|json|sh|css|html|yml|yaml|toml|sql|go|rs|java|cpp|h)(?!\w)',
    r'```',                        # 三反引号代码块
    r'`[^`\n]{3,}`',               # 行内反引号（>=3 字符避免误判中文标点）
    r'报错|报警|出错|异常|错误信息|栈|崩了|挂了|卡住|不工作',
    r'(/[A-Za-z0-9_.-]+){2,}',     # 路径形 /a/b/c
    r'[A-Za-z_][A-Za-z0-9_]*\([^)]*\)',  # 形如 func() 的调用
]

# 情感词：检测到强情感诉求时不进入工作模式（保持陪伴档位）
# 只有当工作信号同时也很强时（动词 + 技术词都齐）才覆盖
_EMOTIONAL_PATTERNS = [
    r'(心情|难受|开心|沮丧|郁闷|烦|累|想你|陪我|聊聊|抱抱|安慰|寂寞|心累)',
    r'(怎么办呀|怎么办啊|哎|嗯嗯|嘤嘤|呜呜)',
]


def _has_recent_tool_call(history: List[Dict], lookback: int = 4) -> bool:
    """扫描最近 N 条消息，判断是否存在 tool_use / tool_calls。

    兼容两种 provider 形态：
    - Anthropic：assistant.content 是 list[dict]，含 {type: 'tool_use'}
    - OpenAI std：assistant.tool_calls 顶层数组
    """
    if not history:
        return False
    for entry in reversed(history[-lookback:]):
        if entry.get('role') != 'assistant':
            continue
        # OpenAI std
        if entry.get('tool_calls'):
            return True
        # Anthropic content blocks
        content = entry.get('content')
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get('type') == 'tool_use':
                    return True
    return False


def _has_active_tasks(session_id: Optional[str]) -> int:
    """返回当前 session 内 in_progress 任务数（0 表示无）。
    任务工具不可用时返回 0，不影响主流程。"""
    if not session_id:
        return 0
    try:
        from .tools.builtin.task_tools import get_task_manager
        active = get_task_manager().list_tasks(
            status='in_progress',
            session_id=session_id,
        )
        return len(active)
    except Exception:
        return 0


def detect_work_mode(
    user_message: str,
    conversation_history: Optional[List[Dict]],
    session_id: Optional[str],
) -> tuple[bool, str]:
    """判断当前轮次是否进入"工作模式"。

    Returns:
        (is_work, reason): 是否激活 + 触发理由（'+' 拼接多个原因，便于日志诊断）
    """
    msg = (user_message or '').strip()
    reasons: List[str] = []

    # ── 强信号 ──
    if _has_recent_tool_call(conversation_history or []):
        reasons.append('recent_tool_call')
    n_active = _has_active_tasks(session_id)
    if n_active > 0:
        reasons.append(f'active_tasks={n_active}')

    # ── 弱信号（关键词）──
    has_verb = any(re.search(p, msg, re.IGNORECASE) for p in _WORK_VERB_PATTERNS)
    has_tech = any(re.search(p, msg, re.IGNORECASE) for p in _WORK_TECH_PATTERNS)
    has_emo = any(re.search(p, msg) for p in _EMOTIONAL_PATTERNS)

    # 反信号：情感优先——除非工作动词 + 技术词都明确才覆盖
    if has_emo and not (has_verb and has_tech) and not reasons:
        return False, 'emotional_priority'

    if has_verb:
        reasons.append('verb')
    if has_tech:
        reasons.append('tech')

    return (len(reasons) > 0), '+'.join(reasons) if reasons else 'none'


def build_fallback_work_hint(reason: str, available_tools: Optional[set] = None) -> str:
    """工作模式纪律的硬编码 fallback（无装备 discipline skill 时用）。

    available_tools: 该 agent 生效白名单（None = 全开 / 白名单读取失败时降级）。
    hint 引用的工具名按白名单过滤——提示词不能指挥模型调它没有的工具
    （极简档没有 multi_edit，自定义白名单可能连 grep 都没有）；
    某段全部是工具引用而工具都缺席时整段跳过，编号动态重排。
    """
    def has(*names: str) -> bool:
        return available_tools is None or any(n in available_tools for n in names)

    locate_lines: List[str] = []
    if has('read_file'):
        locate_lines.append('   - 改任何代码前先 read_file 看完整上下文，禁止凭记忆改')
    locate_pair: List[str] = []
    if has('fast_context_search'):
        locate_pair.append('定位未知代码/概念位置优先用 fast_context_search')
    if has('grep'):
        locate_pair.append('已知确切标识符或验证假设用 grep')
    if locate_pair:
        locate_lines.append('   - ' + '；'.join(locate_pair))
    if locate_lines:
        locate_lines.append('   - 不确定时 → 直接问用户，不要硬猜')

    call_lines: List[str] = []
    if has('fast_context_search'):
        call_lines.append('   - 独立的 read/grep 一次发多个，但 fast_context_search 严禁并发（单次只调一个）')
    if has('multi_edit'):
        call_lines.append('   - 批量改同一文件用 multi_edit')
    call_lines.append('   - 引用代码必须带绝对路径行号：@/path/to/file.py:123-130')

    sections: List[str] = []
    if locate_lines:
        sections.append('先定位再动手\n' + '\n'.join(locate_lines))
    sections.append(
        '最小修复原则\n'
        '   - 一个 bug 一行能解决就一行\n'
        '   - 不顺手重构、不顺手加注释、不主动加 emoji\n'
        '   - bug 修复和重构永远分开提交'
    )
    sections.append(
        '不发半成品\n'
        '   - 改完自检（AST/语法/最简测试）才能说"完成"\n'
        '   - 不在 except 里 pass 吞错——这是给未来挖坟\n'
        '   - 没全做完就说没全做完，不要含糊'
    )
    sections.append(
        '上游优先\n'
        '   - 同一 bug 上下游都能改时，改源头\n'
        '   - 下游 workaround 必须留 # WORKAROUND 注释说明真正问题'
    )
    if call_lines:
        sections.append('工具调用纪律\n' + '\n'.join(call_lines))

    body = '\n'.join(f'{i}. {section}' for i, section in enumerate(sections, start=1))
    return (
        '\n\n[工作模式启动]\n'
        f'信号：{reason}。下面是做事时不可妥协的纪律——不是建议，是底线。\n'
        '\n'
        f'{body}\n'
        '\n'
        '切回对话档位的信号：用户停止技术请求、转向情感/闲聊。'
        '工作模式与陪伴模式不冲突——干活时该温柔的语气依旧温柔，'
        '但纪律不让步。'
    )


def compute_context_breakdown(
    base_system: str,
    system_extra: str,
    messages: List[Dict],
    agent_id: Optional[str] = None,
    model_id: Optional[str] = None,
    context_length: Optional[int] = None,
    *,
    prompt_segments: Optional[Dict[str, Any]] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    use_tools: bool = True,
    session_id: Optional[str] = None,
    compaction_meta: Optional[Dict[str, Any]] = None,
    checkpoint_summary: str = "",
    round_num: int = 0,
) -> Dict[str, Any]:
    """估算本轮请求的上下文构成（v2 严格互斥分段 + 历史压缩水位），给前端圆环仪表盘。

    委托给 `backend.context_breakdown.compute_context_breakdown_v2`：
    - 跳过已由 `base_system` / `prompt_segments` 统计的主 system（messages[0]），消除重复计数；
    - 拆分工具定义、系统提示、压缩摘要、规则与技能、记忆上下文、对话消息、工具结果、动态注入；
    - 保留旧四键兼容（`extra` 镜像 `dynamic`，`total` 为互斥总和绝不重复加）。
    """
    from backend.context_breakdown import compute_context_breakdown_v2

    return compute_context_breakdown_v2(
        messages=messages,
        base_system=base_system or "",
        system_extra=system_extra or "",
        prompt_segments=prompt_segments,
        tools=tools,
        use_tools=use_tools,
        agent_id=agent_id,
        session_id=session_id,
        model_id=model_id,
        context_length=context_length,
        compaction_meta=compaction_meta,
        checkpoint_summary=checkpoint_summary,
        round_num=round_num,
    )


class Agent:
    """智能体（支持多实例 + 多会话）

    v3 改造要点:
    1. conversation_history 不再由 Agent 维护，每次调用由调用方传入
    2. chat() 支持传入 session_id，自动从 SessionManager 获取跨会话感知
    3. Agent 是无状态的 LLM 调用器，对话历史/情感/面具全部由 Session 管理
    """

    def __init__(self, agent_id: str = None, config_dir: str = None):
        """初始化智能体

        Args:
            agent_id: 智能体 ID，为 None 时使用 default
            config_dir: 全局配置目录（兼容旧版）
        """
        self.agent_id = agent_id or "default"
        self.config_loader = get_config_loader(config_dir)
        self.memory_manager = get_memory_manager(agent_id=self.agent_id)
        self.llm_client = get_llm_client()
        self.skill_loader = get_skill_loader()

        # 记忆提炼器（延迟初始化，避免未使用时创建）
        self._refiner: Optional[MemoryRefinerV2] = None
        self._refine_cooldowns: Dict[str, int] = {}  # 按 session_id 隔离的冷却计数器

        # 对话历史不再由 Agent 维护，保留仅为向后兼容
        # 调用方应通过 build_messages() 传入 history
        self.conversation_history: List[Dict[str, str]] = []

        # 系统提示（缓存）
        self._system_prompt: Optional[str] = None

        # v2 chain shim — lazy 创建（首次 chat 时）
        # 受 LIURUYAN_USE_V2_CHAIN 控制，默认 ON
        self._v2_lead: Optional[Any] = None

    @staticmethod
    def _should_use_v2_chain() -> bool:
        """v2 chain feature flag。LIURUYAN_USE_V2_CHAIN=0 时退回 v1，否则走 chain。"""
        return os.environ.get("LIURUYAN_USE_V2_CHAIN") != "0"

    def _build_run_context(self, *, session_id: Optional[str]) -> Any:
        """构造 v2 RunContext（每次 chat 新建，含新 run_id）。"""
        # 必须用短路径 liuruyan.*——长路径 backend.packages.harness.liuruyan.*
        # 会让同一文件加载成两个独立 module（ContextVar 不通）。
        # 详见 MEMORY feedback_harness_import_short_path_only.md
        from liuruyan.middlewares import RunContext
        return RunContext(
            user_id="local",  # 柳如烟单机无登录概念，固定值
            agent_id=self.agent_id,
            session_id=session_id or "",
            run_id=str(uuid.uuid4()),
            trace_id=None,
            channel="chat",
            request_id=None,
        )

    def _ensure_v2_lead(self) -> Any:
        """lazy 实例化 LeadAgent；chain list 不可变，per-Agent 缓存。

        C5-c-3：构造 summarizer DI 注入 LeadAgent；mw 09 在 flag
        ``LIURUYAN_SUMMARIZE_ACTIVATE=1`` 时调它做真摘要。
        """
        if self._v2_lead is None:
            # 短路径 import — 避免双 module 隐患（详见 MEMORY
            # feedback_harness_import_short_path_only.md）
            from liuruyan.agents import LeadAgent
            try:
                from backend.v2_summarizer import make_summarizer
                summarizer = make_summarizer(self.llm_client)
            except Exception:
                # summarizer 构造失败不阻断 LeadAgent；mw 09 退回 plan-only
                import logging as _logging
                _logging.getLogger(__name__).exception(
                    "[Agent._ensure_v2_lead] make_summarizer failed; "
                    "mw 09 will fall back to plan-only mode"
                )
                summarizer = None
            self._v2_lead = LeadAgent(self, summarizer=summarizer)
        return self._v2_lead

    def get_system_prompt(self, session_id: str = None) -> dict:
        """获取系统提示（带记忆上下文、技能和情感）

        v2: 不再在此处加载 MEMORY.md，避免重复注入
        MEMORY.md 由 memory_manager.get_context_for_chat() 统一管理

        v3: 新增 session_id 参数，用于注入跨会话感知

        v4: 注入社交关系信息，让角色知道其他角色的存在

        v5: 支持 Prompt Caching，返回 dict 格式
            - full: 完整提示词（用于非缓存模式）
            - static: 静态部分（可缓存）
            - dynamic: 动态部分（不缓存）
            - enable_caching: 是否启用缓存

        Returns:
            dict with keys: full, static, dynamic, enable_caching
        """
        prompt_data = self.config_loader.build_system_prompt(self.agent_id)
        _raw_persona_static = prompt_data.get("static") or ""
        _raw_persona_dynamic = prompt_data.get("dynamic") or ""
        _raw_static_items = list(prompt_data.get("static_items") or [])
        _raw_dynamic_items = list(prompt_data.get("dynamic_items") or [])
        _project_static_text = ""
        _rules_text = ""
        _wf_index = ""
        _codemap_text = ""

        # 注入 .lry/rules/ + workflow index 到 static prefix（保证 prompt cache 命中）。
        # 拼到 static 末尾、dynamic 之前——这样：
        # 1) AnthropicCachePlugin 仍能 startswith-match 整个扩展后的 static
        # 2) 同一项目下规则 / workflow 列表稳定时 cache 完整命中
        # 3) 切换 working_directory 到不同项目时 cache 自然 miss（预期行为）
        # workflow 只注入索引（name + description），完整步骤靠 get_project_workflow 按需取
        # 失败一律静默降级：.lry/ 是增强能力，不能阻塞主对话。
        # 详见 docs/lry_workspace_design.md §7.2
        try:
            from .lry_workspace import (
                load_codemap_pointer,
                load_project_rules,
                load_workflow_index,
                resolve_workspace_root,
            )

            _wd_root = resolve_workspace_root()
            if _wd_root is not None:
                _project_static_parts: list[str] = []
                _rules_text = load_project_rules(_wd_root) or ""
                if _rules_text:
                    _project_static_parts.append(_rules_text)
                _wf_index = load_workflow_index(_wd_root) or ""
                if _wf_index:
                    _project_static_parts.append(_wf_index)
                _codemap_text = load_codemap_pointer(_wd_root) or ""
                if _codemap_text:
                    _project_static_parts.append(_codemap_text)

                if _project_static_parts:
                    _project_static_text = "\n\n---\n\n".join(_project_static_parts)
                    prompt_data["static"] = (
                        prompt_data["static"]
                        + "\n\n---\n\n"
                        + _project_static_text
                    )
                    prompt_data["full"] = (
                        prompt_data["static"]
                        + "\n\n---\n\n"
                        + prompt_data["dynamic"]
                    )
        except Exception as _exc:
            logger.warning("[LRY_WORKSPACE] load_project_static failed: %s", _exc)

        enable_caching = prompt_data["enable_caching"]
        # 按变化频率升序收集附加上下文，并同步合并进 prompt_data["dynamic"] 和
        # prompt_data["full"] —— 彻底修复两处问题：
        # 1) 旧版仅拼到 base_prompt 而不入 dynamic，触发 checkpoint 压缩后这 7 段全部静默丢失；
        # 2) 准静态段（社交关系 / 技能清单 / MCP 路由）排在易变段（情绪 / 面具 / 跨会话）之前，
        #    最大化 OpenAI / DeepSeek / Gemini 的前缀缓存命中长度。
        semi_stable_extras: list[str] = []
        volatile_extras: list[str] = []
        _peer_summary_text = ""
        _skills_prompt_text = ""
        _routing_block_text = ""

        # 添加身份锚定与已结识伙伴极简索引（第一人称 Peer Memory；纯盲审跳过，陌生人不列出）
        if not _skip_memory_context_var.get():
            try:
                from .peer_impressions import build_peer_summary_prompt

                peer_summary = build_peer_summary_prompt(self.agent_id)
                if peer_summary:
                    _peer_summary_text = peer_summary.strip()
                    semi_stable_extras.append(_peer_summary_text)
            except Exception:
                logger.debug("[PROMPT] build_peer_summary_prompt skipped", exc_info=True)

        # 添加技能提示（基于角色装备槽，无装备则注入全局技能池）
        skills_prompt = self.skill_loader.get_skills_prompt(agent_id=self.agent_id)
        if skills_prompt:
            _skills_prompt_text = skills_prompt.strip()
            semi_stable_extras.append(_skills_prompt_text)

        # 工具路由提示：根据 MCP server 当前 running 状态动态注入。
        # 关掉某 server，对应 hint 自动消失；不改角色 .md 任何文件，零污染。
        try:
            from .mcp.controller import get_controller
            from .mcp.types import MCPServerState
            ctrl = get_controller()
            running = {
                sid for sid in ctrl.list_servers()
                if ctrl.get_status(sid).state == MCPServerState.RUNNING
            }
            hints: list[str] = []
            if "codegraph" in running:
                hints.append(
                    "**CodeGraph MCP**：调用链 / callers / callees / impact / trace / "
                    "跨文件符号上下文 / 项目结构索引。涉及代码理解、重构、影响分析、"
                    "找调用关系类问题，**优先用 `mcp__codegraph__codegraph_*`**——"
                    "比 grep / read_file 一行行翻快得多，比 code_intelligence 看得更结构化。"
                    "只有 CodeGraph 结果不够时再用 code_intelligence / grep 补充。"
                )
            if hints:
                routing_block = (
                    "## 代码分析工具路由\n\n"
                    + "\n\n".join(f"- {h}" for h in hints)
                    + "\n\n（这些工具关闭时此清单会自动消失，不必特别声明。）"
                )
                _routing_block_text = routing_block
                semi_stable_extras.append(routing_block)
        except Exception:
            pass  # 工具路由提示不是必需的

        # 添加跨会话感知提示（Phase 1；纯净盲审模式下跳过，避免跨会话信息干扰）
        if session_id and not _skip_memory_context_var.get():
            try:
                from .session import get_session_manager
                session_mgr = get_session_manager()
                # 尝试获取同步版本的感知信息（SessionManager 内存中直接可读）
                profile = session_mgr._profiles.get(self.agent_id)
                if profile:
                    peers = profile.get_peer_awareness(session_id)
                    if peers:
                        peer_lines = []
                        for p in peers:
                            status_text = "活跃中" if p["status"] == "active" else "空闲"
                            peer_lines.append(f'- "{p["title"]}" — {status_text}')
                        awareness_text = "\n".join(peer_lines)
                        volatile_extras.append(
                            f"## 跨会话感知\n\n【当前你还有其他对话正在进行】\n{awareness_text}\n\n你可以感知这些对话的存在，但不应提及它们的具体内容。"
                        )
            except Exception:
                pass  # 跨会话感知不是必需的

        # Phase 0 动静分离：
        # - dynamic（放入 system 前缀）只保留会话级准静态内容（伙伴印象 / 技能清单 / MCP 路由 /
        #   REFLECTIONS / USER / 粗时段），并按 session_id 冻结快照，防止后台 Refiner 写盘击穿缓存；
        # - volatile（跨会话感知等每轮易变上下文）单独返回由 build_messages
        #   以 append-only 方式挂在当轮 user 消息尾部，绝不污染历史对话前缀！
        stable_dynamic_parts = [
            *semi_stable_extras,
            *(
                [prompt_data["dynamic"].strip()]
                if (prompt_data.get("dynamic") or "").strip()
                else []
            ),
        ]
        combined_dynamic = "\n\n".join(p for p in stable_dynamic_parts if p)
        volatile_text = "\n\n".join(p for p in volatile_extras if p)

        from backend.token_estimation import approx_tokens as _approx_tokens

        _dyn_persona_tokens = _approx_tokens(_raw_persona_dynamic) + _approx_tokens(_peer_summary_text)
        _dyn_skills_tokens = _approx_tokens(_skills_prompt_text) + _approx_tokens(_routing_block_text)
        _dyn_system_items: list[dict] = list(_raw_dynamic_items)
        if _peer_summary_text:
            _dyn_system_items.append({"label": "伙伴印象索引", "tokens": _approx_tokens(_peer_summary_text)})
        _dyn_rules_items: list[dict] = []
        if _skills_prompt_text:
            _dyn_rules_items.append({"label": "技能清单", "tokens": _approx_tokens(_skills_prompt_text)})
        if _routing_block_text:
            _dyn_rules_items.append({"label": "MCP 工具路由", "tokens": _approx_tokens(_routing_block_text)})

        if session_id:
            snap = _get_or_init_session_snapshot(session_id, self.agent_id)
            with _SESSION_SNAPSHOT_LOCK:
                if snap.get("dynamic_prompt") is None:
                    snap["dynamic_prompt"] = combined_dynamic
                    snap["dynamic_breakdown"] = {
                        "persona_dynamic": _dyn_persona_tokens,
                        "skills_routing": _dyn_skills_tokens,
                        "system_items": _dyn_system_items,
                        "rules_items": _dyn_rules_items,
                    }
                else:
                    combined_dynamic = snap["dynamic_prompt"]
                    frozen_bd = snap.get("dynamic_breakdown")
                    if isinstance(frozen_bd, dict):
                        _dyn_persona_tokens = int(frozen_bd.get("persona_dynamic") or 0)
                        _dyn_skills_tokens = int(frozen_bd.get("skills_routing") or 0)
                        if isinstance(frozen_bd.get("system_items"), list):
                            _dyn_system_items = list(frozen_bd["system_items"])
                        if isinstance(frozen_bd.get("rules_items"), list):
                            _dyn_rules_items = list(frozen_bd["rules_items"])

        static_part = (prompt_data.get("static") or "").strip()
        if static_part and combined_dynamic:
            full_prompt = static_part + _PROMPT_SECTION_SEPARATOR + combined_dynamic
        else:
            full_prompt = static_part or combined_dynamic

        _static_persona_tokens = _approx_tokens(_raw_persona_static)
        _static_rules_tokens = _approx_tokens(_project_static_text)
        _static_rules_items: list[dict] = []
        if _rules_text:
            _static_rules_items.append({"label": "项目规则 (.lry/rules)", "tokens": _approx_tokens(_rules_text)})
        if _wf_index:
            _static_rules_items.append({"label": "工作流索引", "tokens": _approx_tokens(_wf_index)})
        if _codemap_text:
            _static_rules_items.append({"label": "代码地图指针", "tokens": _approx_tokens(_codemap_text)})

        return {
            "full": full_prompt,
            "static": prompt_data["static"],
            "dynamic": combined_dynamic,
            "volatile": volatile_text,
            "enable_caching": enable_caching,
            "breakdown_segments": {
                "system": _static_persona_tokens + _dyn_persona_tokens,
                "rules_skills": _static_rules_tokens + _dyn_skills_tokens,
                "system_items": [*_raw_static_items, *_dyn_system_items],
                "rules_items": [*_static_rules_items, *_dyn_rules_items],
            },
        }

    def get_memory_context_split(
        self,
        budget_tokens: int = 8000,
        session_id: Optional[str] = None,
        user_message: Optional[str] = None,
    ) -> tuple[str, str]:
        """获取拆分为「会话稳定段」与「本轮动态挂载段」的记忆上下文（Phase 0 KV-Cache 友好）。

        - 稳定段（GLOBAL.md + 绑定项目 FACTS.md + 树叉目录 + 其他项目索引）：按 session_id +
          bound_ns + workspace 冻结快照，后台 refiner 中途写盘不击穿前缀缓存；
        - 动态段（按本轮 user_message 摘取的相关树叉 + 本轮临时提及项目）：每轮新鲜计算，
          并按 session 级 surfaced_keys 去重，挂在当轮 user 尾部。
        """
        if _skip_memory_context_var.get():
            return "", ""

        effective_sid = session_id
        if effective_sid is None:
            try:
                from .llm_client import _current_session_id_var
                effective_sid = _current_session_id_var.get()
            except Exception:
                effective_sid = None

        session_ns, workspace = self._resolve_session_namespace(
            effective_sid, user_message=user_message
        )
        turn_ns = None
        if user_message:
            try:
                ns_manager = self.memory_manager.namespace_manager
                if ns_manager.is_active():
                    hit = ns_manager.resolve_from_text(user_message)
                    if hit and hit != session_ns:
                        turn_ns = hit
            except Exception:
                turn_ns = None

        self.memory_manager.prefetch(budget_tokens=budget_tokens)

        surfaced: Optional[set] = None
        cached_stable: Optional[str] = None
        snap: Optional[Dict[str, Any]] = None
        if effective_sid:
            snap = _get_or_init_session_snapshot(effective_sid, self.agent_id)
            with _SESSION_SNAPSHOT_LOCK:
                if (
                    snap.get("stable_memory") is not None
                    and snap.get("bound_ns") == session_ns
                    and snap.get("workspace") == workspace
                ):
                    cached_stable = snap["stable_memory"]
                    surfaced = set(snap.get("surfaced_keys") or ())
                else:
                    # 项目绑定或工作区变化 → 刷新稳定快照与已挂载去重集
                    snap["bound_ns"] = session_ns
                    snap["workspace"] = workspace
                    snap["stable_memory"] = None
                    snap["surfaced_keys"] = set()
                    surfaced = set()

        stable, turn_delta, newly_surfaced = self.memory_manager.get_context_for_chat_split(
            budget_tokens=budget_tokens,
            session_ns=session_ns,
            workspace=workspace,
            turn_ns=turn_ns,
            user_message=user_message,
            surfaced_keys=surfaced,
        )

        if effective_sid and snap is not None:
            with _SESSION_SNAPSHOT_LOCK:
                if cached_stable is not None:
                    stable = cached_stable
                else:
                    snap["stable_memory"] = stable
                if newly_surfaced:
                    snap.setdefault("surfaced_keys", set()).update(newly_surfaced)

        # v2 路径下记录系统实际要挂载的精确 <turn-memory> 后缀（零改写模型正文，供统计器精确区分用户正文与动态记忆）
        if effective_sid and self._should_use_v2_chain():
            try:
                from backend.session import get_session_manager
                from liuruyan.middlewares.user_memory_inject import (
                    _TURN_MEMORY_CLOSE,
                    _TURN_MEMORY_HEADER,
                    _TURN_MEMORY_OPEN,
                    defang_memory_tags,
                )

                clean_td = (turn_delta or "").strip()
                exact_tm_tail = (
                    f"{_TURN_MEMORY_OPEN}\n{_TURN_MEMORY_HEADER}{defang_memory_tags(clean_td)}\n{_TURN_MEMORY_CLOSE}"
                    if clean_td
                    else ""
                )
                get_session_manager().update_context_breakdown_prompt_segment(
                    effective_sid, "turn_memory_tail_text", exact_tm_tail
                )
            except Exception:
                pass

        return stable, turn_delta

    def get_memory_context(
        self,
        budget_tokens: int = 8000,
        session_id: Optional[str] = None,
        user_message: Optional[str] = None,
    ) -> str:
        """获取完整记忆上下文（兼容旧调用方，内部复用 get_memory_context_split）。"""
        stable, turn_delta = self.get_memory_context_split(
            budget_tokens=budget_tokens,
            session_id=session_id,
            user_message=user_message,
        )
        return "\n\n".join(p for p in (stable, turn_delta) if p)

    def _resolve_session_namespace(
        self,
        session_id: Optional[str],
        user_message: Optional[str] = None,
    ) -> tuple[Optional[str], Optional[str]]:
        """解析当前会话的项目命名空间与工作区目录。任何失败都静默降级
        为 (None, None) —— 命名空间注入是增强，不能阻塞主链路。"""
        try:
            if session_id is None:
                from .llm_client import _current_session_id_var
                session_id = _current_session_id_var.get()
            if not session_id:
                return None, None

            # SessionManager 内存态直读（get_session 是 async；_sessions 是
            # 全局扁平 dict，同步可读）。命中不了 → (None, None) 静默降级。
            from .session import get_session_manager
            session = get_session_manager()._sessions.get(session_id)
            if session is None:
                return None, None
            ns_manager = self.memory_manager.namespace_manager
            if ns_manager.is_active():
                return ns_manager.resolve_session_binding(
                    session, user_text=user_message, autobind=True
                )

            workspace = session.get_workspace_directory()
            return None, workspace
        except Exception:
            return None, None

    def get_active_context_length(self) -> Optional[int]:
        """返回本次调用实际模型的上下文窗口，供 v1/v2 压缩链共同使用。"""
        from .llm_client import _active_context_window_var

        cw_override = _active_context_window_var.get()
        if isinstance(cw_override, int) and cw_override > 0:
            return cw_override
        call_config = _active_call_config_var.get()
        if call_config is not None:
            ctx_len = getattr(call_config, "context_length", None)
            if isinstance(ctx_len, int) and ctx_len > 0:
                return ctx_len
            cfg_model = getattr(call_config, "model", None)
            if isinstance(cfg_model, str) and cfg_model:
                return infer_context_length(cfg_model)
        model = getattr(self.llm_client, "model", "")
        return infer_context_length(model if isinstance(model, str) else "")


    async def build_messages(
        self,
        user_message: str,
        session_id: str = None,
        conversation_history: List[Dict] = None,
        system_extra: str = None,
        recall_context: str = None,
        provider_kind: ProviderKind | None = None,
        user_message_already_in_history: bool = False,
        compression_progress: Optional[
            Callable[[Dict[str, Any]], Awaitable[None]]
        ] = None,
    ) -> tuple[list[dict], dict]:
        """构建消息列表（按 provider_kind 走对应 adapter 归一化）。

        Phase B/C/D/E 改造历程：
        - 老 build_messages（已删）扁平化 assistant content 为第一段 text，
          丢光所有 tool_use/tool_result blocks，导致跨轮 tool 记忆消失
        - Phase B/C 引入 build_messages_v2（flag 控制），双轨并行真机验证
        - Phase D 真机稳定后删 v1，v2 改名回 build_messages 成默认
        - Phase E (2026-05-20) 盘上 v1/v2 残留清零 → 删 normalize 内部 v1/v2
          分支 + 改名为 history_entry_to_openai_std

        归一化逻辑（v3 单格式）：
        1. 历史消息经过 history_entry_to_openai_std：v3 Anthropic content blocks
           拆成 OpenAI std 序列（assistant + 配套 tool messages）
        2. 按 provider_kind 选 adapter（anthropic → list[ContentBlock]，
           openai_compat → OpenAI std 扁平 string content）
        3. tool_calls 永远是顶层数组（不再嵌进 segments string）
        4. 盘上出现 v1/v2 老格式 → transcript.rebuild_conversation_history
           fail-fast，不再源头兑底

        Args:
            user_message: 用户消息
            session_id: 会话 ID
            conversation_history: 对话历史
            system_extra: 额外的 system 内容
            recall_context: 临时回忆上下文
            provider_kind: 推断 provider 类型（anthropic / openai_compat / unknown）
                为 None 时自动从配置推断
            compression_progress: 可选的异步进度回调；仅在真实触发上下文压缩时调用

        Returns:
            tuple[list[dict], dict]: (messages, prompt_cache_info)
        """

        prompt_data = self.get_system_prompt(session_id=session_id)
        base_system = prompt_data["full"]
        # Phase 0：本轮易变上下文统一收集到 turn_tail_parts，以 append-only 方式
        # 挂在最后一条 user 消息尾部，绝不改动 system 前缀击穿历史对话 KV-Cache。
        turn_tail_parts: list[str] = []
        _turn_tail_named: list[tuple[str, str]] = []
        _sys_extra_named: list[tuple[str, str]] = []
        if system_extra:
            _sys_extra_named.append(("场景附加指令", system_extra))
        volatile_prompt = str(prompt_data.get("volatile") or "").strip()
        if volatile_prompt:
            turn_tail_parts.append(volatile_prompt)
            _turn_tail_named.append(("跨会话感知", volatile_prompt))

        # cron 三件套 + sleep（FEATURE_CRON_TOOL 门控）
        _cron_env = os.getenv("FEATURE_CRON_TOOL", "")
        _cron_on = (_cron_env or "").strip().lower() in ("1", "true", "yes", "on")
        # 启动期诊断：第一次 build_messages 时输出一次，后续别刷屏
        if not getattr(self, "_cron_hint_logged", False):
            logger.debug("[CRON_HINT] FEATURE_CRON_TOOL=%r inject=%s", _cron_env, _cron_on)
            self._cron_hint_logged = True
        if _cron_on:
            cron_hint = (
                "\n\n[cron_create / cron_list / cron_delete / cron_set_enabled / sleep]"
                " 内置定时工具（非 OS cron/schtasks）。\n"
                "『每天/每周/定时/早 X 点』→ cron_create(recurring)；"
                "『明天/下周/一次性/提醒我』→ cron_create(once)。\n"
                "shell 措辞（echo/ls）也调它，prompt 转自然语言。"
                "想周期/轮询永远 cron_create，不要 sleep 等。\n"
                "查/删/停 → cron_list / cron_delete / cron_set_enabled。"
            )
            system_extra = (system_extra or "") + cron_hint
            _sys_extra_named.append(("定时工具指引", cron_hint))

        # 工作模式检测 → 硬注入纪律（FEATURE_WORK_MODE_HINT 门控，默认 ON）
        # 设计：SOUL.md 里的纪律是 always-on 软规则；这里在检测到"做事场景"时
        # 把纪律以更紧迫、更具体的形式重新塞进 system 末尾，强化注意力权重。
        # 启动期日志：第一次 build_messages 输出 hint 启用状态。
        _wmh_env = os.getenv("FEATURE_WORK_MODE_HINT", "1")
        _wmh_on = (_wmh_env or "").strip().lower() in ("1", "true", "yes", "on")
        if not getattr(self, "_wmh_logged", False):
            logger.debug("[WORK_MODE] FEATURE_WORK_MODE_HINT=%r inject=%s", _wmh_env, _wmh_on)
            self._wmh_logged = True
        is_work = False
        reason = ""
        if _wmh_on:
            is_work, reason = detect_work_mode(
                user_message=user_message,
                conversation_history=conversation_history,
                session_id=session_id,
            )
            if is_work:
                # 优先：用装备的 discipline skill 按角色/领域路由后拼接（互斥 stance + 领域条件触发）
                # 兜底：装备列表为空时，用硬编码 5 条作 fallback（保证任何角色
                # 进入工作模式都至少有纪律托底，不会裸奔）
                disciplines = self.skill_loader.get_equipped_disciplines(self.agent_id)
                if disciplines:
                    from .skill_loader import select_active_disciplines
                    try:
                        from backend.agent_config import get_agent_manager
                        _tuning = get_agent_manager().get_companion_tuning(self.agent_id)
                        _active_stance = _tuning.get("discipline_stance")
                    except Exception:
                        _active_stance = None

                    active_disciplines, route_meta = select_active_disciplines(
                        disciplines,
                        user_message=user_message,
                        conversation_history=conversation_history,
                        active_stance=_active_stance,
                    )
                    # 若角色只装了 domain 纪律且本轮全未命中，仍回退到 fallback 保证基本工作底线
                    if active_disciplines:
                        names = ', '.join(d.name for d in active_disciplines)
                        logger.info(
                            "[WORK_MODE] activated session=%s reason=%s disciplines=[%s] skipped_domains=%s skipped_stances=%s",
                            session_id,
                            reason,
                            names,
                            route_meta.get("skipped_domains"),
                            route_meta.get("skipped_stances"),
                        )
                        precedence_note = ""
                        if route_meta.get("active_stance") and route_meta.get("bases"):
                            precedence_note = (
                                f"优先级：本次激活档位「{route_meta['active_stance']}」与通用底座条款存在取舍冲突时，以激活档位为准。\n"
                            )
                        body = "\n\n---\n\n".join(d.content.strip() for d in active_disciplines)
                        work_hint = (
                            "\n\n[工作模式启动]\n"
                            f"信号：{reason}。已生效纪律：{names}。\n"
                            f"{precedence_note}"
                            "下面是做事时不可妥协的纪律——不是建议，是底线。\n\n"
                            f"{body}"
                        )
                    else:
                        try:
                            from backend.agent_config import get_agent_manager
                            _allowed = get_agent_manager().get_allowed_tools(self.agent_id)
                        except Exception:
                            _allowed = None
                        _avail = {str(t) for t in _allowed} if _allowed is not None else None
                        work_hint = build_fallback_work_hint(reason, _avail)
                else:
                    logger.warning(
                        "[WORK_MODE] activated session=%s reason=%s disciplines=<fallback hardcoded>",
                        session_id, reason,
                    )
                    # 白名单感知：hint 引用的工具名按该 agent 实际生效配置过滤
                    # （tool_preset 档位 / tools 白名单），避免指挥模型调它没有的工具
                    try:
                        from backend.agent_config import get_agent_manager
                        _allowed = get_agent_manager().get_allowed_tools(self.agent_id)
                    except Exception:
                        _allowed = None  # 读取失败降级为全开视图，hint 全量渲染
                    _avail = {str(t) for t in _allowed} if _allowed is not None else None
                    work_hint = build_fallback_work_hint(reason, _avail)
                # 工作模式按轮次动态开关，放当轮尾部挂载而非 system_extra，既保最高注意力权重又不击穿前缀缓存
                _clean_wh = work_hint.strip()
                turn_tail_parts.append(_clean_wh)
                _turn_tail_named.append(("工作模式纪律", _clean_wh))

        # Phase 2/3 陪伴态动态增强（表达短指令 + 按需境遇词条 Lorebook）：
        # 非工作模式时挂到 turn_tail_parts 末尾——紧贴最新 user 消息对抗长对话稀释、
        # 按需翻出境遇设定不常驻占 Token，同时绝不修改静态 system prompt，100% 保持历史 KV-Cache 命中。
        if not is_work:
            try:
                from .lorebook import build_lore_prompt_for_turn
                _lore_block, _lore_names = build_lore_prompt_for_turn(
                    self.agent_id,
                    user_message=user_message,
                    conversation_history=conversation_history,
                )
                if _lore_block:
                    logger.info(
                        "[LOREBOOK] matched agent=%s entries=%s",
                        self.agent_id,
                        _lore_names,
                    )
                    turn_tail_parts.append(_lore_block)
                    _turn_tail_named.append(("境遇词条 (Lorebook)", _lore_block))
            except Exception as _lore_exc:
                logger.debug("[LOREBOOK] match failed: %s", _lore_exc)

            try:
                from backend.agent_config import get_agent_manager
                _directive = (
                    get_agent_manager()
                    .get_companion_tuning(self.agent_id)
                    .get("response_directive")
                    or ""
                )
            except Exception:
                _directive = ""
            if _directive:
                _dir_block = (
                    "[陪伴表达短指令]\n"
                    f"{_directive}"
                )
                turn_tail_parts.append(_dir_block)
                _turn_tail_named.append(("陪伴表达指令", _dir_block))

        # 按需召回本轮提及的已结识伙伴完整印象卡（类 Lorebook，贴 user 消息尾部，零缓存击穿）
        if not _skip_memory_context_var.get():
            try:
                from .peer_impressions import build_peer_recall_for_turn

                _peer_recall, _peer_hits = build_peer_recall_for_turn(
                    self.agent_id,
                    user_message=user_message,
                )
                if _peer_recall:
                    logger.info(
                        "[PEER_MEMORY] recalled agent=%s peers=%s",
                        self.agent_id,
                        _peer_hits,
                    )
                    turn_tail_parts.append(_peer_recall)
                    _turn_tail_named.append(("伙伴完整印象", _peer_recall))
            except Exception as _peer_exc:
                logger.debug("[PEER_MEMORY] recall failed: %s", _peer_exc)

        # 注入 .lry/PROJECT_NOTES.md 到 system_extra（动态段，不缓存）。
        # 放在 system_extra 末尾、紧贴 user message 之前，注意力权重最高，
        # 跟 work_hint 同级。失败静默降级。
        try:
            from .lry_workspace import resolve_workspace_root, load_project_notes

            _wd_root = resolve_workspace_root()
            if _wd_root is not None:
                _notes_text = await asyncio.to_thread(load_project_notes, _wd_root)
                if _notes_text:
                    system_extra = (system_extra or "") + "\n\n" + _notes_text
                    _sys_extra_named.append(("项目笔记 (PROJECT_NOTES)", _notes_text))
        except Exception as _exc:
            logger.warning("[LRY_WORKSPACE] load_project_notes failed: %s", _exc)

        # 在拼装主 system 之前加载检查点。稳定顺序固定为：
        # static -> checkpoint -> dynamic -> system_extra。
        # 这样新增一轮消息只会改变尾部；已有 static/checkpoint 前缀仍可命中缓存。
        raw_history = list(
            conversation_history
            if conversation_history is not None
            else self.conversation_history
        )
        checkpoint = None
        checkpoint_manager = None
        covered_message_count = 0
        if session_id:
            try:
                from .living_session_memory import cancel_idle_compact
                cancel_idle_compact(session_id)
            except Exception:
                pass
        if session_id and raw_history:
            try:
                from .session import get_session_manager

                checkpoint_manager = get_session_manager()
                checkpoint = await checkpoint_manager.load_context_checkpoint(
                    session_id,
                    raw_history,
                )
            except Exception:
                logger.warning(
                    "[CONTEXT_CHECKPOINT] load failed session=%s",
                    session_id,
                    exc_info=True,
                )
                checkpoint = None

        active_checkpoint_summary = (
            str((checkpoint or {}).get("summary") or "").strip() or None
        )
        if checkpoint is not None:
            covered_message_count = int(
                checkpoint.get("covered_message_count") or 0
            )

        base_system = _compose_system_prompt_with_checkpoint(
            prompt_data,
            active_checkpoint_summary,
        )
        if system_extra:
            system_content = f"{base_system}\n\n{system_extra}"
        else:
            system_content = base_system

        messages: list[dict] = []
        primary_system_message = None
        if system_content:
            primary_system_message = {"role": "system", "content": system_content}
            messages.append(primary_system_message)

        # 记忆上下文（Phase 0 动静分离）：
        # - 稳定记忆段（GLOBAL + 绑定项目卡 + 树叉目录 + 其他项目索引）放 system 前缀（会话内冻结）；
        # - 本轮动态段（相关树叉 + 临时提及项目）挂当轮 user 尾部，绝不打穿历史 KV-Cache。
        # v2 chain ON 时由 LeadAgent._build_state + mw 03 UserMemoryInject 统一负责双轨注入。
        if not self._should_use_v2_chain():
            stable_mem, delta_mem = self.get_memory_context_split(
                session_id=session_id, user_message=user_message
            )
            if stable_mem or delta_mem:
                from liuruyan.middlewares.user_memory_inject import (
                    MEMORY_CONTEXT_PREFIX,
                    defang_memory_tags,
                )
                if stable_mem:
                    messages.append({
                        "role": "system",
                        "content": MEMORY_CONTEXT_PREFIX + defang_memory_tags(stable_mem),
                    })
                if delta_mem:
                    _delta_mem_block = f"## 本轮动态补充记忆（仅本轮参考）\n\n{defang_memory_tags(delta_mem)}"
                    turn_tail_parts.append(_delta_mem_block)
                    _turn_tail_named.append(("本轮动态记忆", _delta_mem_block))

        # 临时回忆上下文：每轮变化，同样走尾部挂载不击穿前缀缓存
        if recall_context:
            _recall_block = f"## 本轮临时回忆到的历史片段（仅用于回答这一次回忆请求）\n\n{recall_context}"
            turn_tail_parts.append(_recall_block)
            _turn_tail_named.append(("临时回忆片段", _recall_block))

        # 对话历史：transcript 原文与模型工作上下文分轨。
        # checkpoint 只替代已覆盖前缀进入模型，不修改 raw_history / transcript。
        history_tail = raw_history[covered_message_count:]

        # 缓存友好的 Epoch-Pinned 微压缩（Append-Only Prefix Preserving）：
        # 旧版每轮无条件跑基于 dist=n-1-idx 的滑动 slim_history_tool_results()，
        # 导致每发一句话就改写中间历史字节，直接打穿 10万~25万 tokens 的前缀 KV-Cache。
        # 新策略：
        # 1) 先按当前已钉死的 pinned_cutoff 做确定性瘦身（[0:cutoff] 永远恒定，[cutoff:] 纯追加）；
        # 2) 仅当总 token 逼近 warning 阈值时，才一次性把 pinned_cutoff 推进到 n - protect_recent
        #    并重算——既防单条/多轮爆窗误触 LLM 压缩，又让两次水位之间连续 20-50 轮保持 95%+ 缓存命中。
        context_length = self.get_active_context_length()
        warning_threshold, _ = resolve_conversation_thresholds(context_length)
        pinned_cutoff = _get_session_slim_cutoff(session_id, covered_message_count, len(history_tail))
        slimmed_tail = slim_history_epoch_pinned(history_tail, pinned_cutoff=pinned_cutoff)

        candidate_tokens = estimate_history_tokens(slimmed_tail)
        if active_checkpoint_summary:
            candidate_tokens += estimate_tokens(active_checkpoint_summary)
        if candidate_tokens >= warning_threshold and len(history_tail) > HISTORY_SLIM_PROTECT_RECENT:
            raw_new_cutoff = len(history_tail) - HISTORY_SLIM_PROTECT_RECENT
            aligned_cutoff = align_cutoff_to_round_boundary(history_tail, raw_new_cutoff)
            new_cutoff = max(pinned_cutoff, aligned_cutoff)
            if new_cutoff > pinned_cutoff:
                slimmed_tail = slim_history_epoch_pinned(history_tail, pinned_cutoff=new_cutoff)
                _set_session_slim_cutoff(session_id, covered_message_count, new_cutoff)
        history = list(slimmed_tail)

        # 溢出检测（基于已瘦身的 history）
        # checkpoint 虽然位于主 system 中，仍必须计入预算。
        budget_history = list(history)
        if active_checkpoint_summary:
            budget_history.insert(0, {
                "role": "system",
                "content": active_checkpoint_summary,
            })
        overflow = self.memory_manager.check_conversation_overflow(
            budget_history,
            context_length=context_length,
        )
        _last_compaction_check = overflow
        keep_recent = None
        if overflow["status"] == "overflow":
            keep_recent = CONVERSATION_KEEP_RECENT_OVERFLOW
        elif overflow["status"] == "warning":
            keep_recent = CONVERSATION_KEEP_RECENT_WARNING

        keep_budget = resolve_keep_recent_token_budget(overflow.get("threshold_max"))
        non_system_tail_count = sum(1 for item in slimmed_tail if item.get("role") != "system")

        # Rapid Refill 冷却 + 空转保护：
        # 1) 刚压缩过不到 2 轮（新增 < 4 条非 system 消息）时，不再在 warning 线重复压；
        # 2) 若尾部消息数 <= CONVERSATION_KEEP_RECENT_MIN（没有旧消息可摘要）且处于真实大载荷场景，
        #    改为对除最新一条外的旧工具载荷做内存中安全瘦身，绝不空转触发假压缩通知。
        if keep_recent is not None:
            prev_recent_count = (checkpoint or {}).get("recent_non_system_count")
            if (
                overflow["status"] == "warning"
                and isinstance(prev_recent_count, int)
                and prev_recent_count > 0
                and (non_system_tail_count - prev_recent_count) < 4
            ):
                keep_recent = None
            elif (
                non_system_tail_count <= CONVERSATION_KEEP_RECENT_MIN
                and int(overflow.get("tokens") or 0) > CONVERSATION_KEEP_RECENT_TOKEN_BUDGET
            ):
                history = slim_history_tool_results(
                    history_tail,
                    max_result_tokens=800,
                    protect_recent=1,
                    intermediate_recent=2,
                    max_tier2_message_tokens=4_000,
                    max_tier2_tool_use_tokens=3_000,
                    max_tier1_giant_message_tokens=max(8_000, keep_budget // 2),
                )
                keep_recent = None

        if keep_recent is not None:
            if compression_progress is not None:
                try:
                    await compression_progress({
                        "type": "system_notice",
                        "kind": "context_compaction_started",
                        "content": "正在把较早的对话整理为精简摘要…",
                        "payload": {
                            "status": overflow["status"],
                            "tokens_before": overflow.get("tokens"),
                            "threshold_warning": overflow.get("threshold_warning"),
                            "threshold_max": overflow.get("threshold_max"),
                        },
                    })
                except Exception:
                    logger.debug("context compaction start notification failed", exc_info=True)

            compression = await self.memory_manager.compress_conversation_history_detailed(
                slimmed_tail,
                self.llm_client,
                keep_recent=keep_recent,
                prior_summary=active_checkpoint_summary,
                original_non_system_count=sum(
                    1 for item in raw_history if item.get("role") != "system"
                ),
                token_budget=keep_budget,
            )
            history = compression.history

            # 成功摘要进入主 system 的稳定 checkpoint 段；fallback 可能把旧检查点
            # 临时塞回 history。两种情况都从 history 中移除同一份摘要，避免重复发送。
            if compression.summary_note is not None:
                active_checkpoint_summary = str(
                    compression.summary_note.get("content") or ""
                ).strip() or active_checkpoint_summary
            if active_checkpoint_summary:
                for index, item in enumerate(history):
                    if (
                        item.get("role") == "system"
                        and str(item.get("content") or "").strip()
                        == active_checkpoint_summary
                    ):
                        history.pop(index)
                        break

            # 压缩保活：若有活跃执行计划（pending / in_progress），追加到检查点摘要尾部，
            # 避免上下文压缩后模型遗忘当前进度（无需额外的 todo_read 工具）。
            if session_id and compression.summary_note is not None and active_checkpoint_summary:
                try:
                    from .tools.builtin.task_tools import (
                        format_todos_for_context,
                        get_task_manager,
                    )
                    _active_plan_text = format_todos_for_context(
                        get_task_manager().list_tasks(session_id=session_id),
                        current_agent_id=self.agent_id,
                    )
                    if _active_plan_text and _active_plan_text not in active_checkpoint_summary:
                        active_checkpoint_summary = (
                            f"{active_checkpoint_summary}\n\n{_active_plan_text}"
                        )
                except Exception:
                    logger.debug("append active todos to compact summary failed", exc_info=True)

            # 仅成功摘要才持久化；LLM 摘要失败时沿用本轮 trim 兜底，下一轮可重试，
            # 绝不把信息不完整的裁剪说明固化成长期检查点。
            if (
                checkpoint_manager is not None
                and session_id
                and compression.summary_note is not None
                and compression.covered_non_system_count > 0
            ):
                new_covered_count = _advance_history_index_by_non_system(
                    raw_history,
                    covered_message_count,
                    compression.covered_non_system_count,
                )
                old_generation = int((checkpoint or {}).get("generation") or 0)
                active_call = _active_call_config_var.get()
                summary_model = (
                    getattr(active_call, "model", None)
                    or getattr(self.llm_client, "model", None)
                )
                provisional_budget_history = list(history)
                if active_checkpoint_summary:
                    provisional_budget_history.insert(0, {
                        "role": "system",
                        "content": active_checkpoint_summary,
                    })
                provisional_after = self.memory_manager.check_conversation_overflow(
                    provisional_budget_history,
                    context_length=context_length,
                )
                candidate = make_context_checkpoint(
                    session_id=session_id,
                    history=raw_history,
                    covered_message_count=new_covered_count,
                    covered_non_system_count=sum(
                        1
                        for item in raw_history[:new_covered_count]
                        if item.get("role") != "system"
                    ),
                    summary=active_checkpoint_summary or compression.summary_note["content"],
                    summary_data=compression.summary_data,
                    generation=old_generation + 1,
                    summary_model=summary_model,
                    tokens_before=overflow.get("tokens"),
                    tokens_after=provisional_after.get("tokens"),
                    recent_non_system_count=compression.recent_non_system_count,
                )
                try:
                    committed = await checkpoint_manager.commit_context_checkpoint(
                        session_id,
                        candidate,
                        raw_history,
                    )
                except Exception:
                    logger.warning(
                        "[CONTEXT_CHECKPOINT] commit failed session=%s",
                        session_id,
                        exc_info=True,
                    )
                    committed = None

                if committed is not None:
                    checkpoint = committed
                    # 压缩边界推进后失效本会话快照：释放已压缩历史中的 surfaced_keys 去重集，
                    # 并让下一轮顺势刷新已沉淀的稳定记忆与画像（不额外多付一次 cache miss）。
                    invalidate_session_context_snapshot(session_id=session_id)
                    # 并发压缩时 commit 可能返回已存在的同源/更前进版本。
                    # 当前请求也改用已提交的字节，保证下一轮前缀完全一致。
                    committed_count = int(
                        committed.get("covered_message_count") or 0
                    )
                    active_checkpoint_summary = str(
                        committed.get("summary") or ""
                    ).strip() or active_checkpoint_summary
                    history = slim_history_epoch_pinned(
                        raw_history[committed_count:],
                        pinned_cutoff=0,
                    )
                    if len(history) > 1 and estimate_history_tokens(history) > int(keep_budget * 1.5):
                        history = slim_history_tool_results(
                            raw_history[committed_count:],
                            max_result_tokens=800,
                            protect_recent=1,
                            intermediate_recent=2,
                            max_tier2_message_tokens=4_000,
                            max_tier2_tool_use_tokens=3_000,
                            max_tier1_giant_message_tokens=max(8_000, keep_budget // 2),
                        )

            final_budget_history = list(history)
            if active_checkpoint_summary:
                final_budget_history.insert(0, {
                    "role": "system",
                    "content": active_checkpoint_summary,
                })
            after = self.memory_manager.check_conversation_overflow(
                final_budget_history,
                context_length=context_length,
            )
            _last_compaction_check = after
            if compression_progress is not None:
                try:
                    await compression_progress({
                        "type": "system_notice",
                        "kind": "context_compaction_completed",
                        "content": "较早的对话已整理，正在继续回答。",
                        "payload": {
                            "tokens_before": overflow.get("tokens"),
                            "tokens_after": after.get("tokens"),
                            "message_count_after": len(history),
                        },
                    })
                except Exception:
                    logger.debug("context compaction completion notification failed", exc_info=True)

        # 压缩可能在本轮生成或并发复用一个更新的检查点；正式调用模型前再次渲染
        # 主 system，确保本轮立即使用 static -> checkpoint -> dynamic 的稳定顺序。
        refreshed_base_system = _compose_system_prompt_with_checkpoint(
            prompt_data,
            active_checkpoint_summary,
        )
        refreshed_system_content = (
            f"{refreshed_base_system}\n\n{system_extra}"
            if system_extra
            else refreshed_base_system
        )
        if refreshed_system_content:
            if primary_system_message is None:
                primary_system_message = {
                    "role": "system",
                    "content": refreshed_system_content,
                }
                messages.insert(0, primary_system_message)
            else:
                primary_system_message["content"] = refreshed_system_content

        # 推断 provider_kind（未指定时自动推断）。
        # 优先级（2026-05-12 半截迁移补完）：
        #   1. ContextVar `_active_call_config_var`（chat handler `use_call_config` 注入）
        #      —— per-task 隔离，并发安全，跟 LLMClient._get_api_client / _get_effective_model
        #      读 cfg 的路径对齐。**这是新代码该走的路**。
        #   2. fallback：`self.llm_client` 单例字段（老路径；启动后没人 set_model 时
        #      就一直是 models.json 默认值，会跟当前 chat 真实路由对不上 ——
        #      事故 2026-05-12：用户切到 anthropic 反代但 LLMClient 单例字段还停在启动
        #      默认的 openai_chat，导致 build_messages 误判 provider_kind=openai_compat、
        #      image_ref 被退化为文字 placeholder、模型脑补幻觉描述图片。
        #      详见 docs/architecture_spec.md）。
        # 测试覆盖：tests_core/test_agent_build_messages.py::TestAutoProviderInferFromContextVar
        if provider_kind is None:
            cc = _active_call_config_var.get()
            if cc is not None:
                # 自定义 provider（如 custom-*）不在内置 ProviderRegistry 中，
                # 非算力虚拟通道优先采用 CallModelConfig.transport 这一权威协议字段，
                # 避免 infer_provider_kind 退回按模型名子串猜（例如 anthropic_messages + gpt-*
                # 误判为 openai_compat，或 openai_chat/openai_responses + claude-* 误判为 anthropic）。
                _is_pro = False
                try:
                    from backend.compute_accounts.models_provider import is_pro_provider
                    _is_pro = is_pro_provider(cc.provider_id)
                except Exception:
                    pass
                if not _is_pro:
                    _tr = (getattr(cc, "transport", "") or "").strip().lower()
                    if _tr == "anthropic_messages":
                        provider_kind = "anthropic"
                    elif _tr in ("openai_chat", "openai_responses"):
                        provider_kind = "openai_compat"
                if provider_kind is None:
                    provider_kind = infer_provider_kind(
                        model=cc.model or "",
                        provider=cc.provider_id or "",
                        endpoint=cc.base_url or "",
                    )
            else:
                llm = self.llm_client
                provider_kind = infer_provider_kind(
                    model=getattr(llm, "model", "") or "",
                    provider=getattr(llm, "provider", "") or "",
                    endpoint=getattr(llm, "base_url", "") or "",
                )

        # 历史消息归一化：normalize_history_to_openai_std 处理：
        # 1. 多轮折叠的 assistant + user(tool_result) 按真实轮次还原为交替序列
        # 2. 单轮 assistant content=list[ContentBlock] → OpenAI std (content + tool_calls)
        # 3. user content=list[tool_result blocks] → 拆成 N 条 role=tool
        # 4. 纯文本 / 多模态 user/assistant/system 透传
        normalized_history = normalize_history_to_openai_std(history)

        # vision 跨轮持久化（Stage 1b + 多模态延迟图像投递机制）：transcript 里 image
        # base64 被换成轻量 image_ref（按 sha256 内容寻址），喂给 LLM 前在
        # 这里统一 reinflate 回真 image block。
        #
        # 流派 2 后 image_ref 主要出现在独立 user message.content 里
        # （多模态延迟图像投递机制 新写盘格式：image 拆出来单独成一条 user message）；
        # 老 transcript 还可能在 tool_result.content 里 —— reinflate 一并处理。
        #
        # 协议适配：
        # - Anthropic 路径：reinflate 完直接喂给模型（image block 是原生格式）
        # - OpenAI 路径：reinflate 完后 to_openai_messages 在 user 分支把
        #   image block 转 image_url（OpenAI vision 协议）。模型本身不支持
        #   vision 时由模型 / 反代自行拒绝，agent 层不做能力探测。
        from .attachments import reinflate_image_refs_in_content
        for nm in normalized_history:
            content = nm.get("content")
            if isinstance(content, list):
                new_content, _missed = reinflate_image_refs_in_content(content, self.agent_id)
                nm["content"] = new_content

        # 按 provider 路由到对应 adapter
        if provider_kind == "anthropic":
            # to_anthropic_messages 返回 (system_str, anthropic_messages)
            # system_str 是从 normalized_history 中提取的 system 消息（通常为 None，
            # 因为 build_messages 自己已经处理 system，history 里不含 system）
            extra_system, anthropic_messages = to_anthropic_messages(normalized_history)
            if extra_system and messages and messages[0].get("role") == "system":
                # 把 adapter 提取的额外 system 合并进首个 system 消息
                messages[0]["content"] = (
                    messages[0]["content"] + "\n\n" + extra_system
                )
            messages.extend(anthropic_messages)
        else:
            # openai_compat / unknown → openai_compat adapter（返回纯 list）
            # 当下游目标是原生支持 video_ref / input_audio 的适配器（OpenAI Responses /
            # Codex / Google Antigravity Gemini）时保留原生媒体块，避免跨轮回放被提前降级。
            preserve_native_media = False
            cc_active = _active_call_config_var.get()
            if cc_active is not None:
                pid_l = (getattr(cc_active, "provider_id", "") or "").lower()
                tr_l = (getattr(cc_active, "transport", "") or "").lower()
                burl_l = (getattr(cc_active, "base_url", "") or "").lower()
                mod_l = (getattr(cc_active, "model", "") or "").lower()
                if (
                    tr_l == "openai_responses"
                    or pid_l in ("codex", "google", "google-antigravity")
                ):
                    preserve_native_media = True
                elif pid_l == "openai" or "api.openai.com" in burl_l:
                    try:
                        from liuruyan.llm.clients.openai_responses import model_supports_responses_video_read
                        if model_supports_responses_video_read(mod_l):
                            preserve_native_media = True
                    except Exception:
                        pass
            openai_messages = to_openai_messages(
                normalized_history,
                preserve_native_media=preserve_native_media,
            )
            messages.extend(openai_messages)

        # 追加用户消息（已被 caller 提前持久化到 conversation_history 时跳过，
        # 避免 history 末尾 + 这里 append 造成的双 user 消息——主要用于 main.py /chat
        # inline 路径的 user 消息提前持久化方案，解决并发乱序 / 失忆 bug）
        if not user_message_already_in_history:
            messages.append({"role": "user", "content": user_message})

        # 活跃执行计划注入（尾部挂载，不破坏历史 KV-Cache 前缀；仅存在 pending/in_progress 时生效）
        if session_id:
            try:
                from .tools.builtin.task_tools import (
                    format_todos_for_context,
                    get_task_manager,
                )
                _session_todos = get_task_manager().list_tasks(session_id=session_id)
                _todo_ctx = format_todos_for_context(
                    _session_todos,
                    current_agent_id=self.agent_id,
                )
                if _todo_ctx:
                    turn_tail_parts.append(_todo_ctx)
                    _turn_tail_named.append(("活跃执行计划 (Todo)", _todo_ctx))
            except Exception:
                logger.debug("inject active todos into turn tail failed", exc_info=True)

        # Phase 0 尾部挂载：把本轮易变上下文（情绪/面具/跨会话感知/收件箱/工作模式/临时回忆/
        # v1 路径下的本轮动态记忆）附加到最后一条 user 消息尾部，历史前缀 100% 字节不变。
        _runtime_tail_wrapped = ""
        if turn_tail_parts:
            _joined_tail = "\n\n".join(p for p in turn_tail_parts if p).strip()
            if _joined_tail and _attach_tail_context_to_last_user(
                messages,
                _joined_tail,
                provider_kind=str(provider_kind or "openai_compat"),
            ):
                _runtime_tail_wrapped = (
                    f"{_RUNTIME_CONTEXT_OPEN}\n{_joined_tail}\n{_RUNTIME_CONTEXT_CLOSE}"
                )

        prompt_cache_info = {
            "enable_caching": prompt_data["enable_caching"],
            "static": prompt_data["static"],
            "dynamic": prompt_data["dynamic"],
            "context_checkpoint": active_checkpoint_summary or "",
        }

        # 上下文构成估算：写进会话内存态，record_token_usage 发 SSE 时附带；
        # 同时保存静态分段与压缩元信息，供 tool_loop_runner 每轮发请求前结合真实
        # tools、v2 中间件注入与轮中微压缩实时刷新。
        if session_id:
            try:
                from backend.runtime_model_config import _resolve_runtime_model_id
                from backend.token_estimation import approx_tokens as _approx_tokens

                _cc = _active_call_config_var.get()
                _model_id = (
                    _cc.model if _cc is not None and getattr(_cc, "model", None) else None
                ) or _resolve_runtime_model_id(agent_id=self.agent_id)
                _active_ctx_len = self.get_active_context_length()

                _pseg = prompt_data.get("breakdown_segments") if isinstance(prompt_data, dict) else None
                _base_sys_tok = (
                    int(_pseg.get("system") or 0)
                    if isinstance(_pseg, dict)
                    else _approx_tokens(refreshed_base_system or "")
                )
                _base_rules_tok = (
                    int(_pseg.get("rules_skills") or 0)
                    if isinstance(_pseg, dict)
                    else 0
                )
                _checkpoint_tok = _approx_tokens(active_checkpoint_summary or "")
                _sys_extra_tok = _approx_tokens(system_extra or "")

                _sys_items = list(_pseg.get("system_items") or []) if isinstance(_pseg, dict) else []
                _rules_items = list(_pseg.get("rules_items") or []) if isinstance(_pseg, dict) else []
                for _lbl, _txt in _sys_extra_named:
                    _t = _approx_tokens(_txt)
                    if _t > 0:
                        _rules_items.append({"label": _lbl, "tokens": _t})
                _dyn_items = [
                    {"label": _lbl, "tokens": _approx_tokens(_txt)}
                    for _lbl, _txt in _turn_tail_named
                    if _txt and _approx_tokens(_txt) > 0
                ]

                _prompt_segments = {
                    "system": _base_sys_tok,
                    "checkpoint": _checkpoint_tok,
                    "rules_skills": _base_rules_tok + _sys_extra_tok,
                    "primary_system_text": refreshed_system_content or "",
                    "runtime_tail_text": _runtime_tail_wrapped,
                    "turn_memory_tail_text": "",
                    "system_items": _sys_items,
                    "rules_items": _rules_items,
                    "dynamic_items": _dyn_items,
                }
                _compaction_meta = {
                    "count": int((checkpoint or {}).get("generation") or 0),
                    "last_tokens_before": (checkpoint or {}).get("tokens_before"),
                    "last_tokens_after": (checkpoint or {}).get("tokens_after"),
                    "covered_messages": int((checkpoint or {}).get("covered_message_count") or 0),
                    "last_decision_tokens": _last_compaction_check.get("tokens")
                    if isinstance(_last_compaction_check, dict)
                    else None,
                    "last_decision_status": _last_compaction_check.get("status")
                    if isinstance(_last_compaction_check, dict)
                    else None,
                }

                _breakdown = compute_context_breakdown(
                    base_system=refreshed_base_system or "",
                    system_extra=system_extra or "",
                    messages=messages,
                    agent_id=self.agent_id,
                    model_id=_model_id,
                    context_length=_active_ctx_len,
                    prompt_segments=_prompt_segments,
                    session_id=session_id,
                    compaction_meta=_compaction_meta,
                    checkpoint_summary=active_checkpoint_summary or "",
                    round_num=0,
                )
                from backend.session import get_session_manager
                _sm = get_session_manager()
                _sm.set_context_breakdown_context(
                    session_id,
                    {
                        "model": _model_id,
                        "context_length": _active_ctx_len,
                        "prompt_segments": _prompt_segments,
                        "compaction_meta": _compaction_meta,
                        "checkpoint_summary": active_checkpoint_summary or "",
                    },
                )
                _sm.set_latest_context_breakdown(session_id, _breakdown)
            except Exception:
                logger.debug("context breakdown computation failed", exc_info=True)

        return messages, prompt_cache_info

    async def chat(self, user_message: str, stream: bool = True,
                   session_id: str = None,
                   conversation_history: List[Dict[str, str]] = None,
                   system_extra: str = None,
                   recall_context: str = None,
                   defer_refine: bool = False,
                   user_message_already_in_history: bool = False,
                   use_tools: bool = True) -> AsyncIterator[Dict]:
        """聊天（返回结构化事件流）

        v3 改造：
        - 不再将消息追加到 self.conversation_history
        - conversation_history 由调用方传入
        - 消息持久化由 main.py 通过 SessionManager 完成
        - Agent 只负责 LLM 调用和事件流返回

        v4 改造:
        - 支持 system_extra 参数，用于场景上下文注入
        """
        _agent_wd_token = None
        _agent_sid_token = None
        _agent_id_token = None
        try:
            from .sse_manager import _current_agent_id_var
            _agent_id_token = _current_agent_id_var.set(self.agent_id)
        except Exception:
            pass
        if session_id:
            try:
                from .llm_client import _current_session_id_var
                _agent_sid_token = _current_session_id_var.set(session_id)
            except Exception:
                pass
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                if _current_working_directory_var.get() is None:
                    from .session import get_session_manager
                    _sess_obj = await get_session_manager().get_session(session_id)
                    if _sess_obj:
                        _sess_wd = _sess_obj.get_workspace_directory()
                        if _sess_wd:
                            _agent_wd_token = _current_working_directory_var.set(_sess_wd)
            except Exception:
                pass

        try:
            if stream:
                # build_messages 里的 LLM 摘要发生在正式回答之前。把它放到独立 task，
                # 通过 queue 及时把“压缩中/已完成”事件送进现有聊天流；否则前端只能
                # 在整个摘要结束后才收到第一帧，看起来像无反馈卡顿。
                compression_events: asyncio.Queue = asyncio.Queue()

                async def _on_compression_progress(event: Dict[str, Any]) -> None:
                    await compression_events.put(event)

                build_task = asyncio.create_task(self.build_messages(
                    user_message,
                    session_id=session_id,
                    conversation_history=conversation_history,
                    system_extra=system_extra,
                    recall_context=recall_context,
                    user_message_already_in_history=user_message_already_in_history,
                    compression_progress=_on_compression_progress,
                ))
                try:
                    while not build_task.done():
                        progress_task = asyncio.create_task(compression_events.get())
                        done, _ = await asyncio.wait(
                            {build_task, progress_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if progress_task in done:
                            yield progress_task.result()
                        else:
                            progress_task.cancel()
                            await asyncio.gather(progress_task, return_exceptions=True)

                    messages, prompt_cache_info = await build_task
                    while not compression_events.empty():
                        yield compression_events.get_nowait()
                except BaseException:
                    if not build_task.done():
                        build_task.cancel()
                        await asyncio.gather(build_task, return_exceptions=True)
                    raise

                full_response = ""
                full_thinking = ""
                turn_events: List[Dict[str, Any]] = []
                import time as _time
                _turn_start_ts = _time.time()

                if self._should_use_v2_chain() and use_tools:
                    ctx = self._build_run_context(session_id=session_id)
                    event_iter = self._ensure_v2_lead().run_streaming(
                        messages, ctx,
                        session_id=session_id,
                        prompt_cache_info=prompt_cache_info,
                    )
                else:
                    event_iter = self.llm_client.chat(
                        messages, stream=True, use_tools=use_tools,
                        agent_id=self.agent_id, session_id=session_id,
                        prompt_cache_info=prompt_cache_info,
                    )

                try:
                    async for event in event_iter:
                        etype = event.get("type", "content")
                        if etype == "thinking":
                            full_thinking += event.get("text", "")
                        elif etype == "content":
                            full_response += event.get("text", "")
                        if etype in ("tool_call", "tool_result", "system_notice"):
                            turn_events.append(dict(event))
                        yield event
                finally:
                    # 2026-05-15 修：close_stale_tasks 必须在 finally 里，否则用户按"停止"
                    # 触发 CancelledError 时会跳过它 → task 卡在 in_progress 永不收口，
                    # 前端 InlineTasksPanel 再进会话就一直转圈。
                    # 参考 worker.py:1886-1898 的兜底路径。
                    try:
                        from backend.tools.builtin.task_tools import get_task_manager
                        get_task_manager().close_stale_tasks(
                            session_id=session_id,
                            agent_id=self.agent_id,
                            cutoff_ts=_turn_start_ts,
                        )
                    except Exception as _exc:
                        logger.warning("[AGENT] close_stale_tasks failed: %s", _exc)

                # 记录到日记（Agent级别的长期记忆，不涉及对话历史）
                save_content = full_response
                if full_thinking:
                    save_content = f"## 思考过程\n\n{full_thinking}\n\n---\n\n{full_response}"
                if not defer_refine:
                    self._log_conversation(
                        user_message,
                        save_content,
                        session_id=session_id,
                        turn_events=turn_events,
                        growth_response=full_response,
                    )
            else:
                collected = await self.run_collected(
                    user_message,
                    session_id=session_id,
                    conversation_history=conversation_history,
                    system_extra=system_extra,
                    recall_context=recall_context,
                    defer_refine=defer_refine,
                    collect_events=True,
                    user_message_already_in_history=user_message_already_in_history,
                )
                for event in collected.get("events", []):
                    payload = dict(event)
                    payload.pop("seq", None)
                    payload.pop("timestamp", None)
                    yield payload
        finally:
            if _agent_wd_token is not None:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    _current_working_directory_var.reset(_agent_wd_token)
                except Exception:
                    pass
            if _agent_sid_token is not None:
                try:
                    from .llm_client import _current_session_id_var
                    _current_session_id_var.reset(_agent_sid_token)
                except Exception:
                    pass
            if _agent_id_token is not None:
                try:
                    from .sse_manager import _current_agent_id_var
                    _current_agent_id_var.reset(_agent_id_token)
                except Exception:
                    pass

    async def run_collected(
        self,
        user_message: str,
        session_id: str = None,
        conversation_history: List[Dict[str, str]] = None,
        system_extra: str = None,
        recall_context: str = None,
        defer_refine: bool = False,
        collect_events: bool = False,
        use_tools: bool = True,
        user_message_already_in_history: bool = False,
    ) -> Dict[str, Any]:
        """Run one runtime turn and collect the final text plus optional event trace."""
        _collected_sid_token = None
        if session_id:
            try:
                from .llm_client import _current_session_id_var
                _collected_sid_token = _current_session_id_var.set(session_id)
            except Exception:
                pass
        try:
            messages, prompt_cache_info = await self.build_messages(
                user_message,
                session_id=session_id,
                conversation_history=conversation_history,
                system_extra=system_extra,
                recall_context=recall_context,
                user_message_already_in_history=user_message_already_in_history,
            )
            if self._should_use_v2_chain():
                ctx = self._build_run_context(session_id=session_id)
                result = await self._ensure_v2_lead().run_collected(
                    messages, ctx,
                    collect_events=collect_events,
                    use_tools=use_tools,
                    session_id=session_id,
                )
            else:
                result = await self.run_messages_collected(
                    messages,
                    collect_events=collect_events,
                    use_tools=use_tools,
                    session_id=session_id,
                )
            response = result["text"]
            notice_events = list(result["notice_events"])
            events = list(result["events"])
            turn_events = list(result.get("trace_events") or [])

            if not defer_refine:
                self._log_conversation(
                    user_message,
                    response,
                    session_id=session_id,
                    turn_events=turn_events,
                    growth_response=response,
                )

            return {
                "text": response,
                "notice_events": notice_events,
                "events": events,
            }
        finally:
            if _collected_sid_token is not None:
                try:
                    from .llm_client import _current_session_id_var
                    _current_session_id_var.reset(_collected_sid_token)
                except Exception:
                    pass

    async def run_messages_collected(
        self,
        messages: List[Dict[str, str]],
        *,
        collect_events: bool = False,
        use_tools: bool = True,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Run explicit runtime messages through the shared LLM runtime without rebuilding prompts."""
        response = ""
        notice_events: List[Dict[str, Any]] = []
        events: List[Dict[str, Any]] = []
        trace_events: List[Dict[str, Any]] = []
        event_seq = 0

        def _record_event(event: Dict[str, Any]) -> None:
            nonlocal event_seq
            record = build_runtime_trace_event(event, seq=event_seq)
            trace_events.append(record)
            if collect_events:
                events.append(dict(record))
            event_seq += 1

        async for event in self.llm_client.chat(
            messages,
            stream=True,
            use_tools=use_tools,
            agent_id=self.agent_id,
            session_id=session_id,
        ):
            _record_event(event)
            etype = event.get("type", "content")
            if etype == "content":
                response += event.get("text", "")
            elif etype == "system_notice":
                notice_events.append(dict(event))

        return {
            "text": response,
            "notice_events": notice_events,
            "events": events,
            "trace_events": trace_events,
        }

    def _log_conversation(
        self,
        user_message: str,
        assistant_response: str,
        session_id: Optional[str] = None,
        message_span: Optional[List[int]] = None,
        turn_events: Optional[List[Dict[str, Any]]] = None,
        equipped_skills: Optional[List[str]] = None,
        growth_response: Optional[str] = None,
    ) -> Dict[str, Any]:
        """记录对话到记忆系统（v4 2026-05-22 起不再写 memory/{date}.md 日记）

        v4 改造：
        - **不再生成/写入 memory/{date}.md 逐字日记**。原因详见
          memory_manager.get_context_for_chat 的 docstring（按 agent+date 合并
          会跨 session 串号）。
        - 仍调 sync_turn 但不传 diary_entry，留 hook 给未来 provider 用
          （比如 cloud sync / 外部记忆库 metric 上报）。
        - 仍异步触发 MemoryRefinerV2 沉淀到 MEMORY.md（跨 session 长期记忆）。
        - 逐字层完全由 transcript.jsonl 承担（per-session 严格隔离）。
        """
        self.memory_manager.sync_turn(
            user_message=user_message,
            assistant_response=assistant_response,
            session_id=session_id,
            message_span=message_span,
            # diary_entry=None  ← v4 不再传，停止写入 memory/{date}.md
        )

        # 异步触发记忆提炼（不阻塞聊天流程）
        self._trigger_refine(
            user_message,
            growth_response if growth_response is not None else assistant_response,
            session_id=session_id,
            message_span=message_span,
            turn_events=turn_events,
        )
        # Phase 1: 非阻塞检查是否预热活会话检查点（跨过软阈值才后台跑）
        if session_id:
            try:
                from .living_session_memory import (
                    maybe_schedule_idle_compact,
                    maybe_schedule_living_checkpoint,
                )
                maybe_schedule_living_checkpoint(self, session_id)
                maybe_schedule_idle_compact(self, session_id)
            except Exception:
                pass
        return {}

    def _get_refiner(self) -> Optional[MemoryRefinerV2]:
        """延迟初始化记忆提炼器"""
        if self._refiner is None:
            try:
                self._refiner = MemoryRefinerV2(self.llm_client, self.memory_manager)
                logger.info("[Agent:%s] 记忆提炼器已初始化", self.agent_id)
            except Exception as e:
                logger.error("[Agent:%s] 提炼器初始化失败: %s", self.agent_id, e)
                return None
        return self._refiner

    def _trigger_refine(
        self,
        user_message: str,
        assistant_response: str,
        session_id: Optional[str] = None,
        message_span: Optional[List[int]] = None,
        turn_events: Optional[List[Dict[str, Any]]] = None,
    ):
        """异步触发记忆提炼（按 session_id 隔离冷却；高信号轮次穿透冷却立即触发）"""
        from .refine_signals import (
            build_recent_context_window,
            detect_already_archived_by_agent,
            detect_high_signal_turn,
            extract_tool_actions_summary,
            unwrap_assistant_payload,
        )

        clean_asst, embedded_segs = unwrap_assistant_payload(assistant_response)
        # Phase 2 记忆引用溯源遥测（零 LLM 开销、非致命）
        try:
            from .memory_citations import extract_memory_citations, get_memory_telemetry

            cited = extract_memory_citations(clean_asst)
            if cited:
                get_memory_telemetry(self.agent_id).record_citations(cited)
        except Exception:
            pass

        # 后台逐轮提炼总开关：用户可在记忆中枢关闭，实现「零后台小模型静默调用」
        try:
            from .memory_dream import load_dream_config

            if not load_dream_config().get("online_refine_enabled", True):
                logger.debug("[Agent:%s] online_refine_enabled=False, skip background refiner", self.agent_id)
                return
        except Exception:
            pass
        effective_events = turn_events if turn_events is not None else embedded_segs
        is_high_signal, signal_reasons = detect_high_signal_turn(
            user_message, clean_asst, effective_events
        )
        already_archived = detect_already_archived_by_agent(effective_events)

        cooldown_key = session_id or "__global__"
        remaining = self._refine_cooldowns.get(cooldown_key, 0)
        if remaining > 0 and not is_high_signal:
            self._refine_cooldowns[cooldown_key] = remaining - 1
            return
        if remaining > 0 and is_high_signal:
            logger.info(
                "[Agent:%s] ⚡ 高信号轮次穿透提炼冷却 (session=%s, reasons=%s)",
                self.agent_id,
                cooldown_key,
                signal_reasons,
            )

        refiner = self._get_refiner()
        if not refiner:
            return

        tool_summary = extract_tool_actions_summary(effective_events)

        session_ns: Optional[str] = None
        session_obj = None
        recent_context = ""
        main_loop = None
        try:
            main_loop = asyncio.get_running_loop()
        except RuntimeError:
            main_loop = None

        if session_id:
            try:
                from .session import get_session_manager
                session_obj = get_session_manager()._sessions.get(session_id)
                if session_obj is not None:
                    ns_manager = self.memory_manager.namespace_manager
                    if ns_manager.is_active():
                        session_ns, _ = ns_manager.resolve_session_binding(
                            session_obj, autobind=False
                        )
                    # Phase 1 多轮滑窗：直接从内存 session.conversation_history 摘取前 3 轮精简对话
                    hist = getattr(session_obj, "conversation_history", None)
                    if hist:
                        recent_context = build_recent_context_window(
                            hist,
                            max_messages=6,
                            max_chars=1200,
                            exclude_tail_user=user_message,
                            exclude_tail_assistant=clean_asst,
                        )
            except Exception:
                session_ns = None

        def _on_namespace_created(new_ns_id: str) -> None:
            if session_obj is None or getattr(session_obj, "project_namespace", None):
                return
            if main_loop is not None and not main_loop.is_closed():
                def _bind() -> None:
                    if not getattr(session_obj, "project_namespace", None):
                        session_obj.set_project_namespace(new_ns_id)
                main_loop.call_soon_threadsafe(_bind)
            else:
                session_obj.set_project_namespace(new_ns_id)

        try:
            self._enqueue_refine(
                refiner=refiner,
                user_msg=user_message,
                asst_msg=clean_asst,
                session_id=session_id,
                message_span=message_span,
                session_ns=session_ns,
                on_namespace_created=_on_namespace_created if session_obj is not None else None,
                tool_summary=tool_summary,
                recent_context=recent_context or None,
                already_archived_project=already_archived,
            )
            # 设冷却：成功触发后本会话 5 轮内不再触发（并限制字典上限防长期积累）
            if len(self._refine_cooldowns) >= 256 and cooldown_key not in self._refine_cooldowns:
                oldest_key = next(iter(self._refine_cooldowns))
                self._refine_cooldowns.pop(oldest_key, None)
            self._refine_cooldowns[cooldown_key] = 4
        except Exception as e:
            logger.error("[Agent:%s] 提炼触发失败: %s", self.agent_id, e)

    def _enqueue_refine(
        self,
        *,
        refiner: MemoryRefinerV2,
        user_msg: str,
        asst_msg: str,
        session_id: Optional[str] = None,
        message_span: Optional[List[int]] = None,
        session_ns: Optional[str] = None,
        on_namespace_created=None,
        tool_summary: Optional[str] = None,
        recent_context: Optional[str] = None,
        already_archived_project: bool = False,
    ) -> int:
        """将本轮提炼任务写入按 agent_id 串行化的 SQLite 持久化队列。"""
        from .memory_refine_queue import get_refine_queue

        payload = {
            "user_message": user_msg,
            "assistant_message": asst_msg,
            "session_id": session_id,
            "message_span": message_span,
            "session_ns": session_ns,
            "tool_summary": tool_summary,
            "recent_context": recent_context,
            "already_archived_project": bool(already_archived_project),
        }
        return get_refine_queue().enqueue(
            self.agent_id,
            payload,
            session_id=session_id or "",
            ephemeral_ctx={
                "refiner": refiner,
                "on_namespace_created": on_namespace_created,
            },
        )

    def trigger_refine_for_turn(
        self,
        user_message: str,
        assistant_response: str,
        session_id: Optional[str] = None,
        message_span: Optional[List[int]] = None,
        turn_events: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        self._trigger_refine(
            user_message,
            assistant_response,
            session_id=session_id,
            message_span=message_span,
            turn_events=turn_events,
        )
        if session_id:
            try:
                from .living_session_memory import (
                    maybe_schedule_idle_compact,
                    maybe_schedule_living_checkpoint,
                )
                maybe_schedule_living_checkpoint(self, session_id)
                maybe_schedule_idle_compact(self, session_id)
            except Exception:
                pass

    def remember(self, content: str, memory_type: str = "diary"):
        """主动记忆"""
        if memory_type == "diary":
            self.memory_manager.append_to_diary(content)
        elif memory_type == "long_term":
            self.memory_manager.add_memory(content)
        elif memory_type == "event":
            self.memory_manager.add_event_log(content)

    def get_memory_report(self) -> Dict[str, Any]:
        """获取记忆系统诊断报告"""
        return self.memory_manager.get_memory_size_report()


# ===== 智能体实例缓存 =====
# Phase 2.2 改造：不再按 agent_id 缓存实例（会共享 conversation_history 导致串话）
# 现在按 agent_id 缓存但实例不持有 conversation_history，由调用方传入
_agent_instances: Dict[str, Agent] = {}


def get_agent(agent_id: str = None, config_dir: str = None) -> Agent:
    """获取智能体实例（按 agent_id 缓存）

    注意：Agent 实例不再持有 conversation_history，每次 chat 调用由外部传入。
    因此同一 agent_id 的实例可以安全地被多个 session 复用。
    
    Args:
        agent_id: 智能体 ID，默认 "default"
        config_dir: 全局配置目录（兼容旧版）
    """
    aid = agent_id or "default"
    if aid not in _agent_instances:
        _agent_instances[aid] = Agent(agent_id=aid, config_dir=config_dir)
    return _agent_instances[aid]


def clear_agent_cache(agent_id: str = None):
    """清除智能体缓存（配置变更后调用）"""
    if agent_id:
        _agent_instances.pop(agent_id, None)
    else:
        _agent_instances.clear()
