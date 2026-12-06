"""
outline_file 工具 + 轻量语法检查 / 符号定位底座。

架构：
- Python: stdlib `ast`（零开销，精确含装饰器/基类/async/嵌套函数）
- TS / TSX / JS / JSX / Rust / Go: `tree-sitter` 轻量 C 语法解析器（精确到起止行、
  class/impl 方法归属、箭头函数与 React memo/forwardRef 组件；单文件 <2ms）；
  环境未安装 tree-sitter 时平滑退回精简 regex 兜底。
- 复用同一套解析底座提供：
  1. `outline_file_tool`: 文件大纲
  2. `find_symbol_range`: 给 `read_file(path=..., symbol=...)` 按符号名直达行段
  3. `check_syntax_errors`: 给 `write_file` / `edit` / `multi_edit` 写盘后 <15ms 即时语法自检
"""
from __future__ import annotations

import ast
import difflib
import json
import logging
import re
import tomllib
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

# 防 outline 自身炸：单文件超过这行数就拒（直接 read_file 也吃力）
_MAX_LINES = 50_000
# 单文件最多吐多少符号
_MAX_SYMBOLS = 500
# 写盘后语法自检体积阈值（512KB 以上跳过，保证 <15ms）
_MAX_SYNTAX_CHECK_BYTES = 512 * 1024


# ============================================================================
# 语言识别 & tree-sitter 惰性加载（缓存不可变 Language，线程安全）
# ============================================================================

_EXT_TO_LANG = {
    ".py": "python", ".pyi": "python",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".ts": "typescript", ".tsx": "typescript", ".d.ts": "typescript",
    ".rs": "rust",
    ".go": "go",
}

_TS_LANGUAGES: Dict[str, Any] = {}


def _detect_language(path: Path) -> str:
    name = path.name.lower()
    if name.endswith(".d.ts"):
        return "typescript"
    return _EXT_TO_LANG.get(path.suffix.lower(), "generic")


def _parser_key_for(path: Optional[Path], lang: str) -> str:
    if lang == "tsx":
        return "tsx"
    if lang == "typescript" and path is not None and path.suffix.lower() == ".tsx":
        return "tsx"
    return lang


def _get_ts_language(parser_key: str) -> Any:
    """惰性加载并缓存不可变 tree_sitter.Language；不可用返回 None。"""
    cached = _TS_LANGUAGES.get(parser_key)
    if cached is not None:
        return cached or None
    try:
        import tree_sitter as _ts
        if parser_key == "typescript":
            import tree_sitter_typescript as _mod
            lang_obj = _ts.Language(_mod.language_typescript())
        elif parser_key == "tsx":
            import tree_sitter_typescript as _mod
            lang_obj = _ts.Language(_mod.language_tsx())
        elif parser_key == "javascript":
            import tree_sitter_javascript as _mod
            lang_obj = _ts.Language(_mod.language())
        elif parser_key == "rust":
            import tree_sitter_rust as _mod
            lang_obj = _ts.Language(_mod.language())
        elif parser_key == "go":
            import tree_sitter_go as _mod
            lang_obj = _ts.Language(_mod.language())
        else:
            _TS_LANGUAGES[parser_key] = False
            return None
        _TS_LANGUAGES[parser_key] = lang_obj
        return lang_obj
    except Exception:
        _TS_LANGUAGES[parser_key] = False
        return None


def _parse_with_tree_sitter(source: str, parser_key: str):
    """返回 (tree, source_bytes) 或 (None, None)。每次构造轻量 Parser 保证多线程安全。"""
    lang_obj = _get_ts_language(parser_key)
    if lang_obj is None:
        return None, None
    import tree_sitter as _ts
    source_bytes = source.encode("utf-8")
    tree = _ts.Parser(lang_obj).parse(source_bytes)
    return tree, source_bytes


# ============================================================================
# Python: stdlib ast
# ============================================================================

def _outline_python(source: str) -> List[Dict[str, Any]]:
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return [{
            "kind": "syntax_error",
            "name": str(exc.msg or "syntax error"),
            "line_start": exc.lineno or 1,
            "line_end": exc.lineno or 1,
        }]

    symbols: List[Dict[str, Any]] = []

    def _decorator_name(dec: ast.expr) -> str:
        if isinstance(dec, ast.Call):
            return _decorator_name(dec.func) + "(...)"
        if isinstance(dec, ast.Attribute):
            return _decorator_name(dec.value) + "." + dec.attr
        if isinstance(dec, ast.Name):
            return dec.id
        return ast.unparse(dec) if hasattr(ast, "unparse") else "<expr>"

    def _start_line(node: ast.AST) -> int:
        decs = getattr(node, "decorator_list", None) or []
        return min((d.lineno for d in decs), default=getattr(node, "lineno", 1))

    def _walk(node: ast.AST, parent: Optional[str] = None) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                kind = "method" if parent else "function"
                symbols.append({
                    "kind": kind,
                    "name": child.name,
                    "line_start": _start_line(child),
                    "line_end": getattr(child, "end_lineno", child.lineno),
                    "is_async": isinstance(child, ast.AsyncFunctionDef),
                    "decorators": [_decorator_name(d) for d in child.decorator_list],
                    "parent": parent,
                })
                if not parent:
                    for inner in ast.iter_child_nodes(child):
                        if isinstance(inner, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            symbols.append({
                                "kind": "function",
                                "name": inner.name,
                                "line_start": _start_line(inner),
                                "line_end": getattr(inner, "end_lineno", inner.lineno),
                                "is_async": isinstance(inner, ast.AsyncFunctionDef),
                                "decorators": [_decorator_name(d) for d in inner.decorator_list],
                                "parent": child.name,
                            })
            elif isinstance(child, ast.ClassDef):
                bases = [
                    ast.unparse(b) if hasattr(ast, "unparse") else "<base>"
                    for b in child.bases
                ]
                symbols.append({
                    "kind": "class",
                    "name": child.name,
                    "line_start": _start_line(child),
                    "line_end": getattr(child, "end_lineno", child.lineno),
                    "bases": bases,
                    "decorators": [_decorator_name(d) for d in child.decorator_list],
                    "parent": parent,
                })
                _walk(child, parent=child.name)

    _walk(tree)
    return symbols


# ============================================================================
# Tree-sitter: TS / TSX / JS / JSX / Rust / Go
# ============================================================================

def _node_text(node, source_bytes: bytes) -> str:
    return source_bytes[node.start_byte:node.end_byte].decode("utf-8", errors="replace")


def _has_async_keyword(node) -> bool:
    for child in node.children:
        if child.type == "async":
            return True
        if child.type == "function_modifiers" and any(c.type == "async" for c in child.children):
            return True
    return False


def _unwrap_fn_expr(node, depth: int = 0):
    """识别箭头函数、函数表达式，或 memo(...)/forwardRef(...) 等 React HOC 包装函数。"""
    if node is None or depth > 2:
        return None
    if node.type in ("arrow_function", "function_expression", "generator_function"):
        return node
    if node.type == "call_expression":
        args = node.child_by_field_name("arguments")
        if args is not None:
            for arg in args.named_children:
                found = _unwrap_fn_expr(arg, depth + 1)
                if found is not None:
                    return found
    return None


def _sym(
    kind: str,
    name: str,
    node,
    *,
    parent: Optional[str] = None,
    is_async: Optional[bool] = None,
) -> Dict[str, Any]:
    d: Dict[str, Any] = {
        "kind": kind,
        "name": name,
        "line_start": node.start_point.row + 1,
        "line_end": node.end_point.row + 1,
    }
    if is_async is not None:
        d["is_async"] = is_async
    if parent:
        d["parent"] = parent
    return d


def _outline_ts_js_ast(root, source_bytes: bytes) -> List[Dict[str, Any]]:
    symbols: List[Dict[str, Any]] = []
    _TYPE_KINDS = {
        "interface_declaration": "interface",
        "type_alias_declaration": "type",
        "enum_declaration": "enum",
    }

    def _emit_class_members(class_node, cls_name: str) -> None:
        body = class_node.child_by_field_name("body")
        if body is None:
            return
        for member in body.named_children:
            name_node = member.child_by_field_name("name")
            if name_node is None:
                continue
            if member.type == "method_definition":
                symbols.append(_sym(
                    "method", _node_text(name_node, source_bytes), member,
                    parent=cls_name, is_async=_has_async_keyword(member),
                ))
            elif member.type in ("public_field_definition", "field_definition"):
                fn_node = _unwrap_fn_expr(member.child_by_field_name("value"))
                if fn_node is not None:
                    symbols.append(_sym(
                        "method", _node_text(name_node, source_bytes), member,
                        parent=cls_name, is_async=_has_async_keyword(fn_node),
                    ))

    def _visit_stmt(node, span_node=None) -> None:
        outer = span_node or node
        nt = node.type
        if nt == "export_statement":
            decl = node.child_by_field_name("declaration")
            if decl is not None:
                _visit_stmt(decl, span_node=node)
                return
            for child in node.named_children:
                if child.type in (
                    "class_declaration", "abstract_class_declaration",
                    "function_declaration", "generator_function_declaration",
                    "interface_declaration", "type_alias_declaration", "enum_declaration",
                    "lexical_declaration", "variable_declaration",
                ):
                    _visit_stmt(child, span_node=node)
            return

        if nt in ("class_declaration", "abstract_class_declaration"):
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                cls_name = _node_text(name_node, source_bytes)
                symbols.append(_sym("class", cls_name, outer))
                _emit_class_members(node, cls_name)
        elif nt in _TYPE_KINDS:
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                symbols.append(_sym(_TYPE_KINDS[nt], _node_text(name_node, source_bytes), outer))
        elif nt in ("function_declaration", "generator_function_declaration", "function_signature"):
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                symbols.append(_sym(
                    "function", _node_text(name_node, source_bytes), outer,
                    is_async=_has_async_keyword(node),
                ))
        elif nt in ("lexical_declaration", "variable_declaration"):
            for child in node.named_children:
                if child.type != "variable_declarator":
                    continue
                name_node = child.child_by_field_name("name")
                val_node = child.child_by_field_name("value")
                if name_node is None or val_node is None:
                    continue
                name = _node_text(name_node, source_bytes)
                if val_node.type == "class":
                    symbols.append(_sym("class", name, outer))
                    _emit_class_members(val_node, name)
                elif (fn_node := _unwrap_fn_expr(val_node)) is not None:
                    symbols.append(_sym("function", name, outer, is_async=_has_async_keyword(fn_node)))

    for child in root.named_children:
        _visit_stmt(child)
    return symbols


def _outline_rust_ast(root, source_bytes: bytes) -> List[Dict[str, Any]]:
    symbols: List[Dict[str, Any]] = []
    _SIMPLE = {"struct_item": "struct", "enum_item": "enum", "type_item": "type", "macro_definition": "macro"}

    def _walk(container, parent: Optional[str] = None) -> None:
        for child in container.named_children:
            nt = child.type
            if nt in _SIMPLE:
                if (n := child.child_by_field_name("name")) is not None:
                    symbols.append(_sym(_SIMPLE[nt], _node_text(n, source_bytes), child, parent=parent))
            elif nt == "trait_item":
                if (n := child.child_by_field_name("name")) is not None:
                    tname = _node_text(n, source_bytes)
                    symbols.append(_sym("trait", tname, child))
                    if (body := child.child_by_field_name("body")) is not None:
                        _walk(body, parent=tname)
            elif nt == "impl_item":
                type_node, body = child.child_by_field_name("type"), child.child_by_field_name("body")
                if type_node is not None and body is not None:
                    _walk(body, parent=_node_text(type_node, source_bytes).split("<", 1)[0].strip())
            elif nt in ("function_item", "function_signature_item"):
                if (n := child.child_by_field_name("name")) is not None:
                    symbols.append(_sym(
                        "method" if parent else "function", _node_text(n, source_bytes), child,
                        parent=parent, is_async=_has_async_keyword(child),
                    ))
            elif nt == "mod_item":
                n, body = child.child_by_field_name("name"), child.child_by_field_name("body")
                if n is not None and body is not None:
                    _walk(body, parent=_node_text(n, source_bytes))

    _walk(root)
    return symbols


def _outline_go_ast(root, source_bytes: bytes) -> List[Dict[str, Any]]:
    symbols: List[Dict[str, Any]] = []
    _GO_TYPES = {"struct_type": "struct", "interface_type": "interface"}

    def _receiver_type(method_node) -> Optional[str]:
        recv = method_node.child_by_field_name("receiver")
        if recv is None:
            return None
        for param in recv.named_children:
            if (tnode := param.child_by_field_name("type")) is not None:
                return _node_text(tnode, source_bytes).lstrip("*").split("[", 1)[0].strip()
        return None

    for child in root.named_children:
        nt = child.type
        if nt == "function_declaration":
            if (n := child.child_by_field_name("name")) is not None:
                symbols.append(_sym("function", _node_text(n, source_bytes), child))
        elif nt == "method_declaration":
            if (n := child.child_by_field_name("name")) is not None:
                symbols.append(_sym("method", _node_text(n, source_bytes), child, parent=_receiver_type(child)))
        elif nt == "type_declaration":
            for spec in child.named_children:
                if spec.type == "type_spec" and (n := spec.child_by_field_name("name")) is not None:
                    tnode = spec.child_by_field_name("type")
                    kind = _GO_TYPES.get(tnode.type, "type") if tnode is not None else "type"
                    symbols.append(_sym(kind, _node_text(n, source_bytes), spec))
    return symbols


def _outline_tree_sitter(source: str, parser_key: str) -> Optional[List[Dict[str, Any]]]:
    tree, source_bytes = _parse_with_tree_sitter(source, parser_key)
    if tree is None or source_bytes is None:
        return None
    if parser_key in ("typescript", "tsx", "javascript"):
        return _outline_ts_js_ast(tree.root_node, source_bytes)
    if parser_key == "rust":
        return _outline_rust_ast(tree.root_node, source_bytes)
    if parser_key == "go":
        return _outline_go_ast(tree.root_node, source_bytes)
    return None


# ============================================================================
# 精简 regex 兜底（其他语言，或未装 tree-sitter 的精简环境）
# ============================================================================

_FALLBACK_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("class", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:public\s+|abstract\s+)*class\s+([A-Za-z_$][\w$]*)")),
    ("interface", re.compile(r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)")),
    ("type", re.compile(r"^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]")),
    ("enum", re.compile(r"^\s*(?:export\s+)?(?:const\s+|pub\s+)?enum\s+([A-Za-z_$][\w$]*)")),
    ("struct", re.compile(r"^\s*(?:pub\s+)?struct\s+([A-Za-z_][\w]*)")),
    ("function", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)")),
    ("function", re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>")),
    ("function", re.compile(r"^\s*(?:public|private|protected|static)?\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)")),
    ("function", re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)")),
    ("function", re.compile(r"^\s*def\s+([A-Za-z_][\w]*)")),
]


def _outline_regex_fallback(source: str) -> List[Dict[str, Any]]:
    symbols: List[Dict[str, Any]] = []
    for idx, line in enumerate(source.splitlines(), start=1):
        for kind, pat in _FALLBACK_PATTERNS:
            m = pat.match(line)
            if m:
                symbols.append({"kind": kind, "name": m.group(1), "line_start": idx, "line_end": idx})
                break
    return symbols


# ============================================================================
# 公共提取 & 符号定位（供 outline_file 与 read_file(symbol=...) 共享）
# ============================================================================

def extract_symbols_from_source(
    source: str,
    path: Optional[Path] = None,
    language: Optional[str] = None,
) -> Tuple[str, List[Dict[str, Any]]]:
    raw_lang = (language or (_detect_language(path) if path else "generic")).lower()
    lang = "typescript" if raw_lang == "tsx" else raw_lang
    parser_key = _parser_key_for(path, raw_lang)

    if lang == "python":
        return lang, _outline_python(source)
    if parser_key in ("typescript", "tsx", "javascript", "rust", "go"):
        ast_symbols = _outline_tree_sitter(source, parser_key)
        if ast_symbols is not None:
            return lang, ast_symbols
        return lang, _outline_regex_fallback(source)
    return "generic", _outline_regex_fallback(source)


def _format_symbol_ref(sym: Dict[str, Any]) -> str:
    label = f"{sym['parent']}.{sym['name']}" if sym.get("parent") else sym["name"]
    return f"{label} ({sym['kind']}, L{sym['line_start']}-L{sym['line_end']})"


def find_symbol_range(path: Path, symbol: str) -> Dict[str, Any]:
    """按符号名（支持 `Foo` 或 `ClassName.method`）解析精准行段，供 read_file 直达。"""
    query = (symbol or "").strip()
    if not query:
        return {"found": False, "error": "symbol must be a non-empty string"}
    try:
        source = path.read_text(encoding="utf-8", errors="replace")
    except Exception as exc:
        return {"found": False, "error": f"read failed: {exc}"}

    line_count = source.count("\n") + 1
    if line_count > _MAX_LINES:
        return {"found": False, "error": f"file too large for symbol lookup ({line_count} lines)"}

    _, symbols = extract_symbols_from_source(source, path=path)
    symbols = [s for s in symbols if s.get("kind") != "syntax_error"]
    if not symbols:
        return {
            "found": False,
            "error": f"No symbols parsed in '{path.name}'. Use offset/limit to read directly.",
        }

    def _match(exact_case: bool) -> List[Dict[str, Any]]:
        if "." in query:
            want_parent, want_name = query.rsplit(".", 1)
            if exact_case:
                return [s for s in symbols if s.get("parent") == want_parent and s["name"] == want_name]
            wp, wn = want_parent.lower(), want_name.lower()
            return [s for s in symbols if (s.get("parent") or "").lower() == wp and s["name"].lower() == wn]
        if exact_case:
            return [s for s in symbols if s["name"] == query]
        wq = query.lower()
        return [s for s in symbols if s["name"].lower() == wq]

    matches = _match(exact_case=True) or _match(exact_case=False)
    if len(matches) == 1:
        return {"found": True, "symbol": matches[0]}
    if len(matches) > 1:
        return {
            "found": False,
            "ambiguous": True,
            "error": (
                f"Symbol '{query}' is ambiguous ({len(matches)} matches in {path.name}). "
                f"Specify a qualified name like 'Parent.name' or use offset/limit."
            ),
            "matches": [_format_symbol_ref(s) for s in matches[:20]],
        }

    # 未命中：优先按相似度排序推荐候选符号，省一次 outline_file 调用
    all_names = [f"{s['parent']}.{s['name']}" if s.get("parent") else s["name"] for s in symbols]
    close = set(difflib.get_close_matches(query, all_names, n=8, cutoff=0.45))
    prioritized = [s for s, n in zip(symbols, all_names) if n in close]
    others = [s for s, n in zip(symbols, all_names) if n not in close]
    suggestions = [_format_symbol_ref(s) for s in (prioritized + others)[:25]]
    return {
        "found": False,
        "error": f"Symbol '{query}' not found in {path.name}.",
        "available_symbols": suggestions,
    }


# ============================================================================
# 写盘后即时语法自检（<15ms，供 write_file / edit / multi_edit 复用）
# ============================================================================

def _snippet_at(lines: List[str], line_no: int) -> str:
    if 1 <= line_no <= len(lines):
        return lines[line_no - 1].strip()[:140]
    return ""


def check_syntax_errors(path: Path, content: str) -> Optional[Dict[str, Any]]:
    """对常见源码/配置文件做极速语法校验；无错或不支持的格式返回 None。"""
    try:
        if not content or len(content.encode("utf-8", errors="ignore")) > _MAX_SYNTAX_CHECK_BYTES:
            return None
        suffix = path.suffix.lower()
        lines = content.splitlines()
        errors: List[Dict[str, Any]] = []
        lang: Optional[str] = None

        if suffix in (".py", ".pyi"):
            lang = "python"
            try:
                ast.parse(content, filename=str(path))
            except SyntaxError as exc:
                lineno = exc.lineno or 1
                errors.append({
                    "line": lineno,
                    "column": exc.offset or 1,
                    "message": exc.msg or str(exc),
                    "snippet": _snippet_at(lines, lineno),
                })
        elif suffix == ".json":
            lang = "json"
            try:
                json.loads(content)
            except json.JSONDecodeError as exc:
                errors.append({
                    "line": exc.lineno,
                    "column": exc.colno,
                    "message": exc.msg,
                    "snippet": _snippet_at(lines, exc.lineno),
                })
        elif suffix == ".toml":
            lang = "toml"
            try:
                tomllib.loads(content)
            except tomllib.TOMLDecodeError as exc:
                msg = str(exc)
                m = re.search(r"at line (\d+), column (\d+)", msg)
                lineno = int(m.group(1)) if m else 1
                col = int(m.group(2)) if m else 1
                errors.append({
                    "line": lineno,
                    "column": col,
                    "message": msg,
                    "snippet": _snippet_at(lines, lineno),
                })
        else:
            detected = _detect_language(path)
            parser_key = _parser_key_for(path, detected)
            if parser_key not in ("typescript", "tsx", "javascript", "rust", "go"):
                return None
            lang = detected
            tree, source_bytes = _parse_with_tree_sitter(content, parser_key)
            if tree is None:
                return None
            # 迭代 DFS 收集最多 3 个最具体语法错误节点（不递归，无栈深隐患）
            if tree.root_node.has_error:
                stack = [tree.root_node]
                while stack and len(errors) < 3:
                    node = stack.pop()
                    if node.is_missing:
                        lineno = node.start_point.row + 1
                        errors.append({
                            "line": lineno,
                            "column": node.start_point.column + 1,
                            "message": f"Missing expected '{node.type}'",
                            "snippet": _snippet_at(lines, lineno),
                        })
                        continue
                    if node.type == "ERROR":
                        # 若子孙里有更具体的 ERROR/MISSING 则继续下探，否则在此上报
                        sub_err = [c for c in node.children if c.type == "ERROR" or c.is_missing]
                        if sub_err:
                            stack.extend(reversed(sub_err))
                        else:
                            lineno = node.start_point.row + 1
                            near = _node_text(node, source_bytes).strip().splitlines()[0][:40] if source_bytes else ""
                            msg = f"Unexpected syntax near '{near}'" if near else "Syntax error"
                            errors.append({
                                "line": lineno,
                                "column": node.start_point.column + 1,
                                "message": msg,
                                "snippet": _snippet_at(lines, lineno),
                            })
                        continue
                    if node.has_error:
                        stack.extend(reversed(node.children))
            elif suffix in (".tsx", ".jsx") and source_bytes is not None:
                # 额外检查 JSX 开闭标签名不匹配（如 <div>...</span>），tree-sitter 文法层面视为合法但编译必错
                stack = [tree.root_node]
                while stack and len(errors) < 3:
                    node = stack.pop()
                    if node.type == "jsx_element":
                        op = node.child_by_field_name("open_tag")
                        cl = node.child_by_field_name("close_tag")
                        op_n = op.child_by_field_name("name") if op is not None else None
                        cl_n = cl.child_by_field_name("name") if cl is not None else None
                        if op_n is not None and cl_n is not None:
                            open_name = _node_text(op_n, source_bytes)
                            close_name = _node_text(cl_n, source_bytes)
                            if open_name != close_name:
                                lineno = cl_n.start_point.row + 1
                                errors.append({
                                    "line": lineno,
                                    "column": cl_n.start_point.column + 1,
                                    "message": f"Mismatched JSX closing tag: expected '</{open_name}>', found '</{close_name}>'",
                                    "snippet": _snippet_at(lines, lineno),
                                })
                    stack.extend(reversed(node.named_children))

        if not errors:
            return None
        return {
            "language": lang,
            "error_count": len(errors),
            "errors": errors,
            "hint": "Syntax error(s) detected immediately after write. Fix them before proceeding.",
        }
    except Exception as exc:
        logger.debug("check_syntax_errors skipped for %s: %s", path, exc)
        return None


# ============================================================================
# 主入口
# ============================================================================

def outline_file_tool(path: str, language: Optional[str] = None) -> str:
    if not path:
        return json.dumps({"error": "path is required"})
    try:
        from .file_tools import _resolve_read_path
        p = _resolve_read_path(path)
    except Exception:
        p = Path(path)
    if not p.exists():
        return json.dumps({"error": f"file not found: {path}"})
    if not p.is_file():
        return json.dumps({"error": f"not a regular file: {path}"})

    try:
        source = p.read_text(encoding="utf-8", errors="replace")
    except Exception as exc:
        return json.dumps({"error": f"read failed: {exc}"})

    line_count = source.count("\n") + 1
    if line_count > _MAX_LINES:
        return json.dumps({
            "error": f"file too large for outline ({line_count} lines > {_MAX_LINES} limit)",
        })

    try:
        lang, symbols = extract_symbols_from_source(source, path=p, language=language)
    except Exception as exc:
        logger.exception("outline failed")
        return json.dumps({"error": f"outline failed: {exc}"})

    truncated = False
    if len(symbols) > _MAX_SYMBOLS:
        symbols = symbols[:_MAX_SYMBOLS]
        truncated = True

    return json.dumps({
        "path": str(p),
        "language": lang,
        "line_count": line_count,
        "symbols": symbols,
        "symbol_count": len(symbols),
        "truncated": truncated,
    }, ensure_ascii=False)


def _handle_outline_file(**kwargs):
    """支持 paths 数组（新规范）和 path 单值（向后兼容）。

    单文件返回 {path, language, line_count, symbols, ...}；
    多文件返回 {outlines: [<single-file result>, ...]}。
    """
    paths = kwargs.get("paths")
    language = kwargs.get("language")

    if paths is None:
        single = kwargs.get("path")
        if single:
            paths = [single]
    if isinstance(paths, str):
        paths = [paths]
    if not paths or not isinstance(paths, list):
        return json.dumps({"error": "paths is required (array of file paths)"})

    if len(paths) == 1:
        return outline_file_tool(path=paths[0], language=language)

    outlines = []
    for p in paths:
        raw = outline_file_tool(path=p, language=language)
        try:
            outlines.append(json.loads(raw))
        except Exception:
            outlines.append({"path": p, "error": "outline parse failed"})
    return json.dumps({"outlines": outlines}, ensure_ascii=False)
