"""Compatibility re-export of liuruyan.llm.http_helpers.anthropic_beta.

Canonical implementation lives in backend/packages/harness/liuruyan/llm/http_helpers/anthropic_beta.py
so the harness package stays free of backend.* imports.
"""
from liuruyan.llm.http_helpers import anthropic_beta as _impl
from liuruyan.llm.http_helpers.anthropic_beta import *  # noqa: F401,F403

# Re-export private helpers used by existing unit tests
for _k in dir(_impl):
    if _k.startswith("_") and not _k.startswith("__"):
        globals()[_k] = getattr(_impl, _k)
