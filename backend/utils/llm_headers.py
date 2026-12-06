"""Compatibility re-export of liuruyan.llm.http_helpers.llm_headers.

Canonical implementation lives in backend/packages/harness/liuruyan/llm/http_helpers/llm_headers.py
so the harness package stays free of backend.* imports.
"""
from liuruyan.llm.http_helpers import llm_headers as _impl
from liuruyan.llm.http_helpers.llm_headers import *  # noqa: F401,F403

# Re-export private helpers used by existing unit tests
for _k in dir(_impl):
    if _k.startswith("_") and not _k.startswith("__"):
        globals()[_k] = getattr(_impl, _k)
