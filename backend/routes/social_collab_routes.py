"""协作社交 API（/social/consult + /social/collab-chat[+DELETE]）。

从 main.py 拆出（路由瘦身收尾），路径与行为保持完全一致。这三条端点与 chat
流式深度耦合（多角色协作流式引擎 + 副流合并 + 关系/游戏化收尾联动），是 social
域最后迁出的部分。依赖均可直接 import，不反向依赖 main.py：
- 流式：runtime_protocol / runtime_segments / sse_manager / llm_client
- 社交/游戏化：social_service（affinity helper、关系更新、状态落盘）
- 编排/会话/角色/记忆：orchestrator / session / agent / agent_config / memory_manager

引擎 _stream_collab_agent_turn 与 consult/collab 的持久化 helper 仅这三条端点使用，
故一并迁入本模块。
"""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
import json
import logging
import uuid
from datetime import datetime
from typing import Any, Callable, Dict, List, Literal, Optional, Sequence, Tuple, Union

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from backend.agent import _skip_memory_context_var, get_agent
from backend.agent_config import get_agent_manager
from backend.llm_adapters.history_to_openai_std import (
    _is_deferred_tool_image_user_entry,
    _is_user_tool_result_entry,
)
from backend.llm_call_config import ModelResolutionError, resolve_call_model_config
from backend.llm_client import use_call_config
from backend.memory_manager import get_memory_manager
from backend.orchestrator import get_orchestrator
from backend.runtime_protocol import (
    build_runtime_transport_event as _build_runtime_transport_event,
)
from backend.runtime_segments import (
    build_session_payload_from_segments as _build_session_payload_from_segments,
    collect_runtime_event as _collect_runtime_event,
    encode_sse as _encode_sse,
    extract_assistant_text as _extract_assistant_text,
)
from backend.session import get_session_manager
from backend.social_service import (
    apply_pair_affinity_update as _apply_pair_affinity_update,
    classify_collab_event as _classify_collab_event,
    ensure_social_graph as _ensure_social_graph,
    flush_social_and_game_state as _flush_social_and_game_state,
    notify_session_end_for_participants as _notify_session_end_for_participants,
)
from backend.sse_manager import (
    _current_agent_id_var,
    get_sse_manager,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["social-collab"])

# 与 main.py 一致：协作副流订阅用的 SSE 管理器单例。
sse_manager = get_sse_manager()

# 并行盲答最大同时在途 LLM 路数：人多时（如 10 人评审）避免瞬间触发上游 429 限流，其余自动排队。
PARALLEL_MAX_CONCURRENCY = 4

# 并发盲答 / 独立泳道时启用严格副流归属过滤（ContextVar 保证 task-local 隔离，不触碰单例实例态）。
_collab_strict_sidecar_var: ContextVar[bool] = ContextVar(
    "_collab_strict_sidecar_var",
    default=False,
)

# 独立泳道追问时指定需要隔离的 parallel_group_id（只看本角色自己在该泳道内的消息，过滤他角支线）。
_collab_isolated_group_var: ContextVar[Optional[str]] = ContextVar(
    "_collab_isolated_group_var",
    default=None,
)


class ConsultRequest(BaseModel):
    from_agent: str
    from_session: str
    to_agent: str
    question: str = ""
    reason: str = ""
    stream: bool = False

class CollabChatRequest(BaseModel):
    scene_id: str                           # 场景 ID
    message: str                            # 用户消息
    from_agent: Optional[str] = None        # 指定发言角色（None=按轮次）— 兼容旧前端
    speakers: Optional[List[str]] = None    # 指定发言序列（None/空=按 turn_order；非空=只让这些人按这个顺序发言，允许重复）
    model: Optional[str] = None             # 指定模型
    session_id: Optional[str] = None        # 复用已有 session
    mode: Literal["sequential", "parallel", "lane"] = "sequential"  # sequential=依次轮答 | parallel=并行盲答多视角 | lane=独立泳道单角色追问
    parallel_group_id: Optional[str] = None # lane 模式下必填：归属哪一波并行泳道
    clean_blind: bool = False               # 纯净盲审：跳过角色长期历史记忆（MEMORY.md）与跨会话感知注入

def _resolve_agent_display_name(agent_id: Optional[str]) -> str:
    if not agent_id:
        return "其他角色"
    try:
        info = get_agent_manager().get_agent(agent_id)
        if isinstance(info, dict) and info.get("name"):
            return str(info["name"])
    except Exception:
        pass
    return str(agent_id)


def _extract_visible_speech_text(content: Any) -> str:
    """提取角色发言的可见正文（剥离 thinking 块，遵守“不读心”原则）。"""
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: List[str] = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                text = str(block.get("text") or "").strip()
                if text:
                    parts.append(text)
            elif isinstance(block, str) and block.strip():
                parts.append(block.strip())
        return "\n".join(parts).strip()
    return ""


def _extract_tool_use_names(content: Any) -> List[str]:
    if not isinstance(content, list):
        return []
    names: List[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "tool_use":
            name = str(block.get("name") or "").strip()
            if name and name not in names:
                names.append(name)
    return names


def _copy_history_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
    copied = dict(entry)
    content = copied.get("content")
    if isinstance(content, list):
        copied["content"] = [dict(b) if isinstance(b, dict) else b for b in content]
    return copied


def _prefix_user_history_entry(
    entry: Dict[str, Any],
    prefix: str = "用户说：",
) -> Dict[str, Any]:
    """为协作历史中的普通 user 消息补齐归属前缀，避免与他角发言混淆。"""
    copied = _copy_history_entry(entry)
    content = copied.get("content")
    if isinstance(content, str):
        if content and not content.startswith(prefix) and not content.startswith("用户说："):
            copied["content"] = f"{prefix}{content}"
        return copied
    if isinstance(content, list):
        prefixed = False
        new_blocks: List[Any] = []
        for block in content:
            if not prefixed and isinstance(block, dict) and block.get("type") == "text":
                text = str(block.get("text") or "")
                if text:
                    nb = dict(block)
                    if not text.startswith(prefix) and not text.startswith("用户说："):
                        nb["text"] = f"{prefix}{text}"
                    new_blocks.append(nb)
                    prefixed = True
                    continue
            new_blocks.append(block)
        if not prefixed:
            new_blocks.insert(0, {"type": "text", "text": prefix})
        copied["content"] = new_blocks
    return copied


def _project_collab_history_for_agent(
    history: Optional[List[Dict[str, Any]]],
    current_agent_id: str,
    agent_name_resolver: Callable[[Optional[str]], str] = _resolve_agent_display_name,
    isolated_parallel_group_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """将多人协作共享历史投影到 current_agent_id 的第一人称视角（纯只读）。

    - 当前角色自己的 assistant 消息（entry.agent_id == current_agent_id）及其紧随的
      配套 tool / user(tool_result) / deferred-image 条目：保持原样（自己说过的话与调用过的工具）。
    - 当 isolated_parallel_group_id 非空（独立泳道追问模式）：
      属于该 parallel_group_id 但归属其他角色的 assistant（含其 companion tool_result）
      以及指向其他角色的泳道追问 user 消息会被彻底过滤，确保合流前严格盲隔离。
    - 合并后的其他角色（或缺失 agent_id）assistant 消息：只提取可见正文（不泄露对方 thinking），
      转为带说话人归属的 user 观测消息 `{other_name}说：{text}`，并吞掉其配套 tool_result
      与延迟工具图片，防止下游出现孤儿 tool_result 或把别人发言错认成自己说的。
    - 普通 user 消息：补齐「用户说：」归属前缀；合流后他角泳道的追问 user 消息补齐
      「用户（单独追问{other_name}）说：」前缀，语义清晰。
    - system 消息：原样保留。
    """
    if not history:
        return []

    projected: List[Dict[str, Any]] = []
    n = len(history)
    i = 0

    while i < n:
        entry = history[i]
        if not isinstance(entry, dict):
            i += 1
            continue

        role = entry.get("role")
        entry_group = entry.get("parallel_group_id")
        entry_lane = entry.get("lane_agent_id")
        in_isolated_group = bool(isolated_parallel_group_id) and entry_group == isolated_parallel_group_id

        if role == "assistant":
            entry_agent_id = entry.get("agent_id")
            is_self = bool(entry_agent_id) and entry_agent_id == current_agent_id

            # 收集紧随该 assistant 的工具结果 / 延迟图片配套工件
            j = i + 1
            companions: List[Dict[str, Any]] = []
            while j < n:
                nxt = history[j]
                if not isinstance(nxt, dict):
                    j += 1
                    continue
                if nxt.get("role") == "tool" or _is_user_tool_result_entry(nxt):
                    companions.append(nxt)
                    j += 1
                elif companions and _is_deferred_tool_image_user_entry(nxt):
                    companions.append(nxt)
                    j += 1
                else:
                    break

            # 独立泳道隔离：同一未合流波次内，其他角色的发言与工具结果对本角色完全不可见
            if in_isolated_group and not is_self:
                i = j
                continue

            if is_self:
                projected.append(_copy_history_entry(entry))
                for comp in companions:
                    projected.append(_copy_history_entry(comp))
            else:
                other_name = agent_name_resolver(entry_agent_id)
                spoken = _extract_visible_speech_text(entry.get("content"))
                if spoken:
                    obs_text = f"{other_name}说：{spoken}"
                else:
                    tool_names = _extract_tool_use_names(entry.get("content"))
                    obs_text = (
                        f"{other_name}调用了工具：{'、'.join(tool_names)}"
                        if tool_names
                        else ""
                    )
                if obs_text:
                    obs_entry: Dict[str, Any] = {
                        "role": "user",
                        "content": obs_text,
                    }
                    if entry.get("timestamp") is not None:
                        obs_entry["timestamp"] = entry.get("timestamp")
                    if entry.get("message_seq") is not None:
                        obs_entry["message_seq"] = entry.get("message_seq")
                    projected.append(obs_entry)

                # 防御性检查：若 companion user(tool_result) 混有非 tool_result 正文块，不丢弃
                for comp in companions:
                    if _is_user_tool_result_entry(comp) and isinstance(comp.get("content"), list):
                        leftover = [
                            b for b in comp["content"]
                            if not (isinstance(b, dict) and b.get("type") == "tool_result")
                        ]
                        if leftover:
                            projected.append(_prefix_user_history_entry({
                                "role": "user",
                                "content": leftover,
                                **({"timestamp": comp["timestamp"]} if comp.get("timestamp") is not None else {}),
                            }))
            i = j
            continue

        if role == "user":
            # 孤立的 tool_result 不带归属前缀，直接透传交由下游清理；普通用户发言补前缀
            if _is_user_tool_result_entry(entry):
                projected.append(_copy_history_entry(entry))
            elif in_isolated_group and entry_lane and entry_lane != current_agent_id:
                # 独立泳道隔离：跳过用户发给其他角色泳道的单独追问
                i += 1
                continue
            elif entry_lane and entry_lane != current_agent_id:
                lane_owner_name = agent_name_resolver(entry_lane)
                projected.append(
                    _prefix_user_history_entry(entry, prefix=f"用户（单独追问{lane_owner_name}）说：")
                )
            else:
                projected.append(_prefix_user_history_entry(entry))
            i += 1
            continue

        projected.append(_copy_history_entry(entry))
        i += 1

    return projected


async def _stream_collab_agent_turn(
    agent,
    agent_id: str,
    user_message: str,
    session_id: str,
    system_extra: str,
    requested_model: Optional[str],
    turn_state: Dict[str, Any],
):
    # per-agent model routing 阶段 3 Commit 3.3：collab 协作回合 LLM 调用用新 resolve 路径
    # 2026-05-14 修：补传 session，对齐单聊路径（main.py:1976-1981）。
    # 之前漏传 → session.model 优先级被跳过，并且 resolve 抛异常时
    # call_config=None → use_call_config(None) 是 no-op → 走 LLMClient 单例的
    # 上一个 stale 状态（典型：用户刚在单聊切到无 Key provider，群聊就继承空 Key 报 401
    # "missing Authorization: Bearer <key>"）。
    collab_session = None
    try:
        collab_session = await get_session_manager().get_session(session_id)
    except Exception:
        collab_session = None
    collab_call_config = None
    try:
        collab_call_config = resolve_call_model_config(
            agent_id=agent_id,
            override=requested_model or None,
            session=collab_session,
        )
    except ModelResolutionError as exc:
        logger.warning("[COLLAB-RESOLVE-FAIL] agent=%s override=%r err=%s", agent_id, requested_model, exc)

    # 2026-05-22 修：协作回合补传 conversation_history，对齐单聊路径（main.py:2117-2210）。
    # 2026-12-08 修：做多角色第一人称视角投影（_project_collab_history_for_agent），
    # 让当前角色自己的发言保持 assistant，其他角色的发言转为带发言人前缀的观测消息，
    # 避免跨轮多条 assistant 合并导致串人设 / 混淆归属 / 暴露他人 thinking / 孤儿 tool_result。
    collab_history = None
    if collab_session is not None:
        try:
            collab_history = _project_collab_history_for_agent(
                collab_session.conversation_history,
                current_agent_id=agent_id,
                agent_name_resolver=_resolve_agent_display_name,
                isolated_parallel_group_id=_collab_isolated_group_var.get(),
            )
        except Exception as exc:
            logger.warning("[COLLAB-HISTORY-FAIL] session=%s err=%s", session_id, exc)
            collab_history = None

    response_text = ""
    collected_segments: List[Dict[str, Any]] = []
    turn_state.clear()

    async def _consume_with_sidecar():
        """stream=True + 副流合并：跑 agent.chat() 同时订阅 sse_manager，
        把工具内部推的 command_chunk / acp_delegate_chunk 实时混入响应。

        参考 chat /chat 的 pump_agent + pump_sidecar 双协程模式（main.py:2200-2255）。
        议事厅 session_id 是 collab_session.id；sse_manager 推的事件不带 agent_id，
        转发时强制注入当轮 agent_id 让前端 applyEventToCollabBubble 路由到对应角色 bubble。
        """
        nonlocal response_text
        AGENT_DONE = object()
        AGENT_ERROR = object()
        merged_queue: "asyncio.Queue[Any]" = asyncio.Queue()
        strict_sidecar = _collab_strict_sidecar_var.get()
        owned_tool_use_ids: set[str] = set()

        async def pump_agent():
            agent_id_token = _current_agent_id_var.set(agent_id)
            try:
                with use_call_config(collab_call_config):
                    async for event in agent.chat(
                        user_message=user_message,
                        stream=True,
                        session_id=session_id,
                        conversation_history=collab_history,
                        system_extra=system_extra,
                    ):
                        await merged_queue.put(("agent", event))
            except asyncio.CancelledError as e:
                merged_queue.put_nowait((AGENT_ERROR, e))
                raise
            except Exception as e:
                merged_queue.put_nowait((AGENT_ERROR, e))
            finally:
                _current_agent_id_var.reset(agent_id_token)
                merged_queue.put_nowait((AGENT_DONE, None))

        async def pump_sidecar():
            try:
                async for event in sse_manager.subscribe(session_id, last_event_id=None):
                    await merged_queue.put(("sidecar", event))
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.error("[COLLAB-SIDECAR] error agent=%s sid=%s: %s", agent_id, session_id, e)

        agent_task = asyncio.create_task(pump_agent())
        sidecar_task = asyncio.create_task(pump_sidecar())

        try:
            agent_finished = False
            while not agent_finished:
                kind, item = await merged_queue.get()
                if kind is AGENT_DONE:
                    agent_finished = True
                    continue
                if kind is AGENT_ERROR:
                    raise item
                if kind == "agent":
                    if isinstance(item, dict) and item.get("type") in ("tool_call", "tool_call_started"):
                        tid = item.get("tool_use_id") or item.get("id")
                        if tid:
                            owned_tool_use_ids.add(str(tid))
                    response_text += _collect_runtime_event(collected_segments, item, agent_id=agent_id)
                    payload = _build_runtime_transport_event(
                        item,
                        agent_id=agent_id,
                        content_type="agent_content",
                    )
                    if payload:
                        yield _encode_sse(payload)
                elif kind == "sidecar":
                    if isinstance(item, dict):
                        if strict_sidecar:
                            ev_agent = item.get("agent_id")
                            ev_tid = item.get("tool_use_id") or item.get("id")
                            if ev_agent:
                                if ev_agent != agent_id:
                                    continue
                            elif ev_tid:
                                if str(ev_tid) not in owned_tool_use_ids:
                                    continue
                            else:
                                continue
                        sidecar_payload = dict(item)
                        sidecar_payload.setdefault("agent_id", agent_id)
                        yield _encode_sse(sidecar_payload)
        finally:
            sidecar_task.cancel()
            try:
                await sidecar_task
            except (asyncio.CancelledError, Exception):
                pass
            if not agent_task.done():
                agent_task.cancel()
                try:
                    await agent_task
                except (asyncio.CancelledError, Exception):
                    pass

    async def _consume_no_stream():
        """stream=False 兜底路径：不开 sidecar（一次性返回，无中途副流事件）。"""
        nonlocal response_text
        with use_call_config(collab_call_config):
            async for event in agent.chat(
                user_message=user_message,
                stream=False,
                session_id=session_id,
                conversation_history=collab_history,
                system_extra=system_extra,
            ):
                response_text += _collect_runtime_event(collected_segments, event, agent_id=agent_id)
                payload = _build_runtime_transport_event(
                    event,
                    agent_id=agent_id,
                    content_type="agent_content",
                )
                if payload and payload.get("type") != "agent_content":
                    yield _encode_sse(payload)

        if response_text:
            yield _encode_sse({
                "type": "agent_content",
                "agent_id": agent_id,
                "content": response_text,
            })

    try:
        async for chunk in _consume_with_sidecar():
            yield chunk
    except asyncio.CancelledError:
        raise
    except Exception:
        try:
            async for chunk in _consume_no_stream():
                yield chunk
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            turn_state["error"] = str(exc)
            return

    turn_state["response_text"] = response_text
    turn_state["payload"] = _build_session_payload_from_segments(
        collected_segments,
        response_text,
        agent_id,
    )


async def _persist_collab_messages(
    session_id: str,
    user_message: str,
    responses: Union[Sequence[Tuple[str, str]], Dict[str, str]],
    payloads: Union[Sequence[Optional[Dict[str, Any]]], Dict[str, Dict[str, Any]], None] = None,
    parallel_group_id: Optional[str] = None,
    lane_agent_id: Optional[str] = None,
) -> None:
    session_mgr = get_session_manager()
    collab_session = await session_mgr.get_session(session_id)
    if not collab_session:
        return

    # 仅在独立泳道追问（lane_agent_id + parallel_group_id）时给 user 消息打上泳道归属，
    # 刷新后才能还原到对应角色的列内部；首轮并行议题 user 消息仍留在主时间线（不带 group_id）。
    user_extra_kwargs: Dict[str, Any] = {}
    if parallel_group_id and lane_agent_id:
        user_extra_kwargs["parallel_group_id"] = parallel_group_id
        user_extra_kwargs["lane_agent_id"] = lane_agent_id
    await session_mgr.append_message(session_id, "user", user_message, **user_extra_kwargs)

    # 兼容新旧两种调用形态：
    # - 新形态：有序序列 [(agent_id, response_text), ...]，支持同轮同一角色多次发言（如 a→b→a）
    # - 旧形态：Dict[agent_id, response_text]
    if isinstance(responses, dict):
        ordered_items: List[Tuple[str, str]] = list(responses.items())
    else:
        ordered_items = list(responses)

    for idx, (agent_id, response_text) in enumerate(ordered_items):
        raw_payload: Optional[Dict[str, Any]] = None
        if isinstance(payloads, dict):
            raw_payload = payloads.get(agent_id)
        elif isinstance(payloads, (list, tuple)) and idx < len(payloads):
            raw_payload = payloads[idx]
        payload = _resolve_runtime_message_payload(raw_payload, response_text, agent_id)
        # 协作消息走 OpenAI std 写盘（仅并行盲答 / 独立泳道轮携带归属字段，保持旧桩兼容）
        extra_kwargs: Dict[str, Any] = {}
        if parallel_group_id:
            extra_kwargs["parallel_group_id"] = parallel_group_id
        if lane_agent_id:
            extra_kwargs["lane_agent_id"] = lane_agent_id
        await session_mgr.append_assistant_structured(
            session_id,
            segments=payload.get("segments", []),
            text=response_text,
            agent_id=agent_id,
            **extra_kwargs,
        )


def _resolve_runtime_message_payload(
    payload: Optional[Dict[str, Any]],
    response_text: str,
    agent_id: str,
) -> Dict[str, Any]:
    if isinstance(payload, dict) and isinstance(payload.get("segments"), list) and payload.get("segments"):
        return payload
    return _build_session_payload_from_segments(None, response_text, agent_id)


def _build_consult_message_payload(
    agent_id: str,
    agent_name: str,
    response_text: str,
    timestamp: Optional[str] = None,
    runtime_events: Optional[List[Dict[str, Any]]] = None,
) -> Dict:
    """构造征求意见消息的标准返回/持久化结构。"""
    safe_response = (response_text or "").strip()
    display_content = f"【征求意见 · {agent_name}】\n{safe_response}"
    segments: List[Dict[str, Any]] = []
    for event in runtime_events or []:
        if not isinstance(event, dict) or event.get("type") == "content":
            continue
        _collect_runtime_event(segments, event, agent_id=agent_id)
    segments.append({
        "id": len(segments),
        "type": "text",
        "content": display_content,
        "agent_id": agent_id,
    })
    payload = _build_session_payload_from_segments(segments, display_content, agent_id)
    return {
        "role": "assistant",
        "content": payload["content"],
        "timestamp": timestamp or datetime.now().isoformat(),
        "segments": payload["segments"],
    }

@router.post("/social/consult")
async def consult_agent(body: ConsultRequest):
    """征求另一角色的一次性意见，并回流到当前主聊天。"""
    if not body.from_agent or not body.from_session or not body.to_agent:
        raise HTTPException(status_code=400, detail="缺少 from_agent / from_session / to_agent")

    session_mgr = get_session_manager()
    session = await session_mgr.get_session(body.from_session)
    if not session:
        raise HTTPException(status_code=404, detail="原会话不存在")

    agent_mgr = get_agent_manager()
    to_agent_info = agent_mgr.get_agent(body.to_agent)
    if not to_agent_info:
        raise HTTPException(status_code=404, detail=f"角色 {body.to_agent} 不存在")

    from_agent_info = agent_mgr.get_agent(body.from_agent) or {}
    consult_question = (body.question or body.reason or "").strip() or "请基于当前对话，补充你最值得参考的一点意见。"

    normalized_history = []
    for item in session.conversation_history:
        role = item.get("role")
        content = item.get("content", "")
        if role == "assistant":
            content = _extract_assistant_text(content)
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            normalized_history.append({"role": role, "content": content})

    consulted_agent = get_agent(body.to_agent)
    if not consulted_agent:
        raise HTTPException(status_code=404, detail=f"角色 {body.to_agent} 不可用")

    # per-agent model routing 阶段 3 Commit 3.3：consult LLM 调用用新 resolve 路径
    # 老调用 _configure_runtime_model(consulted_agent) 不传 override，走全局默认；
    # 新路径 resolve 不传 override，同义。
    consult_call_config = None
    try:
        consult_call_config = resolve_call_model_config(
            agent_id=body.to_agent,
            override=None,
        )
    except ModelResolutionError as exc:
        logger.warning("[CONSULT-RESOLVE-FAIL] agent=%s err=%s", body.to_agent, exc)

    system_extra = (
        "## 征求意见任务\n"
        f"你现在不是来接管主聊天，而是被 {from_agent_info.get('name', body.from_agent)} 临时征求意见。\n"
        "请基于已有对话上下文，给出一次性、直接可用的补充建议。\n"
        "不要假装自己已经加入长期多人协作，也不要要求切换模式。"
    )
    consult_prompt = (
        f"当前主聊角色 {from_agent_info.get('name', body.from_agent)} 想听听你的看法。\n"
        f"征求意见：{consult_question}"
    )
    consulted_name = to_agent_info.get("name", body.to_agent)
    display_prefix = f"【征求意见 · {consulted_name}】\n"

    async def persist_consult_response(
        response_text: str,
        timestamp: Optional[str] = None,
        runtime_events: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict:
        message_payload = _build_consult_message_payload(
            body.to_agent,
            consulted_name,
            response_text,
            timestamp=timestamp,
            runtime_events=runtime_events,
        )
        # 协作场景的 consult 响应也走 OpenAI std 写盘
        await session_mgr.append_assistant_structured(
            session.id,
            segments=message_payload.get("segments", []),
            text=message_payload["content"],
            agent_id=body.to_agent,
        )
        return message_payload

    def build_success_response(response_text: str, message_payload: Dict) -> Dict:
        return {
            "status": "success",
            "session_id": session.id,
            "question": consult_question,
            "agent_id": body.to_agent,
            "agent_name": consulted_name,
            "response": response_text,
            "message": message_payload,
        }

    def build_error_payload(exc: Exception) -> tuple[int, Dict]:
        status_code = 502
        error_message = getattr(exc, "message", None) or str(exc)
        error_code = getattr(getattr(exc, "code", None), "value", None)
        retryable = bool(getattr(exc, "retryable", False))
        retry_after_ms = getattr(exc, "retry_after_ms", None)

        if isinstance(exc, HTTPException):
            status_code = exc.status_code
            error_message = str(exc.detail)
            error_code = "http_error"
            retryable = False
            retry_after_ms = None
        elif error_code == "authentication":
            status_code = 401
        elif error_code == "rate_limit":
            status_code = 429
        elif error_code == "overloaded":
            status_code = 503
        elif error_code == "context_too_long":
            status_code = 400
        elif error_code == "response_format_error":
            status_code = 422
        elif error_code == "network_error":
            status_code = 502

        payload = {
            "status": "error",
            "session_id": session.id,
            "question": consult_question,
            "agent_id": body.to_agent,
            "agent_name": consulted_name,
            "error": error_message,
            "error_code": error_code or "unknown",
            "retryable": retryable,
        }
        if retry_after_ms is not None:
            payload["retry_after_ms"] = retry_after_ms
        return status_code, payload

    if not body.stream:
        try:
            with use_call_config(consult_call_config):
                run_result = await consulted_agent.run_collected(
                    user_message=consult_prompt,
                    session_id=body.from_session,
                    conversation_history=normalized_history,
                    system_extra=system_extra,
                    collect_events=True,
                )
            response_text = (run_result.get("text") or "").strip()
            runtime_events = [
                event
                for event in (run_result.get("events") or [])
                if isinstance(event, dict)
            ]
            response_text = response_text.strip()
            if not response_text:
                raise ValueError("征求意见失败：未获得有效回复")

            message_payload = await persist_consult_response(
                response_text,
                runtime_events=runtime_events,
            )
            return build_success_response(response_text, message_payload)
        except Exception as e:
            status_code, payload = build_error_payload(e)
            return JSONResponse(status_code=status_code, content=payload)

    def encode_sse(payload: Dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    async def generate():
        response_text = ""
        runtime_events: List[Dict[str, Any]] = []
        start_timestamp = datetime.now().isoformat()
        try:
            yield encode_sse({
                "type": "consult_start",
                "session_id": session.id,
                "agent_id": body.to_agent,
                "agent_name": consulted_name,
                "question": consult_question,
                "display_prefix": display_prefix,
                "timestamp": start_timestamp,
            })

            with use_call_config(consult_call_config):
              async for event in consulted_agent.chat(
                user_message=consult_prompt,
                stream=True,
                session_id=body.from_session,
                conversation_history=normalized_history,
                system_extra=system_extra,
              ):
                etype = event.get("type", "content")
                payload = _build_runtime_transport_event(
                    event,
                    agent_id=body.to_agent,
                    session_id=session.id,
                )
                if payload is None:
                    continue
                runtime_events.append(dict(event))
                if etype == "content":
                    response_text += event.get("text", "")
                yield encode_sse(payload)

            response_text_stripped = response_text.strip()
            if not response_text_stripped:
                raise ValueError("征求意见失败：未获得有效回复")

            message_payload = await persist_consult_response(
                response_text_stripped,
                timestamp=start_timestamp,
                runtime_events=runtime_events,
            )
            yield encode_sse({
                "type": "consult_end",
                "status": "success",
                "session_id": session.id,
                "question": consult_question,
                "agent_id": body.to_agent,
                "agent_name": consulted_name,
                "response": response_text_stripped,
                "message": message_payload,
            })
            yield "data: [DONE]\n\n"
        except Exception as e:
            _, payload = build_error_payload(e)
            payload["type"] = "error"
            yield encode_sse(payload)
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )

@router.post("/social/collab-chat")
async def collab_chat(body: CollabChatRequest):
    """协作对话 SSE 流

    用户发消息 → Orchestrator 安排发言顺序
    → 各角色依次流式回复 → 回复注入下一个角色的上下文
    → 所有角色回复完毕 → 场景推进
    首次请求创建正式 session，解散时删除。
    """
    orch = get_orchestrator()
    agent_mgr = get_agent_manager()
    session_mgr = get_session_manager()

    # 确定 scene_id：优先从请求体，其次从 session metadata
    scene_id = body.scene_id
    if not scene_id and body.session_id:
        # 从 session metadata 恢复 scene_id
        existing_session = await session_mgr.get_session(body.session_id)
        if existing_session and existing_session.metadata.get("scene_id"):
            scene_id = existing_session.metadata["scene_id"]

    if not scene_id:
        raise HTTPException(status_code=400, detail="缺少 scene_id 且无法从 session 恢复")

    scene = orch.get_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=404, detail=f"场景 {scene_id} 不存在")

    # Session 管理
    session_id = body.session_id
    if not body.session_id:
        # 首次请求，创建正式 session
        participant_names = []
        for pid in scene.participants:
            info = agent_mgr.get_agent(pid)
            participant_names.append(info.get("name", pid) if info else pid)
        # 同上方 create_collab_scene：标题只放参与者，场景类型走前端 tag。
        title = '、'.join(participant_names) if participant_names else "协作"
        session = await session_mgr.create_session(
            agent_id=scene.participants[0] if scene.participants else "default",
            title=title,
            model=body.model,
            collab_type="scene",
            scene_id=scene_id,
            scene_type=scene.scene_type,
            participants=list(scene.participants or []),
        )
        session_id = session.id
    orch = get_orchestrator()
    scene = orch.get_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=404, detail="场景不存在")
    if not scene.is_active:
        raise HTTPException(status_code=400, detail="场景已结束")

    session_mgr = get_session_manager()
    agent_mgr = get_agent_manager()

    async def stream_collab():
        """协作聊天 SSE 流"""
        import asyncio as _asyncio

        # 首条事件返回 session_id
        yield _encode_sse({"type": "session_info", "session_id": session_id})

        # 确定发言顺序
        # 优先级：speakers（新版多选+排序）> from_agent（旧版单人插队）> 默认 turn_order
        # speakers 语义：只让列表里的人按指定顺序发言，允许同一角色重复出现（如 a→b→a）。
        # 校验：每项必须是当前场景参与者；非参与者直接丢弃，避免后端拒绝整条请求带来糟糕 UX。
        participant_set = set(scene.participants or [])
        if body.speakers:
            turn_order = [aid for aid in body.speakers if aid in participant_set]
            # 全被过滤光（前端传了一堆 stale id）→ 退回默认顺序，至少能让群里有人发言。
            if not turn_order:
                turn_order = list(scene.turn_order)
        else:
            turn_order = list(scene.turn_order)
            if body.from_agent and body.from_agent in turn_order:
                # 指定角色先发言（旧版单人插队语义）
                turn_order.remove(body.from_agent)
                turn_order.insert(0, body.from_agent)

        def _build_scene_prompt_for(agent_id: str, agent_name: str, *, blind_parallel: bool = False) -> str:
            other_info = {}
            graph = _ensure_social_graph()
            for other_id in scene.participants:
                if other_id != agent_id:
                    other_agents = agent_mgr.get_agent(other_id)
                    other_name = other_agents.get("name", other_id) if other_agents else other_id
                    rel = graph.get_relationship(agent_id, other_id)
                    other_info[other_id] = {
                        "name": other_name,
                        "bond_type": ", ".join(rel.bond_types) if rel else "未知",
                        "affinity": rel.affinity if rel else 0,
                        "what_you_know": "、".join(rel.get_knowledge(agent_id)) if rel else "",
                    }
            if blind_parallel:
                return orch.build_scene_system_prompt(
                    scene=scene,
                    agent_id=agent_id,
                    agent_name=agent_name,
                    other_agents_info=other_info,
                    blind_parallel=True,
                )
            return orch.build_scene_system_prompt(
                scene=scene,
                agent_id=agent_id,
                agent_name=agent_name,
                other_agents_info=other_info,
            )

        # 收集各角色回复（按真实发言顺序保留，允许同轮同一角色重复发言如 a→b→a），注入后续角色上下文
        accumulated_turns: List[Tuple[str, str, Dict[str, Any]]] = []
        parallel_group_id: Optional[str] = None
        lane_agent_id: Optional[str] = None
        parallel_order = list(dict.fromkeys(turn_order)) if body.mode == "parallel" else []
        use_parallel = body.mode == "parallel" and len(parallel_order) >= 2
        use_lane = (
            not use_parallel
            and body.mode == "lane"
            and bool(body.parallel_group_id)
            and len(turn_order) >= 1
        )

        if use_parallel:
            # ===== 并行盲答模式：全部目标角色并发独立思考与流式输出，互不见本轮他人回复 =====
            parallel_entries: List[Tuple[int, str, str]] = []
            for aid in parallel_order:
                info = agent_mgr.get_agent(aid)
                if not info:
                    continue
                parallel_entries.append((len(parallel_entries), aid, info.get("name", aid)))

            if len(parallel_entries) >= 2:
                parallel_group_id = f"pg_{uuid.uuid4().hex[:10]}"
                total_parallel = len(parallel_entries)
                blind_user_message = f"用户说：{body.message}"

                yield _encode_sse({
                    "type": "parallel_start",
                    "parallel_group_id": parallel_group_id,
                    "participants": [aid for _, aid, _ in parallel_entries],
                    "total_turns": total_parallel,
                })

                # 按确定顺序预先推送全部 agent_start，前端立即固定出左到右并列对比卡片
                for slot_idx, aid, aname in parallel_entries:
                    yield _encode_sse({
                        "type": "agent_start",
                        "agent_id": aid,
                        "agent_name": aname,
                        "turn": slot_idx + 1,
                        "total_turns": total_parallel,
                        "mode": "parallel",
                        "parallel_group_id": parallel_group_id,
                    })

                out_queue: "asyncio.Queue[Tuple[str, Any]]" = asyncio.Queue()
                results_by_slot: Dict[int, Tuple[str, str, Dict[str, Any]]] = {}
                parallel_sem = asyncio.Semaphore(PARALLEL_MAX_CONCURRENCY)

                async def _run_parallel_worker(slot_idx: int, aid: str, aname: str) -> None:
                    strict_token = _collab_strict_sidecar_var.set(True)
                    clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
                    try:
                        async with parallel_sem:
                            scene_prompt = _build_scene_prompt_for(aid, aname, blind_parallel=True)
                            agent = get_agent(aid)
                            if not agent:
                                await out_queue.put(("chunk", _encode_sse({
                                    "type": "agent_error",
                                    "agent_id": aid,
                                    "error": "角色不可用",
                                    "parallel_group_id": parallel_group_id,
                                })))
                                return

                            turn_state: Dict[str, Any] = {}
                            async for chunk in _stream_collab_agent_turn(
                                agent=agent,
                                agent_id=aid,
                                user_message=blind_user_message,
                                session_id=session_id,
                                system_extra=scene_prompt,
                                requested_model=body.model,
                                turn_state=turn_state,
                            ):
                                await out_queue.put(("chunk", chunk))

                            if turn_state.get("error"):
                                await out_queue.put(("chunk", _encode_sse({
                                    "type": "agent_error",
                                    "agent_id": aid,
                                    "error": turn_state["error"],
                                    "parallel_group_id": parallel_group_id,
                                })))
                                return

                            response_text = turn_state.get("response_text", "")
                            resolved_payload = _resolve_runtime_message_payload(
                                turn_state.get("payload"),
                                response_text,
                                aid,
                            )
                            results_by_slot[slot_idx] = (aid, response_text, resolved_payload)
                            await out_queue.put(("chunk", _encode_sse({
                                "type": "agent_end",
                                "agent_id": aid,
                                "agent_name": aname,
                                "parallel_group_id": parallel_group_id,
                            })))
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        await out_queue.put(("chunk", _encode_sse({
                            "type": "agent_error",
                            "agent_id": aid,
                            "error": str(exc),
                            "parallel_group_id": parallel_group_id,
                        })))
                    finally:
                        _skip_memory_context_var.reset(clean_token)
                        _collab_strict_sidecar_var.reset(strict_token)
                        await out_queue.put(("done", slot_idx))

                worker_tasks = [
                    asyncio.create_task(_run_parallel_worker(slot_idx, aid, aname))
                    for slot_idx, aid, aname in parallel_entries
                ]
                try:
                    finished = 0
                    while finished < len(worker_tasks):
                        kind, payload_item = await out_queue.get()
                        if kind == "done":
                            finished += 1
                            continue
                        if kind == "chunk" and payload_item:
                            yield payload_item
                finally:
                    for task in worker_tasks:
                        if not task.done():
                            task.cancel()
                    if worker_tasks:
                        await asyncio.gather(*worker_tasks, return_exceptions=True)

                # 按原始左到右 slot 顺序落盘，确保刷新后重放顺序与并发展示一致
                for slot_idx in range(total_parallel):
                    if slot_idx in results_by_slot:
                        accumulated_turns.append(results_by_slot[slot_idx])

                yield _encode_sse({
                    "type": "parallel_end",
                    "parallel_group_id": parallel_group_id,
                    "completed_agents": [aid for aid, _, _ in accumulated_turns],
                })
            else:
                use_parallel = False

        if use_lane:
            # ===== 独立泳道单角色追问模式：仅该角色回应，历史严格隔离（看不见同波次他角支线）=====
            lane_agent_id = turn_order[0]
            parallel_group_id = body.parallel_group_id
            agent_info = agent_mgr.get_agent(lane_agent_id)
            if agent_info:
                agent_name = agent_info.get("name", lane_agent_id)
                strict_token = _collab_strict_sidecar_var.set(True)
                isolated_token = _collab_isolated_group_var.set(parallel_group_id)
                clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
                try:
                    scene_prompt = _build_scene_prompt_for(lane_agent_id, agent_name, blind_parallel=True)
                    yield _encode_sse({
                        "type": "agent_start",
                        "agent_id": lane_agent_id,
                        "agent_name": agent_name,
                        "turn": 1,
                        "total_turns": 1,
                        "mode": "lane",
                        "parallel_group_id": parallel_group_id,
                        "lane_agent_id": lane_agent_id,
                    })

                    agent = get_agent(lane_agent_id)
                    if not agent:
                        yield _encode_sse({
                            "type": "agent_error",
                            "agent_id": lane_agent_id,
                            "error": "角色不可用",
                            "parallel_group_id": parallel_group_id,
                            "lane_agent_id": lane_agent_id,
                        })
                    else:
                        turn_state: Dict[str, Any] = {}
                        async for chunk in _stream_collab_agent_turn(
                            agent=agent,
                            agent_id=lane_agent_id,
                            user_message=f"用户说：{body.message}",
                            session_id=session_id,
                            system_extra=scene_prompt,
                            requested_model=body.model,
                            turn_state=turn_state,
                        ):
                            yield chunk

                        if turn_state.get("error"):
                            yield _encode_sse({
                                "type": "agent_error",
                                "agent_id": lane_agent_id,
                                "error": turn_state["error"],
                                "parallel_group_id": parallel_group_id,
                                "lane_agent_id": lane_agent_id,
                            })
                        else:
                            response_text = turn_state.get("response_text", "")
                            resolved_payload = _resolve_runtime_message_payload(
                                turn_state.get("payload"),
                                response_text,
                                lane_agent_id,
                            )
                            accumulated_turns.append((lane_agent_id, response_text, resolved_payload))
                            yield _encode_sse({
                                "type": "agent_end",
                                "agent_id": lane_agent_id,
                                "agent_name": agent_name,
                                "parallel_group_id": parallel_group_id,
                                "lane_agent_id": lane_agent_id,
                            })
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    yield _encode_sse({
                        "type": "agent_error",
                        "agent_id": lane_agent_id,
                        "error": str(e),
                        "parallel_group_id": parallel_group_id,
                        "lane_agent_id": lane_agent_id,
                    })
                finally:
                    _skip_memory_context_var.reset(clean_token)
                    _collab_isolated_group_var.reset(isolated_token)
                    _collab_strict_sidecar_var.reset(strict_token)

        if not use_parallel and not use_lane:
            clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
            try:
                for idx, agent_id in enumerate(turn_order):
                    try:
                        # 获取角色信息
                        agent_info = agent_mgr.get_agent(agent_id)
                        if not agent_info:
                            continue

                        agent_name = agent_info.get("name", agent_id)
                        scene_prompt = _build_scene_prompt_for(agent_id, agent_name, blind_parallel=False)

                        # 构建用户消息（按时间序包含本轮之前所有发言；同轮自己再次发言时标明“你刚才”）
                        context_parts = []
                        context_parts.append(f"用户说：{body.message}")
                        for prev_id, prev_resp, _prev_payload in accumulated_turns:
                            prev_agent = agent_mgr.get_agent(prev_id)
                            prev_name = prev_agent.get("name", prev_id) if prev_agent else prev_id
                            if prev_id == agent_id:
                                context_parts.append(f"{prev_name}（你刚才）说：{prev_resp}")
                            else:
                                context_parts.append(f"{prev_name}说：{prev_resp}")

                        full_message = "\n\n".join(context_parts)

                        # 发送 SSE 事件：角色开始发言
                        yield _encode_sse({
                            "type": "agent_start",
                            "agent_id": agent_id,
                            "agent_name": agent_name,
                            "turn": idx + 1,
                            "total_turns": len(turn_order),
                        })

                        # 调用角色 LLM
                        agent = get_agent(agent_id)
                        if not agent:
                            yield _encode_sse({
                                "type": "agent_error",
                                "agent_id": agent_id,
                                "error": "角色不可用",
                            })
                            continue

                        turn_state: Dict[str, Any] = {}
                        async for chunk in _stream_collab_agent_turn(
                            agent=agent,
                            agent_id=agent_id,
                            user_message=full_message,
                            session_id=session_id,
                            system_extra=scene_prompt,
                            requested_model=body.model,
                            turn_state=turn_state,
                        ):
                            yield chunk

                        if turn_state.get("error"):
                            yield _encode_sse({
                                "type": "agent_error",
                                "agent_id": agent_id,
                                "error": turn_state["error"],
                            })
                            continue

                        response_text = turn_state.get("response_text", "")
                        resolved_payload = _resolve_runtime_message_payload(
                            turn_state.get("payload"),
                            response_text,
                            agent_id,
                        )
                        accumulated_turns.append((agent_id, response_text, resolved_payload))

                        # 发送 SSE 事件：角色发言结束
                        yield _encode_sse({
                            "type": "agent_end",
                            "agent_id": agent_id,
                            "agent_name": agent_name,
                        })

                    except Exception as e:
                        yield _encode_sse({
                            "type": "agent_error",
                            "agent_id": agent_id,
                            "error": str(e),
                        })
                        continue
            finally:
                _skip_memory_context_var.reset(clean_token)

        # ===== 收尾：持久化 + 关系更新 + 推进场景 =====
        # 关键：所有步骤必须容错，确保末尾的 [DONE] 一定被 yield，
        # 否则前端会收到 TypeError: network error（流被异常截断）。
        try:
            if accumulated_turns:
                try:
                    persist_kwargs: Dict[str, Any] = {
                        "session_id": session_id,
                        "user_message": body.message,
                        "responses": [(aid, text) for aid, text, _ in accumulated_turns],
                        "payloads": [payload for _, _, payload in accumulated_turns],
                    }
                    if parallel_group_id:
                        persist_kwargs["parallel_group_id"] = parallel_group_id
                    if lane_agent_id:
                        persist_kwargs["lane_agent_id"] = lane_agent_id
                    await _persist_collab_messages(**persist_kwargs)
                except Exception as e:
                    logger.error("[collab_chat] 持久化协作消息失败: %s", e, exc_info=True)

                try:
                    spoke_ids = {aid for aid, _, _ in accumulated_turns}
                    participants = [pid for pid in scene.participants if pid in spoke_ids]
                    if len(participants) >= 2:
                        event_type = _classify_collab_event(scene.scene_type)
                        description = (body.message or "")[:80]
                        for i, agent_a in enumerate(participants):
                            for agent_b in participants[i + 1:]:
                                _apply_pair_affinity_update(agent_a, agent_b, event_type, description)
                        _flush_social_and_game_state()
                except Exception as e:
                    logger.error("[collab_chat] 关系/状态更新失败: %s", e, exc_info=True)

            # 推进场景（用 local scene_id；body.scene_id 在续聊时可能为空）
            # 并行盲答 / 独立泳道阶段不把单人回复写入 scene.shared_context["dialogue_history"]，
            # 防止未合流前通过 system prompt 里的“之前的对话”泄露给兄弟泳道。
            try:
                last_response = (
                    None
                    if (use_parallel or use_lane)
                    else (accumulated_turns[-1][1] if accumulated_turns else None)
                )
                orch.advance_scene(scene_id, last_response)
                updated_scene = orch.get_scene(scene_id)
                is_still_active = updated_scene.is_active if updated_scene else False
                if not is_still_active:
                    try:
                        ended_session = await session_mgr.get_session(session_id)
                        _notify_session_end_for_participants(
                            ended_session,
                            extra_participants=scene.participants,
                            memory_manager_factory=get_memory_manager,
                        )
                    except Exception as end_exc:
                        logger.warning("[collab_chat] 场景自然结束记忆结算失败: %s", end_exc)
                yield _encode_sse({
                    "type": "scene_update",
                    "scene_id": scene_id,
                    "is_active": is_still_active,
                    "phase": updated_scene.phase if updated_scene else "resolved",
                    # 2026-09-29：补 current_turn，前端 header 轮次才能随流实时走。
                    # advance_scene 原地更新 scene 对象；场景被 resolve 移出 _scenes 后
                    # get_scene 返回 None，用路由开头取到的同一对象兜底（同一实例）。
                    "current_turn": (updated_scene.current_turn if updated_scene else scene.current_turn),
                })
            except Exception as e:
                logger.error("[collab_chat] 推进场景失败: %s", e, exc_info=True)
        finally:
            # 无论如何都送出终止哨兵，前端才能干净关流
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        stream_collab(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )

@router.delete("/social/collab-chat/{scene_id}")
async def dismiss_collab_scene(scene_id: str):
    """解散叙事场景（为所有参与角色结算记忆 + 解决场景 + 删除关联 session）"""
    orch = get_orchestrator()
    session_mgr = get_session_manager()
    scene = orch.get_scene(scene_id)
    extra_participants = list(scene.participants) if scene else None

    # 通过 metadata.collab_type + scene_id 查找关联 session（即便场景已先 resolve 也能完成收尾）
    sessions_map = getattr(session_mgr, "_sessions", None) or {}
    for sid, sess in list(sessions_map.items()):
        meta = getattr(sess, "metadata", None) or {}
        if meta.get("collab_type") == "scene" and meta.get("scene_id") == scene_id:
            _notify_session_end_for_participants(
                sess,
                extra_participants=extra_participants,
                memory_manager_factory=get_memory_manager,
            )
            await session_mgr.delete_session(sid)
            break

    if scene:
        # 解决场景
        orch.resolve_scene(scene_id)
    return {"status": "success", "scene_id": scene_id}
