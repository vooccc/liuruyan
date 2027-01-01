# -*- mode: python ; coding: utf-8 -*-
import os
import platform as _platform
import sys as _sys
from PyInstaller.utils.hooks import collect_data_files
from PyInstaller.utils.hooks import collect_submodules
from PyInstaller.utils.hooks import collect_dynamic_libs

_spec_dir = os.path.dirname(os.path.abspath(SPEC)) if 'SPEC' in dir() else os.path.dirname(os.path.abspath(__file__)) if '__file__' in dir() else os.path.abspath('.')
_project_root = os.path.abspath(os.path.join(_spec_dir, '..'))
_harness_path = os.path.abspath(os.path.join(_spec_dir, 'packages', 'harness'))
for p in (_project_root, _harness_path):
    if os.path.isdir(p) and p not in _sys.path:
        _sys.path.insert(0, p)

# ★ 关键：必须把 _spec_dir (backend/) 以及当前工作目录从 _sys.path 彻底剔除！
# 在 backend/ 目录下执行打包时，Python 会把 cwd 默认放入 sys.path，导致：
# 1) collect_submodules('acp') 会误把 backend/acp 识别为顶层 acp 包，彻底屏蔽三方 SDK agent-client-protocol；
# 2) 打包出的可执行文件在运行时 import acp 会直接拿到残缺的 backend/acp，缺少 schema/exceptions 等模块导致 500。
_sys.path[:] = [
    p for p in _sys.path
    if p != '' and os.path.abspath(p) != _spec_dir and os.path.abspath(p) != os.path.abspath('.')
]

_entry = '_entry.py'
_pathex = [_project_root, _harness_path]

datas = []
hiddenimports = []
datas += collect_data_files('jedi')
datas += collect_data_files('parso')
# 首次启动时 seed 用的模板（paths.seed_models_json_if_missing 读取）
datas += [('../models.json.example', '.')]
# 打包 agents/templates 目录，供 seed_templates_if_missing 首次启动拷贝。
# 严格过滤备选/历史立绘图片（只保留生效的 avatar.png 及配置文件），避免几十 MB 垃圾图片塞爆 exe。
_template_root = os.path.join('..', 'agents', 'templates')
for _root, _dirs, _files in os.walk(_template_root):
    for _f in _files:
        _lower = _f.lower()
        if _lower.endswith(('.png', '.jpg', '.jpeg', '.webp')) and not _lower.startswith('avatar.'):
            continue
        _src = os.path.join(_root, _f)
        _dst = os.path.relpath(_root, '..')
        datas += [(_src, _dst)]
# 打包 skills/ 目录，供 seed_skills_if_missing 首次启动拷贝。
# 排除 skill 本地开发产物（.venv / node_modules / __pycache__ / .git），
# 否则 jshook-reverse 的 node_modules (119MB) + webnovel-writer 的 .venv (62MB)
# 全打进 exe，sidecar 从 ~7MB 膨胀到 187MB。
# 不用 Tree() 因为它返回 3-tuple，Analysis(datas=) 只接受 2-tuple。
_skill_excludes = {'.venv', 'node_modules', '__pycache__', '.git'}
for _root, _dirs, _files in os.walk(os.path.join('..', 'skills')):
    _dirs[:] = [d for d in _dirs if d not in _skill_excludes]
    for _f in _files:
        if _f.endswith('.pyc'):
            continue
        _src = os.path.join(_root, _f)
        _dst = os.path.relpath(_root, '..')
        datas += [(_src, _dst)]

# 把当前架构的 ripgrep 二进制塞进 sidecar exe。
# 必须与 backend.tools.builtin.file_tools._find_rg() 的 _MEIPASS 查找路径对齐。
# 不打全架构是因为 sidecar 一次只跑一种 OS/arch，多打 = 浪费 25MB。
_machine = _platform.machine().lower()
if _machine in ('amd64', 'x86_64', 'x64'):
    _arch = 'x64'
elif _machine in ('arm64', 'aarch64'):
    _arch = 'arm64'
elif _machine in ('i386', 'i686', 'x86'):
    _arch = 'ia32'
else:
    _arch = _machine
if _sys.platform == 'win32':
    _plat = 'win32'
elif _sys.platform == 'darwin':
    _plat = 'darwin'
else:
    _plat = 'linux'
_rg_arch_tag = f'{_arch}-{_plat}'
_rg_src_dir = os.path.join('..', 'vendor', 'ripgrep', _rg_arch_tag)
if os.path.isdir(_rg_src_dir):
    datas += [(_rg_src_dir, f'vendor/ripgrep/{_rg_arch_tag}')]
else:
    print(f"[spec] WARN: ripgrep not found at {_rg_src_dir} — backend will fall back to Python search. "
          f"Run `python scripts/bootstrap_ripgrep.py` first to bundle rg.")

_lry_fast_src_dir = os.path.join('..', 'vendor', 'lry-fast', _rg_arch_tag)
if os.path.isdir(_lry_fast_src_dir):
    datas += [(_lry_fast_src_dir, f'vendor/lry-fast/{_rg_arch_tag}')]
hiddenimports += collect_submodules(
    'backend',
    filter=lambda name: not any(
        seg in ('venv', 'build', 'dist', 'dist_nuitka', 'tests_core', '__pycache__', 'WindsurfAPI')
        or seg.startswith('test_')
        for seg in name.split('.')
    )
)
# ddgs 是 web_search 的免费兜底；web_tools.py 里 try/except import，静态分析抓不到
hiddenimports += collect_submodules('ddgs')
# trafilatura + lxml_html_clean 是 web_extract 的通用网页正文提纯器（web_extractor.py 里函数体内 lazy import）
for _web_pkg in ('trafilatura', 'lxml_html_clean'):
    try:
        hiddenimports += collect_submodules(_web_pkg)
        datas += collect_data_files(_web_pkg)
    except Exception:
        pass
try:
    hiddenimports += collect_submodules('zstandard')
    binaries += collect_dynamic_libs('zstandard')
except Exception:
    pass
# read_file 文档支持库 — file_tools.py 里都是函数体内 lazy import，PyInstaller
# 静态分析抓得到顶层模块但子模块/数据文件可能漏。打包后跑 PDF/docx/pptx/xlsx/ipynb
# 任意一个 ImportError 都会让 read_file 失能，所以兜底全收。
hiddenimports += collect_submodules('pypdf')
hiddenimports += collect_submodules('pdfplumber')
hiddenimports += collect_submodules('docx')      # python-docx 模块名是 docx
hiddenimports += collect_submodules('pptx')      # python-pptx 模块名是 pptx
hiddenimports += collect_submodules('openpyxl')
hiddenimports += collect_submodules('nbformat')  # .ipynb 支持
# v2 harness 核心包（98 个子模块，包括 buses, channels, guards, llm 等）
hiddenimports += collect_submodules('liuruyan')
# ACP 外部智能体协议 SDK（三方库 agent-client-protocol）及后端实现
hiddenimports += collect_submodules('acp')
hiddenimports += collect_submodules('backend.acp')

# 流式语音本地引擎（backend/voice_stream/providers/local.py）相关依赖兜底：
# - numpy 被 local.py 顶层 import 收进包，但实测 numpy 2.x 有子模块漏收
#   （运行时缺 numpy._core._exceptions 直接崩，见 ~/.liuruyan/backend_crash.log），
#   全量收子模块杜绝残缺包；
# - sherpa_onnx 全是函数体内 lazy import，PyInstaller 静态分析抓不到，
#   必须显式收集子模块 + 二进制扩展（_sherpa_onnx.pyd 及其依赖 dll）。
hiddenimports += collect_submodules('numpy')
hiddenimports += collect_submodules('sherpa_onnx')
hiddenimports += ['sherpa_onnx._sherpa_onnx']
binaries = []
binaries += collect_dynamic_libs('sherpa_onnx')
# tree-sitter 轻量 C 语法解析器（outline_file / read_file(symbol) / 写盘后即时语法自检；总计 ~650KB）
for _ts_pkg in ('tree_sitter', 'tree_sitter_typescript', 'tree_sitter_javascript', 'tree_sitter_rust', 'tree_sitter_go'):
    try:
        hiddenimports += collect_submodules(_ts_pkg)
        binaries += collect_dynamic_libs(_ts_pkg)
    except Exception:
        pass

# 将 packages/harness 完整目录打入 backend/packages/harness，保障资源与动态加载
if os.path.isdir(_harness_path):
    datas += [(_harness_path, 'backend/packages/harness')]


a = Analysis(
    [_entry],
    pathex=_pathex,
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        # dev-only 包与无用 GUI/测试模块，不该进 production exe
        'uv', 'pip', 'setuptools', 'pyinstaller', 'pytest', '_pytest',
        'backend.venv',
        'tkinter', '_tkinter', 'turtle', 'doctest',
    ],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='liuruyan-backend',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='liuruyan-backend',
)
