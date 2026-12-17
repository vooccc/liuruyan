/**
 * MCP 服务图标统一渲染器。
 *
 * 规则：
 * 1. 有远程官方图标 URL（来自内置目录或已订阅 Marketplace）时优先显示真实品牌图，
 *    并在固定尺寸容器内按 object-fit: contain 渲染；图片 404/离线时通过 onError 平滑降级。
 * 2. 已安装自定义服务未收录在目录中时，按词边界安全的语义规则匹配 Lucide 图标
 *    （优先看 serverId，再看 description / transport，避免子串误伤如 fast 命中 ast）。
 */

import { useEffect, useState } from 'react'
import {
  Binary,
  Database,
  FolderOpen,
  GitBranch,
  Globe,
  Network,
  Plug,
  Sparkles,
  Terminal,
} from 'lucide-react'
import type { MCPCatalogEntry, MCPServerConfig } from '../../../api/mcp'

export type FallbackIconKind =
  | 'browser'
  | 'graph'
  | 'binary'
  | 'semantic'
  | 'git'
  | 'database'
  | 'files'
  | 'terminal'
  | 'default'

/** 构建目录图标索引：支持按 catalog.name 与 catalog.title（忽略大小写）查找。 */
export function buildCatalogIconMap(catalog: MCPCatalogEntry[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const entry of catalog) {
    if (!entry.icon) continue
    map.set(entry.name.trim().toLowerCase(), entry.icon)
    const titleKey = entry.title.trim().toLowerCase()
    if (titleKey && !map.has(titleKey)) {
      map.set(titleKey, entry.icon)
    }
  }
  return map
}

function normalizeForWordMatch(text: string): string {
  return text.toLowerCase().replace(/[-_./:]+/g, ' ')
}

function matchSemanticKind(normalizedText: string): FallbackIconKind | null {
  if (!normalizedText.trim()) return null

  if (/\b(playwright|puppeteer|browser|chrome|chromium|firefox|fetch|firecrawl|scrape|http|https|web)\b|浏览器|网页/.test(normalizedText)) {
    return 'browser'
  }
  if (/\b(codegraph|graph|knowledge)\b|图谱/.test(normalizedText)) {
    return 'graph'
  }
  if (/\b(rea|reverse|binary|disasm|ghidra|ida|radare|r2|elf|macho|decompil\w*)\b|逆向|二进制|反编译/.test(normalizedText)) {
    return 'binary'
  }
  if (/\b(context|semantic|search|memory|rag|exa|brave|tavily|perplexity)\b|语义|搜代码|搜索|记忆/.test(normalizedText)) {
    return 'semantic'
  }
  if (/\b(git|github|gitlab|bitbucket|repo|svn)\b/.test(normalizedText)) {
    return 'git'
  }
  if (/\b(sql|postgres|postgresql|mysql|sqlite|mongo|mongodb|redis|db|database|supabase|clickhouse|duckdb)\b|数据库/.test(normalizedText)) {
    return 'database'
  }
  if (/\b(file|files|filesystem|folder|disk|drive|obsidian|notion|linear|jira|confluence|slack)\b|文件/.test(normalizedText)) {
    return 'files'
  }
  if (/\b(shell|bash|zsh|powershell|exec|cli|terminal|ssh|docker|kubectl|k8s)\b|终端/.test(normalizedText)) {
    return 'terminal'
  }
  return null
}

/** 根据服务标识与配置推断最贴切的兜底图标类别（纯函数，便于单测）。 */
export function inferServerIconKind(
  serverId: string,
  config?: Pick<MCPServerConfig, 'description' | 'url'>,
): FallbackIconKind {
  // 优先匹配服务名，防止简介里的偶发词汇（如 "rg/read/tree"）抢走核心语义
  const byId = matchSemanticKind(normalizeForWordMatch(serverId))
  if (byId) return byId

  const byDesc = matchSemanticKind(normalizeForWordMatch(config?.description ?? ''))
  if (byDesc) return byDesc

  if (config?.url) return 'browser'
  return 'default'
}

function renderSemanticIcon(kind: FallbackIconKind, iconSize: number) {
  const props = { size: iconSize, strokeWidth: 1.8 }
  switch (kind) {
    case 'browser':
      return <Globe {...props} />
    case 'graph':
      return <Network {...props} />
    case 'binary':
      return <Binary {...props} />
    case 'semantic':
      return <Sparkles {...props} />
    case 'git':
      return <GitBranch {...props} />
    case 'database':
      return <Database {...props} />
    case 'files':
      return <FolderOpen {...props} />
    case 'terminal':
      return <Terminal {...props} />
    default:
      return <Plug {...props} />
  }
}

interface Props {
  /** 远程品牌图标 URL（有则优先展示，失败自动降级） */
  iconUrl?: string | null
  /** 服务 ID，用于语义图标兜底 */
  serverId?: string
  /** 服务配置，用于语义图标兜底 */
  config?: Pick<MCPServerConfig, 'description' | 'url'>
  /** 目录场景未命中图片时的首字母占位标题（提供时优先显示首字母而非通用插件图标） */
  monogramTitle?: string
  /** 尺寸档位：md(40px，已安装卡片) / sm(36px，发现市场卡片) */
  size?: 'md' | 'sm'
}

export default function McpServerIcon({
  iconUrl,
  serverId = '',
  config,
  monogramTitle,
  size = 'md',
}: Props) {
  const [broken, setBroken] = useState(false)

  useEffect(() => {
    setBroken(false)
  }, [iconUrl])

  const showImage = Boolean(iconUrl) && !broken
  const sizeClass = size === 'sm' ? 'is-sm' : 'is-md'

  if (showImage && iconUrl) {
    return (
      <div className={`mcp-icon-box ${sizeClass} is-brand`} aria-hidden="true">
        <img
          src={iconUrl}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
        />
      </div>
    )
  }

  if (monogramTitle) {
    return (
      <div className={`mcp-icon-box ${sizeClass}`} aria-hidden="true">
        <span className="mcp-icon-fallback">
          {monogramTitle.trim()[0]?.toUpperCase() || '?'}
        </span>
      </div>
    )
  }

  const kind = inferServerIconKind(serverId, config)
  return (
    <div className={`mcp-icon-box ${sizeClass}`} aria-hidden="true">
      {renderSemanticIcon(kind, size === 'sm' ? 19 : 20)}
    </div>
  )
}
