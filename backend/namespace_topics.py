"""项目命名空间“树叉层”（topics/*.md）纯存储与按需摘枝模块。

职责：
- 每个项目空间（namespaces/{ns_id}/）下的 `topics/{topic_name}.md` 保存该项目的专题知识；
- `FACTS.md` 作为精炼的树干根节点（常驻注入），`topics/*.md` 按当前话题动态摘取 1~2 个注入；
- 保持零外部依赖（不依赖 LLM / Agent / Session），所有文件写操作配合 NamespaceManager 的 RLock 原子落盘。
"""
from __future__ import annotations

from datetime import datetime
import os
from pathlib import Path
import re
from typing import Any, Callable, Dict, List, Optional


MAX_TOPICS_SOFT_LIMIT = 8
MAX_TOPIC_INJECT_COUNT = 2
TOPIC_INJECT_BUDGET_CHARS = 3200
TOPIC_MERGE_MAX_CHARS = 6000

_ILLEGAL_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_CODE_SPAN_OR_FENCE_RE = re.compile(r"```[\s\S]*?```|`[^`\n]+`")
_WIKI_LINK_RE = re.compile(r"\[\[([^\[\]\n]{1,80})\]\]")


def _parse_wiki_target(raw_inner: str) -> Optional[Dict[str, Optional[str]]]:
    """解析 `[[专题名]]`、`[[专题名|别名]]` 或 `[[项目名:专题名]]`。"""
    raw = (raw_inner or "").strip()
    if not raw:
        return None
    alias: Optional[str] = None
    if "|" in raw:
        target_part, alias_part = raw.split("|", 1)
        raw_target = target_part.strip()
        alias = alias_part.strip() or None
    else:
        raw_target = raw

    ns_name: Optional[str] = None
    if ":" in raw_target:
        left, right = raw_target.split(":", 1)
        ns_name = left.strip() or None
        topic_raw = right.strip()
    elif "：" in raw_target:
        left, right = raw_target.split("：", 1)
        ns_name = left.strip() or None
        topic_raw = right.strip()
    else:
        topic_raw = raw_target

    topic_safe = sanitize_topic_name(topic_raw)
    if not topic_safe:
        return None
    return {
        "namespace": ns_name,
        "topic": topic_safe,
        "alias": alias,
        "raw": raw,
    }


def extract_wiki_links(content: str) -> List[Dict[str, Optional[str]]]:
    """从 Markdown 正文中提取 `[[topic]]` / `[[ns:topic]]` 互链（自动忽略代码块与行内代码）。"""
    if not content:
        return []
    scrubbed = _CODE_SPAN_OR_FENCE_RE.sub("", content)
    links: List[Dict[str, Optional[str]]] = []
    seen: set[tuple[Optional[str], str]] = set()
    for m in _WIKI_LINK_RE.finditer(scrubbed):
        parsed = _parse_wiki_target(m.group(1))
        if parsed is None:
            continue
        key = (parsed["namespace"], str(parsed["topic"]))
        if key in seen:
            continue
        seen.add(key)
        links.append(parsed)
    return links


def repair_broken_wiki_links(
    content: str,
    valid_topics: set[str],
    rename_map: Optional[Dict[str, str]] = None,
    *,
    strip_broken: bool = True,
) -> tuple[str, int]:
    """修复 Markdown 正文中的失效或已合并重命名的本地 `[[topic]]` 链接（跳过代码块）。

    - 命中 `rename_map` → 重写为 `[[new_topic]]`（或 `[[new_topic|alias]]`）
    - 当 `strip_broken=True` 且不在 `valid_topics`（本地链接）→ 剥掉双括号退回纯文本
    - 跨项目链接 `[[ns:topic]]` 保持不变
    """
    if not content or "[[" not in content:
        return content, 0

    rmap = {sanitize_topic_name(k): sanitize_topic_name(v) for k, v in (rename_map or {}).items()}
    fixes = 0

    def _rewrite_segment(seg: str) -> str:
        nonlocal fixes

        def _repl(m: re.Match) -> str:
            nonlocal fixes
            parsed = _parse_wiki_target(m.group(1))
            if parsed is None or parsed["namespace"] is not None:
                return m.group(0)
            tgt = str(parsed["topic"])
            alias = parsed["alias"]
            if tgt in rmap and rmap[tgt] and rmap[tgt] != tgt:
                new_tgt = rmap[tgt]
                fixes += 1
                return f"[[{new_tgt}|{alias}]]" if alias else f"[[{new_tgt}]]"
            if strip_broken and tgt not in valid_topics:
                fixes += 1
                return alias or tgt
            return m.group(0)

        return _WIKI_LINK_RE.sub(_repl, seg)

    # 切分代码块与非代码块，仅重写普通文本段
    out_parts: List[str] = []
    last_end = 0
    for cm in _CODE_SPAN_OR_FENCE_RE.finditer(content):
        if cm.start() > last_end:
            out_parts.append(_rewrite_segment(content[last_end : cm.start()]))
        out_parts.append(cm.group(0))
        last_end = cm.end()
    if last_end < len(content):
        out_parts.append(_rewrite_segment(content[last_end:]))
    return "".join(out_parts), fixes


def build_topic_link_graph(ns_dir: Path) -> Dict[str, Any]:
    """构建单个项目命名空间的互链图谱（覆盖 FACTS.md + topics/*.md）。

    Returns:
        {
            "outgoing": {node: [valid_local_target, ...]},
            "incoming": {topic: [source_node, ...]},
            "cross_project": [{"source": node, "namespace": ns, "topic": topic}],
            "broken": [{"source": node, "target": topic}],
        }
    """
    tdir = _topics_dir(ns_dir)
    topic_texts: Dict[str, str] = {}
    if tdir.exists() and tdir.is_dir():
        for p in sorted(tdir.glob("*.md"), key=lambda x: x.stem):
            try:
                topic_texts[p.stem] = p.read_text(encoding="utf-8")
            except OSError:
                continue

    valid_topics = set(topic_texts.keys())
    nodes: List[tuple[str, str]] = []
    facts_path = ns_dir / "FACTS.md"
    if facts_path.exists():
        try:
            nodes.append(("FACTS", facts_path.read_text(encoding="utf-8")))
        except OSError:
            pass
    for name, text in topic_texts.items():
        nodes.append((name, text))

    outgoing: Dict[str, List[str]] = {}
    incoming: Dict[str, List[str]] = {}
    cross_project: List[Dict[str, str]] = []
    broken: List[Dict[str, str]] = []

    for src, text in nodes:
        local_targets: List[str] = []
        for lk in extract_wiki_links(text):
            tgt = str(lk["topic"])
            if lk["namespace"]:
                cross_project.append({
                    "source": src,
                    "namespace": str(lk["namespace"]),
                    "topic": tgt,
                })
                continue
            if tgt == src:
                continue
            if tgt in valid_topics:
                if tgt not in local_targets:
                    local_targets.append(tgt)
                incoming.setdefault(tgt, [])
                if src not in incoming[tgt]:
                    incoming[tgt].append(src)
            else:
                broken.append({"source": src, "target": tgt})
        if local_targets:
            outgoing[src] = sorted(local_targets)

    incoming_sorted = {k: sorted(v) for k, v in sorted(incoming.items())}
    return {
        "outgoing": dict(sorted(outgoing.items())),
        "incoming": incoming_sorted,
        "cross_project": cross_project,
        "broken": broken,
    }


def sanitize_topic_name(name: str) -> str:
    """规范化树叉名，防止路径穿越和非法文件名字符。"""
    raw = str(name or "").strip()
    if not raw:
        return ""
    cleaned = raw.replace("..", "_")
    cleaned = _ILLEGAL_FILENAME_RE.sub("_", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" ._-")
    if len(cleaned) > 24:
        cleaned = cleaned[:24].rstrip(" ._-")
    return cleaned


def _atomic_write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)


def extract_topic_summary(content: str, max_len: int = 80) -> str:
    """从树叉 Markdown 正文提取干净的一行摘要。"""
    for line in (content or "").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("<!--") or s.startswith("---"):
            continue
        s = re.sub(r"^[-*+]\s+", "", s)
        s = re.sub(r"^\d+\.\s+", "", s)
        s = _MD_LINK_RE.sub(r"\1", s)
        s = s.replace("**", "").replace("__", "").replace("`", "")
        s = re.sub(r"\s+", " ", s).strip()
        if not s:
            continue
        if len(s) <= max_len:
            return s
        return s[: max_len - 1].rstrip() + "…"
    return ""


def _topics_dir(ns_dir: Path) -> Path:
    return ns_dir / "topics"


def _topic_path(ns_dir: Path, topic_name: str) -> Optional[Path]:
    safe = sanitize_topic_name(topic_name)
    if not safe:
        return None
    return _topics_dir(ns_dir) / f"{safe}.md"


def list_topics(ns_dir: Path) -> List[Dict[str, Any]]:
    """列出项目下全部专题树叉，按最近更新时间倒序（附带有效本地 `[[links]]` 出链）。"""
    tdir = _topics_dir(ns_dir)
    if not tdir.exists() or not tdir.is_dir():
        return []
    raw_files = list(tdir.glob("*.md"))
    valid_names = {p.stem for p in raw_files}
    items: List[Dict[str, Any]] = []
    for p in raw_files:
        try:
            stat = p.stat()
            text = p.read_text(encoding="utf-8")
            local_links = sorted({
                str(lk["topic"])
                for lk in extract_wiki_links(text)
                if lk["namespace"] is None and lk["topic"] in valid_names and lk["topic"] != p.stem
            })
            items.append({
                "name": p.stem,
                "filename": p.name,
                "summary": extract_topic_summary(text),
                "chars": len(text),
                "links": local_links,
                "updated_at": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
                "_mtime": stat.st_mtime,
            })
        except OSError:
            continue
    items.sort(key=lambda x: x.get("_mtime", 0), reverse=True)
    for it in items:
        it.pop("_mtime", None)
    return items


def read_topic(ns_dir: Path, topic_name: str) -> str:
    path = _topic_path(ns_dir, topic_name)
    if path is None or not path.exists():
        return ""
    return path.read_text(encoding="utf-8")


def write_topic(
    ns_dir: Path,
    topic_name: str,
    content: str,
    writer: Callable[[Path, str], None] = _atomic_write,
) -> str:
    safe = sanitize_topic_name(topic_name)
    if not safe:
        raise ValueError("树叉名称不能为空或全为非法字符")
    path = _topics_dir(ns_dir) / f"{safe}.md"
    normalized = (content or "").rstrip() + "\n"
    writer(path, normalized)
    return safe


def delete_topic(ns_dir: Path, topic_name: str) -> bool:
    path = _topic_path(ns_dir, topic_name)
    if path is None or not path.exists():
        return False
    path.unlink()
    return True


def merge_topics(
    ns_dir: Path,
    source_topic: str,
    target_topic: str,
    merged_content: Optional[str] = None,
) -> str:
    """合并或重命名树叉：将 source_topic 合并入 target_topic 并删除 source。"""
    src_safe = sanitize_topic_name(source_topic)
    tgt_safe = sanitize_topic_name(target_topic)
    if not src_safe or not tgt_safe:
        raise ValueError("源树叉与目标树叉名称均不能为空")

    src_path = _topics_dir(ns_dir) / f"{src_safe}.md"
    if not src_path.exists():
        raise FileNotFoundError(f"源树叉不存在: {src_safe}")

    src_text = src_path.read_text(encoding="utf-8")
    if merged_content is not None:
        final_text = merged_content
    elif src_safe == tgt_safe:
        final_text = src_text
    else:
        tgt_text = read_topic(ns_dir, tgt_safe).strip()
        if not tgt_text:
            # 重命名：尽量替换首行标题
            lines = src_text.splitlines()
            if lines and lines[0].lstrip().startswith("#"):
                lines[0] = f"# {tgt_safe}"
                final_text = "\n".join(lines)
            else:
                final_text = f"# {tgt_safe}\n\n{src_text.strip()}"
        else:
            # 简单去重合并：保留目标全文，把源树叉非标题且未在目标中出现的行追加进来
            tgt_lines_set = {ln.strip() for ln in tgt_text.splitlines() if ln.strip()}
            extra_lines = [
                ln for ln in src_text.splitlines()
                if ln.strip()
                and not ln.lstrip().startswith("# ")
                and ln.strip() not in tgt_lines_set
            ]
            if extra_lines:
                final_text = tgt_text + f"\n\n### 合并自「{src_safe}」\n" + "\n".join(extra_lines)
            else:
                final_text = tgt_text

    write_topic(ns_dir, tgt_safe, final_text)
    if src_safe != tgt_safe and src_path.exists():
        src_path.unlink()
        # 同步重写 FACTS.md 与同项目其他专题中指向旧树叉名的 [[src_safe]] 链接，维护 Wiki 图一致性
        tdir = _topics_dir(ns_dir)
        valid_after = {p.stem for p in tdir.glob("*.md")} if tdir.exists() else set()
        rename_map = {src_safe: tgt_safe}
        facts_p = ns_dir / "FACTS.md"
        if facts_p.exists():
            try:
                old_f = facts_p.read_text(encoding="utf-8")
                fixed_f, n_f = repair_broken_wiki_links(
                    old_f, valid_after, rename_map=rename_map, strip_broken=False
                )
                if n_f > 0:
                    _atomic_write(facts_p, fixed_f)
            except OSError:
                pass
        if tdir.exists():
            for p in tdir.glob("*.md"):
                try:
                    old_t = p.read_text(encoding="utf-8")
                    fixed_t, n_t = repair_broken_wiki_links(
                        old_t, valid_after, rename_map=rename_map, strip_broken=False
                    )
                    if n_t > 0:
                        _atomic_write(p, fixed_t)
                except OSError:
                    pass
    return tgt_safe


def _tokenize_for_topic_match(query_text: str) -> tuple[List[str], List[str]]:
    """返回 `(完整词/短语 tokens, 中文 2-gram tokens)`（全部小写）。"""
    q = (query_text or "").strip().lower()
    if not q:
        return [], []
    words: List[str] = []
    seen_w = set()
    for tok in re.findall(r"[a-z0-9_.\-]{2,}|[\u4e00-\u9fff]{2,}", q):
        if tok not in seen_w:
            seen_w.add(tok)
            words.append(tok)

    bigrams: List[str] = []
    seen_bg = set(seen_w)
    for seg in re.findall(r"[\u4e00-\u9fff]{3,}", q):
        for i in range(len(seg) - 1):
            bg = seg[i : i + 2]
            if bg not in seen_bg:
                seen_bg.add(bg)
                bigrams.append(bg)
    return words, bigrams


def select_relevant_topics(
    ns_dir: Path,
    query_text: str,
    max_count: int = MAX_TOPIC_INJECT_COUNT,
    max_total_chars: int = TOPIC_INJECT_BUDGET_CHARS,
) -> List[Dict[str, Any]]:
    """按当前话题从 topics/*.md 中精准摘取最相关的 1~2 个树叉。"""
    if not query_text or not query_text.strip() or max_count <= 0:
        return []
    tdir = _topics_dir(ns_dir)
    if not tdir.exists() or not tdir.is_dir():
        return []

    q_low = query_text.strip().lower()
    words, bigrams = _tokenize_for_topic_match(query_text)
    if not words and not bigrams:
        return []

    scored: List[tuple[int, float, Dict[str, Any]]] = []
    for p in tdir.glob("*.md"):
        try:
            stat = p.stat()
            content = p.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not content:
            continue

        name = p.stem
        name_low = name.lower()
        summary = extract_topic_summary(content)
        summary_low = summary.lower()
        body_low = content.lower()

        score = 0
        if len(name_low) >= 2 and name_low in q_low:
            score += 12
        for w in words:
            if w in name_low:
                score += 6
            if w in summary_low:
                score += 4
            if w in body_low:
                score += 2
        for bg in bigrams:
            if bg in name_low:
                score += 2
            if bg in summary_low:
                score += 1
            if bg in body_low:
                score += 1

        if score > 0:
            scored.append((
                score,
                stat.st_mtime,
                {
                    "name": name,
                    "summary": summary,
                    "content": content,
                    "score": score,
                },
            ))

    if not scored:
        return []

    scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
    picked: List[Dict[str, Any]] = []
    picked_names: set[str] = set()
    used_chars = 0
    for _, _, item in scored[:max_count]:
        content = item["content"]
        remaining = max_total_chars - used_chars
        if remaining <= 120:
            break
        if len(content) > remaining:
            content = content[: remaining - 12].rstrip() + "\n…（树叉已截断）"
        picked.append({**item, "content": content})
        picked_names.add(item["name"])
        used_chars += len(content)

    # Phase 1 Wiki 1-hop 联想扩展：若还有名额与字符预算，从已命中专题的 [[互链]] 邻居中拉取 1 个强关联专题
    if picked and len(picked) < max_count and (max_total_chars - used_chars) > 200:
        graph = build_topic_link_graph(ns_dir)
        outgoing = graph.get("outgoing") or {}
        incoming = graph.get("incoming") or {}
        neighbor_candidates: List[tuple[int, float, str, str]] = []
        seen_neighbors: set[str] = set()
        for base in picked:
            src_name = base["name"]
            linked = list(outgoing.get(src_name) or []) + [
                n for n in (incoming.get(src_name) or []) if n != "FACTS"
            ]
            for nb in linked:
                if nb in picked_names or nb in seen_neighbors:
                    continue
                nb_path = _topic_path(ns_dir, nb)
                if nb_path is None or not nb_path.exists():
                    continue
                try:
                    st = nb_path.stat()
                except OSError:
                    continue
                seen_neighbors.add(nb)
                # 出链优先于入链，同级按最新修改时间排序
                priority = 2 if nb in (outgoing.get(src_name) or []) else 1
                neighbor_candidates.append((priority, st.st_mtime, nb, src_name))

        neighbor_candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
        for _, _, nb_name, via_src in neighbor_candidates:
            if len(picked) >= max_count:
                break
            remaining = max_total_chars - used_chars
            if remaining <= 200:
                break
            nb_content = read_topic(ns_dir, nb_name).strip()
            if not nb_content:
                continue
            if len(nb_content) > remaining:
                nb_content = nb_content[: remaining - 12].rstrip() + "\n…（树叉已截断）"
            picked.append({
                "name": nb_name,
                "summary": extract_topic_summary(nb_content),
                "content": nb_content,
                "score": 1,
                "via_link": via_src,
            })
            picked_names.add(nb_name)
            used_chars += len(nb_content)

    return picked


def render_topics_catalog(topics: List[Dict[str, Any]]) -> str:
    """渲染树叉目录清单，常驻注入让模型知道有哪些专题与 `[[互链]]` 可按需读取。"""
    if not topics:
        return ""
    lines = []
    for t in topics:
        name = t.get("name") or ""
        summary = (t.get("summary") or "").strip()
        suffix = f"：{summary}" if summary else ""
        links = [str(x) for x in (t.get("links") or []) if str(x)][:3]
        link_hint = f"（关联：{'、'.join(f'[[{lk}]]' for lk in links)}）" if links else ""
        lines.append(f"- **{name}**{suffix}{link_hint}")
    return "\n".join(lines)
