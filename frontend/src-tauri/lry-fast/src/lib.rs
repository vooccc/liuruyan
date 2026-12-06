use globset::{GlobBuilder, GlobMatcher};
use ignore::WalkBuilder;
use regex::{bytes::RegexBuilder as BytesRegexBuilder, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Mutex,
};
use std::time::UNIX_EPOCH;

/// 通用噪声目录底线排除集（与 backend/tools/builtin/file_tools.py 对齐）。
const DEFAULT_EXCLUDE_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    "dist",
    "build",
    "out",
    "target",
    ".next",
    ".turbo",
    ".cache",
    ".parcel-cache",
    "coverage",
    ".nyc_output",
];

const TREE_EXTRA_SKIP_DIRS: &[&str] = &[".idea", ".vscode", "_backups", "backups", "vendor"];

const MAX_GREP_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 500;

fn is_default_excluded_dir(name: &str) -> bool {
    DEFAULT_EXCLUDE_DIRS.contains(&name)
}

fn normalize_rel(path: &Path, root: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.to_string_lossy().replace('\\', "/")
}

fn mtime_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn compile_glob(pattern: &str, case_insensitive: bool) -> Option<GlobMatcher> {
    let norm = pattern.replace('\\', "/");
    GlobBuilder::new(&norm)
        .case_insensitive(case_insensitive)
        .literal_separator(false)
        .build()
        .ok()
        .map(|g| g.compile_matcher())
}

fn build_pattern_matchers(pattern: &str) -> Vec<GlobMatcher> {
    let norm = pattern.replace('\\', "/");
    let mut variants = vec![norm.clone()];
    // 兼容 Python glob 习惯：`**/foo.py` 同时匹配根目录 `foo.py`
    if let Some(stripped) = norm.strip_prefix("**/") {
        variants.push(stripped.to_string());
    }
    let replaced = norm.replace("**/", "*/").replace("/**", "/*");
    if replaced != norm {
        variants.push(replaced);
    }
    variants
        .into_iter()
        .filter_map(|v| compile_glob(&v, false))
        .collect()
}

fn matches_any_glob(matchers: &[GlobMatcher], target: &str) -> bool {
    matchers.iter().any(|m| m.is_match(target))
}

struct IncludeFilter {
    positives: Vec<Vec<GlobMatcher>>,
    negatives: Vec<Vec<GlobMatcher>>,
}

impl IncludeFilter {
    fn from_list(includes: &[String]) -> Self {
        let mut positives = Vec::new();
        let mut negatives = Vec::new();
        for raw in includes {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(neg) = trimmed.strip_prefix('!') {
                if !neg.is_empty() {
                    negatives.push(build_pattern_matchers(neg));
                }
            } else {
                positives.push(build_pattern_matchers(trimmed));
            }
        }
        Self {
            positives,
            negatives,
        }
    }

    fn passes(&self, rel_norm: &str, basename: &str) -> bool {
        if !self.positives.is_empty() {
            let hit = self
                .positives
                .iter()
                .any(|ms| matches_any_glob(ms, basename) || matches_any_glob(ms, rel_norm));
            if !hit {
                return false;
            }
        }
        if self
            .negatives
            .iter()
            .any(|ms| matches_any_glob(ms, basename) || matches_any_glob(ms, rel_norm))
        {
            return false;
        }
        true
    }
}

fn worker_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim_end_matches(&['\r', '\n'][..]);
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    collected
}

// ============================================================================
// 1. glob_search
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct GlobRequest {
    pub root: String,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default = "default_true")]
    pub recursive: bool,
    #[serde(default = "default_glob_max")]
    pub max_results: usize,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default = "default_file_type")]
    pub file_type: String,
    #[serde(default)]
    pub full_path: bool,
}

fn default_true() -> bool {
    true
}
fn default_glob_max() -> usize {
    1000
}
fn default_file_type() -> String {
    "file".to_string()
}

#[derive(Debug, Serialize)]
pub struct GlobResult {
    pub matches: Vec<String>,
    pub count: usize,
    pub truncated: bool,
    pub engine: &'static str,
}

pub fn glob_search(req: GlobRequest) -> Result<GlobResult, String> {
    let root = PathBuf::from(&req.root);
    if !root.exists() {
        return Err(format!("Search path not found: {}", req.root));
    }

    let ft = req.file_type.to_lowercase();
    let want_files = ft == "file" || ft == "any";
    let want_dirs = ft == "directory" || ft == "any";

    let ext_set: HashSet<String> = req
        .extensions
        .iter()
        .filter_map(|e| {
            let t = e.trim().to_ascii_lowercase();
            if t.is_empty() {
                None
            } else if t.starts_with('.') {
                Some(t)
            } else {
                Some(format!(".{}", t))
            }
        })
        .collect();

    let pat_raw = req.pattern.as_deref().unwrap_or("").trim().to_string();
    let match_full = req.full_path || pat_raw.contains('/') || pat_raw.contains('\\');
    let pat_matchers = if pat_raw.is_empty() || pat_raw == "*" || pat_raw == "**/*" {
        Vec::new()
    } else {
        build_pattern_matchers(&pat_raw)
    };

    let exclude_matchers: Vec<Vec<GlobMatcher>> = req
        .excludes
        .iter()
        .filter(|e| !e.trim().is_empty())
        .map(|e| build_pattern_matchers(e))
        .collect();

    let max_results = req.max_results.max(1);
    glob_search_parallel(
        &root,
        want_files,
        want_dirs,
        req.recursive,
        req.max_depth,
        max_results,
        &ext_set,
        &pat_matchers,
        match_full,
        &exclude_matchers,
    )
}

struct FlushVec<'a, T> {
    local: Vec<T>,
    shared: &'a Mutex<Vec<T>>,
}

impl<'a, T> Drop for FlushVec<'a, T> {
    fn drop(&mut self) {
        if !self.local.is_empty() {
            if let Ok(mut guard) = self.shared.lock() {
                guard.append(&mut self.local);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn glob_search_parallel(
    root: &Path,
    want_files: bool,
    want_dirs: bool,
    recursive: bool,
    max_depth: Option<usize>,
    max_results: usize,
    ext_set: &HashSet<String>,
    pat_matchers: &[GlobMatcher],
    match_full: bool,
    exclude_matchers: &[Vec<GlobMatcher>],
) -> Result<GlobResult, String> {
    let mut builder = WalkBuilder::new(root);
    builder
        .standard_filters(true)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .threads(worker_threads());

    if !recursive {
        builder.max_depth(Some(1));
    } else if let Some(d) = max_depth {
        builder.max_depth(Some(d.saturating_add(1)));
    }

    builder.filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            if let Some(name) = entry.file_name().to_str() {
                if is_default_excluded_dir(name) {
                    return false;
                }
            }
        }
        true
    });

    let collect_cap = (max_results.saturating_mul(20)).max(25_000);
    let collected: Mutex<Vec<(u128, String)>> = Mutex::new(Vec::with_capacity(max_results.min(2048)));
    let total_seen = AtomicUsize::new(0);
    let hit_cap = AtomicBool::new(false);

    builder.build_parallel().run(|| {
        let mut flush = FlushVec {
            local: Vec::with_capacity(256),
            shared: &collected,
        };
        let seen_ref = &total_seen;
        let cap_ref = &hit_cap;

        Box::new(move |entry_res| {
            if cap_ref.load(Ordering::Relaxed) {
                return ignore::WalkState::Quit;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => return ignore::WalkState::Continue,
            };
            if entry.depth() == 0 {
                return ignore::WalkState::Continue;
            }
            let ft_meta = match entry.file_type() {
                Some(t) => t,
                None => return ignore::WalkState::Continue,
            };
            let is_dir = ft_meta.is_dir();
            if is_dir && !want_dirs {
                return ignore::WalkState::Continue;
            }
            if !is_dir && !want_files {
                return ignore::WalkState::Continue;
            }

            let rel = normalize_rel(entry.path(), root);
            if rel.is_empty() {
                return ignore::WalkState::Continue;
            }

            if !is_dir && !ext_set.is_empty() {
                let ext_ok = entry
                    .path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| ext_set.contains(&format!(".{}", s.to_ascii_lowercase())))
                    .unwrap_or(false);
                if !ext_ok {
                    return ignore::WalkState::Continue;
                }
            }

            if !exclude_matchers.is_empty()
                && exclude_matchers.iter().any(|ms| matches_any_glob(ms, &rel))
            {
                return ignore::WalkState::Continue;
            }

            if !pat_matchers.is_empty() {
                let target = if match_full {
                    rel.as_str()
                } else {
                    entry.file_name().to_str().unwrap_or(rel.as_str())
                };
                if !matches_any_glob(pat_matchers, target) {
                    return ignore::WalkState::Continue;
                }
            }

            let mt = entry.metadata().map(|m| mtime_nanos(&m)).unwrap_or(0);
            flush.local.push((mt, rel));

            if flush.local.len() >= 256 {
                let prev = seen_ref.fetch_add(flush.local.len(), Ordering::Relaxed);
                if let Ok(mut guard) = flush.shared.lock() {
                    guard.append(&mut flush.local);
                }
                if prev + 256 >= collect_cap {
                    cap_ref.store(true, Ordering::Relaxed);
                    return ignore::WalkState::Quit;
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut items = collected.into_inner().unwrap_or_default();
    let truncated = items.len() >= max_results || hit_cap.load(Ordering::Relaxed);
    items.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    items.truncate(max_results);
    let matches: Vec<String> = items.into_iter().map(|(_, p)| p).collect();
    let count = matches.len();
    Ok(GlobResult {
        matches,
        count,
        truncated,
        engine: "rust",
    })
}

// ============================================================================
// 2. grep_search (content | filename, modes: content | files | count)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct GrepRequest {
    pub root: String,
    pub pattern: String,
    #[serde(default = "default_target")]
    pub target: String,
    #[serde(default)]
    pub includes: Vec<String>,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub fixed_strings: bool,
    #[serde(default = "default_output_mode")]
    pub output_mode: String,
    #[serde(default)]
    pub context_lines: usize,
    #[serde(default)]
    pub search_ignored: bool,
    #[serde(default = "default_grep_cap")]
    pub max_results: usize,
}

fn default_target() -> String {
    "content".to_string()
}
fn default_output_mode() -> String {
    "content".to_string()
}
fn default_grep_cap() -> usize {
    20_000
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum GrepItem {
    Content {
        path: String,
        line: usize,
        content: String,
        kind: &'static str,
    },
    File {
        path: String,
        #[serde(rename = "type")]
        item_type: &'static str,
    },
    Count {
        path: String,
        count: usize,
    },
}

#[derive(Debug, Serialize)]
pub struct GrepResult {
    pub results: Vec<GrepItem>,
    pub capped: bool,
    pub engine: &'static str,
}

fn read_bytes_if_safe(path: &Path, known_len: Option<u64>) -> Option<Vec<u8>> {
    let len = match known_len {
        Some(l) => l,
        None => {
            let meta = fs::metadata(path).ok()?;
            if !meta.is_file() {
                return None;
            }
            meta.len()
        }
    };
    if len == 0 || len > MAX_GREP_FILE_BYTES {
        return None;
    }
    let mut f = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(len.min(65536) as usize);
    f.read_to_end(&mut buf).ok()?;
    let probe_len = buf.len().min(2048);
    if buf[..probe_len].contains(&0) {
        return None;
    }
    Some(buf)
}

fn search_single_file(
    path: &Path,
    known_len: Option<u64>,
    re: &regex::Regex,
    re_bytes: &regex::bytes::Regex,
    mode: &str,
    ctx: usize,
) -> Vec<(String, usize, GrepItem)> {
    let buf = match read_bytes_if_safe(path, known_len) {
        Some(b) => b,
        None => return Vec::new(),
    };
    // SIMD 全文件极速初筛：绝大多数不命中文件直接跳过 UTF-8 解码与按行切分
    if !re_bytes.is_match(&buf) {
        return Vec::new();
    }
    let path_str = path.to_string_lossy().into_owned();

    if mode == "files" {
        return vec![(
            path_str.clone(),
            0,
            GrepItem::File {
                path: path_str,
                item_type: "file",
            },
        )];
    }

    let text = String::from_utf8_lossy(&buf);

    if mode == "count" {
        let c = text.lines().filter(|l| re.is_match(l)).count();
        if c > 0 {
            return vec![(
                path_str.clone(),
                0,
                GrepItem::Count {
                    path: path_str,
                    count: c,
                },
            )];
        }
        return Vec::new();
    }

    // content mode
    let mut out = Vec::new();
    if ctx == 0 {
        for (idx, line) in text.lines().enumerate() {
            if re.is_match(line) {
                let ln = idx + 1;
                out.push((
                    path_str.clone(),
                    ln,
                    GrepItem::Content {
                        path: path_str.clone(),
                        line: ln,
                        content: truncate_chars(line, MAX_LINE_CHARS),
                        kind: "match",
                    },
                ));
            }
        }
    } else {
        let lines: Vec<&str> = text.lines().collect();
        let hit_set: HashSet<usize> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| if re.is_match(l) { Some(i) } else { None })
            .collect();
        if hit_set.is_empty() {
            return out;
        }
        let mut emitted: HashSet<usize> = HashSet::new();
        let mut sorted_hits: Vec<usize> = hit_set.iter().copied().collect();
        sorted_hits.sort_unstable();
        for hit in sorted_hits {
            let lo = hit.saturating_sub(ctx);
            let hi = (hit + ctx + 1).min(lines.len());
            for j in lo..hi {
                if emitted.insert(j) {
                    let ln = j + 1;
                    out.push((
                        path_str.clone(),
                        ln,
                        GrepItem::Content {
                            path: path_str.clone(),
                            line: ln,
                            content: truncate_chars(lines[j], MAX_LINE_CHARS),
                            kind: if hit_set.contains(&j) {
                                "match"
                            } else {
                                "context"
                            },
                        },
                    ));
                }
            }
        }
    }
    out
}

pub fn grep_search(req: GrepRequest) -> Result<GrepResult, String> {
    let root = PathBuf::from(&req.root);
    if !root.exists() {
        return Err(format!("Path not found: {}", req.root));
    }
    let include_filter = IncludeFilter::from_list(&req.includes);
    let max_results = req.max_results.max(1);

    if req.target == "filename" {
        let walk_root = if root.is_dir() {
            root.clone()
        } else {
            root.parent().unwrap_or(&root).to_path_buf()
        };
        let pat_cmp = if req.case_sensitive {
            req.pattern.clone()
        } else {
            req.pattern.to_lowercase()
        };

        let mut builder = WalkBuilder::new(&walk_root);
        builder
            .standard_filters(false)
            .hidden(true)
            .threads(worker_threads());
        builder.filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                if let Some(name) = entry.file_name().to_str() {
                    if is_default_excluded_dir(name) || name.starts_with('.') {
                        return false;
                    }
                }
            }
            true
        });

        let collected: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let seen = AtomicUsize::new(0);
        let capped = AtomicBool::new(false);

        builder.build_parallel().run(|| {
            let mut flush = FlushVec {
                local: Vec::with_capacity(64),
                shared: &collected,
            };
            let walk_ref = &walk_root;
            let inc_ref = &include_filter;
            let pat_ref = &pat_cmp;
            let case_sensitive = req.case_sensitive;
            let seen_ref = &seen;
            let cap_ref = &capped;

            Box::new(move |entry_res| {
                if cap_ref.load(Ordering::Relaxed) {
                    return ignore::WalkState::Quit;
                }
                let entry = match entry_res {
                    Ok(e) => e,
                    Err(_) => return ignore::WalkState::Continue,
                };
                if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                    return ignore::WalkState::Continue;
                }
                let fname = match entry.file_name().to_str() {
                    Some(s) => s,
                    None => return ignore::WalkState::Continue,
                };
                let rel = normalize_rel(entry.path(), walk_ref);
                if !inc_ref.passes(&rel, fname) {
                    return ignore::WalkState::Continue;
                }
                let matched = if case_sensitive {
                    fname.contains(pat_ref.as_str())
                } else {
                    fname.to_lowercase().contains(pat_ref.as_str())
                };
                if matched {
                    flush.local.push(entry.path().to_string_lossy().into_owned());
                    let prev = seen_ref.fetch_add(1, Ordering::Relaxed);
                    if prev + 1 >= max_results {
                        cap_ref.store(true, Ordering::Relaxed);
                        return ignore::WalkState::Quit;
                    }
                }
                ignore::WalkState::Continue
            })
        });

        let mut paths = collected.into_inner().unwrap_or_default();
        paths.sort_unstable();
        let was_capped = capped.load(Ordering::Relaxed) || paths.len() > max_results;
        paths.truncate(max_results);
        let results = paths
            .into_iter()
            .map(|p| GrepItem::File {
                path: p,
                item_type: "file",
            })
            .collect();
        return Ok(GrepResult {
            results,
            capped: was_capped,
            engine: "rust",
        });
    }

    // content target
    let pat_src = if req.fixed_strings {
        regex::escape(&req.pattern)
    } else {
        req.pattern.clone()
    };
    let re = RegexBuilder::new(&pat_src)
        .case_insensitive(!req.case_sensitive)
        .build()
        .map_err(|e| format!("Invalid regex: {}", e))?;
    let re_bytes = BytesRegexBuilder::new(&pat_src)
        .case_insensitive(!req.case_sensitive)
        .multi_line(true)
        .build()
        .map_err(|e| format!("Invalid regex: {}", e))?;

    let mode = match req.output_mode.to_lowercase().as_str() {
        "files" | "files_only" | "files_with_matches" | "filenames" => "files",
        "count" => "count",
        _ => "content",
    };

    if root.is_file() {
        let mut items = search_single_file(&root, None, &re, &re_bytes, mode, req.context_lines);
        items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let was_capped = items.len() > max_results;
        items.truncate(max_results);
        return Ok(GrepResult {
            results: items.into_iter().map(|(_, _, item)| item).collect(),
            capped: was_capped,
            engine: "rust",
        });
    }

    let mut builder = WalkBuilder::new(&root);
    builder
        .standard_filters(!req.search_ignored)
        .hidden(!req.search_ignored)
        .git_ignore(!req.search_ignored)
        .git_global(!req.search_ignored)
        .git_exclude(!req.search_ignored)
        .threads(worker_threads());

    builder.filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            if let Some(name) = entry.file_name().to_str() {
                if is_default_excluded_dir(name) {
                    return false;
                }
            }
        }
        true
    });

    let collected: Mutex<Vec<(String, usize, GrepItem)>> = Mutex::new(Vec::new());
    let seen = AtomicUsize::new(0);
    let capped = AtomicBool::new(false);

    builder.build_parallel().run(|| {
        let mut flush = FlushVec {
            local: Vec::with_capacity(64),
            shared: &collected,
        };
        let root_ref = &root;
        let inc_ref = &include_filter;
        let re_ref = &re;
        let re_bytes_ref = &re_bytes;
        let seen_ref = &seen;
        let cap_ref = &capped;
        let ctx = req.context_lines;

        Box::new(move |entry_res| {
            if cap_ref.load(Ordering::Relaxed) {
                return ignore::WalkState::Quit;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => return ignore::WalkState::Continue,
            };
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                return ignore::WalkState::Continue;
            }
            let fname = entry.file_name().to_str().unwrap_or("");
            let rel = normalize_rel(entry.path(), root_ref);
            if !inc_ref.passes(&rel, fname) {
                return ignore::WalkState::Continue;
            }

            let known_len = entry.metadata().ok().map(|m| m.len());
            let mut hits = search_single_file(entry.path(), known_len, re_ref, re_bytes_ref, mode, ctx);
            if !hits.is_empty() {
                let n = hits.len();
                flush.local.append(&mut hits);
                let prev = seen_ref.fetch_add(n, Ordering::Relaxed);
                if prev + n >= max_results {
                    cap_ref.store(true, Ordering::Relaxed);
                    return ignore::WalkState::Quit;
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut items = collected.into_inner().unwrap_or_default();
    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let was_capped = capped.load(Ordering::Relaxed) || items.len() > max_results;
    items.truncate(max_results);
    Ok(GrepResult {
        results: items.into_iter().map(|(_, _, item)| item).collect(),
        capped: was_capped,
        engine: "rust",
    })
}

// ============================================================================
// 3. compact_tree (fast_context_tool::_build_compact_tree 加速)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct TreeRequest {
    pub root: String,
    #[serde(default = "default_tree_depth")]
    pub target_depth: usize,
    #[serde(default = "default_tree_bytes")]
    pub max_bytes: usize,
    #[serde(default)]
    pub excludes: Vec<String>,
}

fn default_tree_depth() -> usize {
    3
}
fn default_tree_bytes() -> usize {
    50 * 1024
}

#[derive(Debug, Serialize)]
pub struct TreeResult {
    pub tree: String,
    pub engine: &'static str,
}

fn build_tree_at_depth(
    root: &Path,
    max_depth: usize,
    max_bytes: usize,
    skip_set: &HashSet<String>,
) -> Option<String> {
    let mut dirs_map: BTreeMap<PathBuf, (Vec<String>, Vec<String>)> = BTreeMap::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((cur, depth)) = stack.pop() {
        if depth >= max_depth {
            continue;
        }
        let entries = match fs::read_dir(&cur) {
            Ok(rd) => rd,
            Err(_) => continue,
        };
        let mut sub_dirs: Vec<String> = Vec::new();
        let mut files: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let name = match entry.file_name().into_string() {
                Ok(n) => n,
                Err(_) => continue,
            };
            if name.starts_with('.') || skip_set.contains(&name) {
                continue;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                sub_dirs.push(name);
            } else {
                files.push(name);
            }
        }
        sub_dirs.sort_unstable();
        files.sort_unstable();
        for d in sub_dirs.iter().rev() {
            if depth + 1 < max_depth {
                stack.push((cur.join(d), depth + 1));
            }
        }
        dirs_map.insert(cur, (sub_dirs, files));
    }

    let mut out = String::from("/codebase");
    let mut render_stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((cur, depth)) = render_stack.pop() {
        if let Some((sub_dirs, files)) = dirs_map.get(&cur) {
            let indent = "  ".repeat(depth + 1);
            for d in sub_dirs {
                out.push('\n');
                out.push_str(&indent);
                out.push_str("📁 ");
                out.push_str(d);
                out.push('/');
                if out.len() > max_bytes {
                    return None;
                }
            }
            for f in files {
                out.push('\n');
                out.push_str(&indent);
                out.push_str("📄 ");
                out.push_str(f);
                if out.len() > max_bytes {
                    return None;
                }
            }
            // 按字典序深度优先（对齐 os.walk 顺序）
            for d in sub_dirs.iter().rev() {
                if depth + 1 < max_depth {
                    render_stack.push((cur.join(d), depth + 1));
                }
            }
        }
    }
    if out.len() <= max_bytes {
        Some(out)
    } else {
        None
    }
}

pub fn compact_tree(req: TreeRequest) -> Result<TreeResult, String> {
    let root = PathBuf::from(&req.root);
    if !root.exists() {
        return Err(format!("Path not found: {}", req.root));
    }
    let mut skip_set: HashSet<String> = DEFAULT_EXCLUDE_DIRS
        .iter()
        .chain(TREE_EXTRA_SKIP_DIRS.iter())
        .map(|s| s.to_string())
        .collect();
    for ex in &req.excludes {
        skip_set.insert(ex.clone());
    }

    for depth in (1..=req.target_depth.max(1)).rev() {
        if let Some(tree) = build_tree_at_depth(&root, depth, req.max_bytes, &skip_set) {
            return Ok(TreeResult {
                tree,
                engine: "rust",
            });
        }
    }

    // 兜底：顶层条目
    let mut lines = vec!["/codebase".to_string()];
    if let Ok(rd) = fs::read_dir(&root) {
        let mut entries: Vec<(String, bool)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                if name.starts_with('.') || skip_set.contains(&name) {
                    return None;
                }
                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                Some((name, is_dir))
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, is_dir) in entries {
            if is_dir {
                lines.push(format!("  📁 {}/", name));
            } else {
                lines.push(format!("  📄 {}", name));
            }
        }
    }
    Ok(TreeResult {
        tree: lines.join("\n"),
        engine: "rust",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lry_fast_test_{}_{}", tag, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_glob_files_and_dirs() {
        let dir = make_temp_dir("glob");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::write(dir.join("src/a.tsx"), "export const A = 1;").unwrap();
        fs::write(dir.join("src/b.py"), "x = 1").unwrap();
        fs::write(dir.join("node_modules/pkg/c.tsx"), "ignored").unwrap();

        let res = glob_search(GlobRequest {
            root: dir.to_string_lossy().into_owned(),
            pattern: Some("**/*.tsx".into()),
            recursive: true,
            max_results: 100,
            excludes: vec![],
            extensions: vec![],
            max_depth: None,
            file_type: "file".into(),
            full_path: false,
        })
        .unwrap();
        assert_eq!(res.matches, vec!["src/a.tsx"]);

        let dirs = glob_search(GlobRequest {
            root: dir.to_string_lossy().into_owned(),
            pattern: Some("*".into()),
            recursive: true,
            max_results: 100,
            excludes: vec![],
            extensions: vec![],
            max_depth: None,
            file_type: "directory".into(),
            full_path: false,
        })
        .unwrap();
        assert_eq!(dirs.matches, vec!["src"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_grep_content_and_context() {
        let dir = make_temp_dir("grep");
        fs::write(dir.join("demo.py"), "line1\nhello world\nline3\n").unwrap();
        let res = grep_search(GrepRequest {
            root: dir.to_string_lossy().into_owned(),
            pattern: "hello".into(),
            target: "content".into(),
            includes: vec!["*.py".into()],
            case_sensitive: false,
            fixed_strings: true,
            output_mode: "content".into(),
            context_lines: 1,
            search_ignored: false,
            max_results: 100,
        })
        .unwrap();
        assert_eq!(res.results.len(), 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_compact_tree_skips_noise() {
        let dir = make_temp_dir("tree");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("target")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(dir.join("target/junk"), "x").unwrap();

        let res = compact_tree(TreeRequest {
            root: dir.to_string_lossy().into_owned(),
            target_depth: 3,
            max_bytes: 50_000,
            excludes: vec![],
        })
        .unwrap();
        assert!(res.tree.contains("main.rs"));
        assert!(!res.tree.contains("target"));
        let _ = fs::remove_dir_all(&dir);
    }
}
