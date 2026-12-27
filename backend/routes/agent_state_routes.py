"""智能体配置文件与模板同步 API。

从 main.py 拆出（路由瘦身），路径与行为保持完全一致。
依赖均可直接 import，不反向依赖 main.py：
- get_agent_manager（backend.agent_config）
- clear_agent_cache（backend.agent）

端点：
- GET /agents/{agent_id}/files/{filename} 读配置文件（实例/模板）
- PUT /agents/{agent_id}/files/{filename} 写配置文件
- GET /agents/{agent_id}/template-sync    实例↔模板版本同步检查
"""
from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException

from backend.agent import clear_agent_cache
from backend.agent_config import get_agent_manager
from backend.dev_features import is_gene_editor_enabled

router = APIRouter(tags=["agent-state"])


# ====== 智能体配置文件 API ======

@router.get("/agents/{agent_id}/files/{filename}")
async def get_agent_file(agent_id: str, filename: str):
    """获取智能体配置文件内容（支持实例和模板目录）"""
    # 允许访问的文件列表
    allowed_files = ("IDENTITY.md", "SOUL.md", "PERSONALITY.md", "MEMORY.md", "GENOME.md", "REFLECTIONS.md")
    if filename not in allowed_files:
        raise HTTPException(status_code=400, detail="不允许访问此文件")

    manager = get_agent_manager()
    config = manager.get_agent_config(agent_id)

    # 实例目录优先，回退到模板目录
    target_dir = None
    if config and config.agent_dir.exists():
        target_dir = config.agent_dir
    else:
        # 尝试从模板目录读取（工坊新建模式需要）
        tpl_path = manager.templates_dir / agent_id
        if (tpl_path / filename).exists():
            target_dir = tpl_path

    if not target_dir:
        raise HTTPException(status_code=404, detail=f"找不到 {agent_id}")

    fp = target_dir / filename
    if not fp.exists():
        raise HTTPException(status_code=404, detail=f"{filename} 不存在")
    with open(fp, 'r', encoding='utf-8-sig') as f:
        content = f.read()

    if filename == "GENOME.md":
        return {"filename": filename, "content": content, "read_only": not is_gene_editor_enabled()}
    return {"filename": filename, "content": content}


@router.put("/agents/{agent_id}/files/{filename}")
async def update_agent_file(agent_id: str, filename: str, body: dict):
    """更新智能体配置文件内容"""
    allowed_files = ("IDENTITY.md", "SOUL.md", "PERSONALITY.md", "GENOME.md", "MEMORY.md", "REFLECTIONS.md")
    if filename not in allowed_files:
        raise HTTPException(status_code=400, detail="不允许修改此文件")

    if filename == "GENOME.md" and not is_gene_editor_enabled():
        raise HTTPException(status_code=403, detail="GENOME.md 已锁定，仅研发模式解锁后可编辑")

    manager = get_agent_manager()
    config = manager.get_agent_config(agent_id)
    if not config:
        raise HTTPException(status_code=404, detail="智能体不存在")

    content = body.get("content", "")
    config.write_file(config.agent_dir / filename, content)

    # 清除缓存
    clear_agent_cache(agent_id)
    return {"status": "success"}


# ====== 境遇词条 / Lorebook API (LORE.json) ======

@router.get("/agents/{agent_id}/lore")
async def get_agent_lore(agent_id: str):
    """获取角色境遇词条列表（支持实例目录与模板目录回退）"""
    from backend.lorebook import load_lore_entries_from_dir

    manager = get_agent_manager()
    config = manager.get_agent_config(agent_id)

    target_dir = None
    if config and config.agent_dir.exists():
        target_dir = config.agent_dir
    else:
        tpl_path = manager.templates_dir / agent_id
        if tpl_path.exists():
            target_dir = tpl_path

    if not target_dir:
        raise HTTPException(status_code=404, detail=f"找不到 {agent_id}")

    entries = load_lore_entries_from_dir(target_dir)
    return {"agent_id": agent_id, "entries": entries}


@router.put("/agents/{agent_id}/lore")
async def update_agent_lore(agent_id: str, body: dict):
    """更新角色境遇词条（写盘 LORE.json）"""
    from backend.lorebook import save_lore_entries_to_dir

    manager = get_agent_manager()
    config = manager.get_agent_config(agent_id)
    if not config:
        raise HTTPException(status_code=404, detail="智能体不存在")

    raw_entries = body.get("entries", [])
    cleaned = save_lore_entries_to_dir(config.agent_dir, raw_entries)
    clear_agent_cache(agent_id)
    return {"status": "success", "agent_id": agent_id, "entries": cleaned}


# ====== 模板同步 API ======

@router.get("/agents/{agent_id}/template-sync")
async def check_template_sync(agent_id: str):
    """检查智能体实例与模板之间的版本同步状态"""
    manager = get_agent_manager()
    agent = manager.get_agent(agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="智能体不存在")

    template_name = agent.get("template", "")
    if not template_name or template_name == "default":
        return {
            "agent_id": agent_id,
            "template_name": template_name,
            "has_update": False,
            "message": "该智能体未从模板创建"
        }

    # 获取当前模板版本
    template_dir = manager.templates_dir / template_name
    tmpl_version = 1
    if template_dir.exists():
        tmpl_meta_file = template_dir / "meta.json"
        if tmpl_meta_file.exists():
            try:
                tmpl_meta = json.loads(tmpl_meta_file.read_text(encoding='utf-8-sig'))
                tmpl_version = tmpl_meta.get("meta", {}).get("version", 1)
            except Exception:
                pass

    # 获取实例记录的版本
    inst_version = agent.get("template_version", 1)
    sync_info = agent.get("template_sync", {})

    has_update = tmpl_version > inst_version

    return {
        "agent_id": agent_id,
        "template_name": template_name,
        "instance_version": inst_version,
        "template_latest_version": tmpl_version,
        "has_update": has_update,
        "sync_info": sync_info,
        "message": f"模板有新版本 ({inst_version} → {tmpl_version})" if has_update else "已是最新版本"
    }
