"""模型分层自适应记忆治理策略（Phase 2 · Model-Tier Adaptive Governance）。

理论依据（Anthropic 2026-11《The Components of Agent Memory》）：
- 前沿强模型（Opus / Sonnet 4.5+ / GPT-5 / o3 / Gemini Pro / DeepSeek-R1）能够自律维护精炼
  的互链 Wiki 知识网，只需给清晰的目标导向说明即可吃满 Bitter Lesson 红利；
- 轻量/小参数模型（Haiku / Flash-Lite / Mini / 7B-32B 本地模型）在缺少护栏时容易退化为
  "413 文件垃圾抽屉"，需要更紧的专题软上限、关闭自由跨链并提高 AutoDream 清理频率。

柳如烟支持多模型混搭，本模块基于当前模型 ID 确定性地给出治理档位（frontier / standard / light），
零外部依赖、零 LLM 调用。
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal, Optional

ModelTier = Literal["frontier", "standard", "light"]

# 轻量/小模型模式优先检测（避免 claude-haiku-4 或 gpt-5-mini 被误判为 frontier）
_LIGHT_PATTERNS = (
    re.compile(r"\b(?:haiku|nano|mini|lite|micro|tiny|small|turbo|flash-lite)\b", re.IGNORECASE),
    re.compile(r"(?:^|[-_/])(?:1\.5b|3b|7b|8b|9b|12b|14b|20b|24b|27b|32b)(?:$|[-_/:])", re.IGNORECASE),
    re.compile(r"gemini.*flash(?!.*thinking)", re.IGNORECASE),
)

# 前沿强模型模式
_FRONTIER_PATTERNS = (
    re.compile(r"claude.*(?:opus|fable|mythos)", re.IGNORECASE),
    re.compile(r"claude.*sonnet.*(?:4\.5|4\.6|4-5|4-6|5)", re.IGNORECASE),
    re.compile(r"\bgpt-?(?:5(?:\.\d+)?|6)\b", re.IGNORECASE),
    re.compile(r"\bo[34](?:$|[-_])", re.IGNORECASE),
    re.compile(r"gemini[-_/]?(?:2\.5|3|4).*pro", re.IGNORECASE),
    re.compile(r"deepseek[-_/]?(?:r1|v3\.2|reasoner)", re.IGNORECASE),
    re.compile(r"\bgrok-?4\b", re.IGNORECASE),
)


@dataclass(frozen=True)
class MemoryGovernancePolicy:
    tier: ModelTier
    topics_soft_limit: int
    allow_wiki_linking: bool
    prompt_style: Literal["concise_goal", "structured", "strict_guardrails"]
    dream_min_interval_hours: float
    dream_min_sessions: int
    max_topic_inject_count: int


_POLICIES = {
    "frontier": MemoryGovernancePolicy(
        tier="frontier",
        topics_soft_limit=12,
        allow_wiki_linking=True,
        prompt_style="concise_goal",
        dream_min_interval_hours=24.0,
        dream_min_sessions=4,
        max_topic_inject_count=2,
    ),
    "standard": MemoryGovernancePolicy(
        tier="standard",
        topics_soft_limit=8,
        allow_wiki_linking=True,
        prompt_style="structured",
        dream_min_interval_hours=24.0,
        dream_min_sessions=3,
        max_topic_inject_count=2,
    ),
    "light": MemoryGovernancePolicy(
        tier="light",
        topics_soft_limit=5,
        allow_wiki_linking=False,
        prompt_style="strict_guardrails",
        dream_min_interval_hours=12.0,
        dream_min_sessions=2,
        max_topic_inject_count=1,
    ),
}


def classify_model_tier(model_id: Optional[str]) -> ModelTier:
    """根据 model_id 推断记忆治理能力档位：frontier / standard / light。"""
    mid = (model_id or "").strip()
    if not mid:
        return "standard"
    # light 优先匹配（例如 gpt-5-mini / gemini-2.5-flash / claude-haiku-4.5）
    if any(p.search(mid) for p in _LIGHT_PATTERNS):
        return "light"
    if any(p.search(mid) for p in _FRONTIER_PATTERNS):
        return "frontier"
    return "standard"


def get_governance_policy(model_id: Optional[str] = None) -> MemoryGovernancePolicy:
    """获取指定模型（或当前活跃调用上下文模型）的自适应记忆治理策略。"""
    resolved_model = model_id
    if not resolved_model:
        try:
            from .llm_client import _active_call_config_var

            cc = _active_call_config_var.get()
            if cc is not None and getattr(cc, "model", None):
                resolved_model = str(cc.model)
        except Exception:
            resolved_model = None
    tier = classify_model_tier(resolved_model)
    return _POLICIES[tier]
