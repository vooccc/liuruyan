/**
 * ACP 原生引擎官方图标组件与静态 SVG URL 解析器。
 *
 * 图标源自动导入自本项目已安装的 `@lobehub/icons` 官方矢量资产：
 * - Antigravity（Google 官方多色图标）
 * - Claude Code（Anthropic 官方橙色吉祥物）
 * - Codex（OpenAI 官方蓝紫渐变终端花瓣）
 * - Gemini CLI（Google 官方渐变终端图标）
 * - 以及常见自定义 CLI（OpenCode / Cursor / Kimi）
 */
import { Terminal } from 'lucide-react'
import AntigravityColor from '@lobehub/icons/es/Antigravity/components/Color'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import CodexColor from '@lobehub/icons/es/Codex/components/Color'
import GeminiCLIColor from '@lobehub/icons/es/GeminiCLI/components/Color'
import OpenCodeMono from '@lobehub/icons/es/OpenCode/components/Mono'
import CursorMono from '@lobehub/icons/es/Cursor/components/Mono'
import KimiColor from '@lobehub/icons/es/Kimi/components/Color'

import antigravitySvgUrl from '../assets/acp/antigravity.svg'
import claudeSvgUrl from '../assets/acp/claude.svg'
import codexSvgUrl from '../assets/acp/codex.svg'
import geminiSvgUrl from '../assets/acp/gemini.svg'
import opencodeSvgUrl from '../assets/acp/opencode.svg'
import cursorSvgUrl from '../assets/acp/cursor.svg'
import kimiSvgUrl from '../assets/acp/kimi.svg'

export type CanonicalAcpIconKey =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'opencode'
  | 'cursor'
  | 'kimi'

export const LEGACY_ACP_EMOJI_AVATARS = new Set(['🛸', '🟠', '🟢', '✨', '⚡'])

export function normalizeAcpIconKey(engineId?: string | null): CanonicalAcpIconKey | null {
  const raw = (engineId || '').trim().toLowerCase()
  if (!raw) return null
  if (raw.includes('antigravity') || raw === 'agy') return 'antigravity'
  if (raw.includes('claude')) return 'claude'
  if (raw.includes('codex') || raw.includes('openai')) return 'codex'
  if (raw.includes('gemini')) return 'gemini'
  if (raw.includes('opencode')) return 'opencode'
  if (raw.includes('cursor')) return 'cursor'
  if (raw.includes('kimi')) return 'kimi'
  return null
}

const SVG_URL_MAP: Record<CanonicalAcpIconKey, string> = {
  antigravity: antigravitySvgUrl,
  claude: claudeSvgUrl,
  codex: codexSvgUrl,
  gemini: geminiSvgUrl,
  opencode: opencodeSvgUrl,
  cursor: cursorSvgUrl,
  kimi: kimiSvgUrl,
}

/** 返回给 `<img>` / `AgentAvatar` 使用的原生品牌 SVG URL。 */
export function getAcpEngineIconUrl(engineId?: string | null): string | null {
  const key = normalizeAcpIconKey(engineId)
  return key ? SVG_URL_MAP[key] : null
}

/** 解析 `acp:<engine>` 头像约定，返回规范引擎键。 */
export function parseAcpAvatarEngine(avatar?: string | null): string | null {
  if (!avatar || !avatar.startsWith('acp:')) return null
  return avatar.slice(4).trim() || null
}

interface AcpEngineIconProps {
  engineId?: string | null
  size?: number
  className?: string
}

/** 渲染官方原生矢量品牌图标（未命中已知品牌时回退精致 Terminal 图标）。 */
export function AcpEngineIcon({ engineId, size = 20, className }: AcpEngineIconProps) {
  const key = normalizeAcpIconKey(engineId)
  const common = { size, className, style: { flexShrink: 0, display: 'block' } as const }
  switch (key) {
    case 'antigravity':
      return <AntigravityColor {...common} />
    case 'claude':
      return <ClaudeColor {...common} />
    case 'codex':
      return <CodexColor {...common} />
    case 'gemini':
      return <GeminiCLIColor {...common} />
    case 'opencode':
      return <OpenCodeMono {...common} />
    case 'cursor':
      return <CursorMono {...common} />
    case 'kimi':
      return <KimiColor {...common} />
    default:
      return <Terminal size={Math.max(12, Math.round(size * 0.85))} className={className} />
  }
}

export default AcpEngineIcon
