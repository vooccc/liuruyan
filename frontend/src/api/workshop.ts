/**
 * 角色工坊（Character Workshop）专用 API 封装
 *
 * 复用后端已有端点：
 *   GET/PUT  /agents/{id}/files/{filename}  → 读写任意 .md 文件
 *   PUT      /agents/{id}                   → 更新 meta.json
 *   GET      /agents/templates              → 获取模板列表
 *   POST     /agents/create-from-template   → 从模板创建角色
 */

import { API_BASE } from './base'
import { compressImageToBase64 } from '../services/providerLogoStorage'

// ====== Schema v2 常量 ======

export const SPECTRUM_KEYS = [
  'warmth',
  'intelligence',
  'loyalty',
  'charm',
  'independence',
  'vulnerability',
  'expressiveness',
] as const

export type SpectrumKey = (typeof SPECTRUM_KEYS)[number]

const SPECTRUM_KEY_SET = new Set<string>(SPECTRUM_KEYS)

// ====== 类型定义 ======

export interface DialogueExample {
  user: string
  assistant: string
}

export interface LoreEntry {
  id: string
  name: string
  triggers: string[]
  content: string
  enabled: boolean
  priority?: number
}

export interface PersonaData {
  /** meta.json 字段 */
  name: string
  description: string
  avatar: string
  /** 自定义头像图片路径（后端 /agents/{id}/avatar），若未上传图片则为空。
   *  和 avatar（emoji）共存：有图片时优先显示图片，否则显示 emoji。
   *  saveAgentPersona 不写这个字段——它由 uploadAgentAvatar / removeAgentAvatar / 模板应用专门管理。*/
  avatar_url?: string | null
  prototype?: string
  /** 角色核心字：一个汉字 + 破折号 + 一句解读（概括本质）
   *  e.g. "归——万界漂泊后的唯一锚点" */
  core?: string
  tags?: string[]

  /** 情绪反应光谱 (Schema v2 7 维，每维 0.0 ~ 1.0) */
  spectrum?: Record<string, number>

  /** 递进魅力层 (Schema v2 固定 4 元素数组：L1 表层 → L4 灵魂共振) */
  charm_layers?: string[]

  /** Phase 2 陪伴态表达短指令（非工作模式近因尾注，建议 ≤ 200 字） */
  response_directive?: string

  /** Phase 2 语感示范（Few-Shot 对话示例，静默编入静态缓存区） */
  dialogue_examples?: DialogueExample[]

  /** Phase 2 默认工作纪律互斥档位（如 surgical-fix / refactor-safe / null） */
  discipline_stance?: string | null

  /** Phase 3 境遇词条 / Lorebook（LORE.json，按需触发，不占常驻上下文） */
  lore_entries?: LoreEntry[]

  /** Markdown 文件内容 */
  identity_md?: string       // IDENTITY.md（自我名片，与记忆浏览器 USER.md 严格正交）
  soul_md?: string           // SOUL.md（核心人设唯一真相源）
  personality_md?: string    // 遗留 PERSONALITY.md（仅用于老角色兼容提示与一键合并）
  genome_md?: string         // GENOME.md（出厂基因与不可变红线）
}

/** 从后端加载的完整角色元数据（含 spectrum 等结构化字段） */
export interface AgentFullMeta extends Record<string, any> {
  id: string
  name: string
  description: string
  avatar: string
  avatar_url?: string
  prototype?: string
  core?: string
  tags?: string[]
  spectrum?: Record<string, number>
  charm_layers?: string[] | Record<string, string[]>
  template?: string
  emotion?: string
  tool_preset?: string | null
  tools?: string[] | null
  response_directive?: string
  dialogue_examples?: DialogueExample[]
  discipline_stance?: string | null
  [key: string]: any
}

export function normalizeDialogueExamples(raw: unknown): DialogueExample[] {
  if (!Array.isArray(raw)) return []
  const out: DialogueExample[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const user = typeof obj.user === 'string' ? obj.user : ''
    const assistant = typeof obj.assistant === 'string' ? obj.assistant : ''
    if (user.trim() || assistant.trim()) {
      out.push({ user, assistant })
    }
    if (out.length >= 8) break
  }
  return out
}

// ====== 规范化工具 ======

/** 将任意 spectrum 对象规范化为 Schema v2 的 7 维 [0.0, 1.0] 对象（过滤旧版遗留键） */
export function normalizeSpectrum(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SPECTRUM_KEY_SET.has(k)) continue
    const num = Number(v)
    if (!Number.isFinite(num)) continue
    out[k] = Math.round(Math.min(1, Math.max(0, num)) * 100) / 100
  }
  return out
}

/**
 * 将 charm_layers 统一规范为 Schema v2 的 4 元素字符串数组 [L1, L2, L3, L4]。
 * 兼容：
 * - 新版/模板格式：string[]
 * - 旧版实例格式：{ layer_1: [...], ... } 或 { L1_表层: [...], ... }
 */
export function normalizeCharmLayers(val: unknown): string[] {
  const result = ['', '', '', '']
  if (!val) return result

  if (Array.isArray(val)) {
    for (let i = 0; i < 4; i++) {
      const item = val[i]
      result[i] = typeof item === 'string' ? item.trim() : ''
    }
    return result
  }

  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>
    const keyGroups: string[][] = [
      ['L1_表层', 'layer_1', 'layer1'],
      ['L2_深层', 'layer_2', 'layer2'],
      ['L3_核心', 'layer_3', 'layer3'],
      ['L4_真实', 'layer_4', 'layer4'],
    ]
    keyGroups.forEach((candidates, idx) => {
      for (const k of candidates) {
        if (k in obj) {
          const v = obj[k]
          if (Array.isArray(v)) {
            result[idx] = v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).join('；')
          } else if (typeof v === 'string') {
            result[idx] = v.trim()
          }
          break
        }
      }
    })
  }
  return result
}

// ====== IDENTITY.md 轻量解析与合成（Self-Facing，不碰 USER.md 称呼/用户画像）======

export interface ParsedIdentityFields {
  role: string
  style: string
  signature: string
  extraBody: string
}

const IDENTITY_FIELD_PATTERNS = {
  role: /^-\s*\*\*身份[：:]\*\*\s*(.*)$/,
  style: /^-\s*\*\*风格[：:]\*\*\s*(.*)$/,
  signature: /^-\s*\*\*签名[：:]\*\*\s*(.*)$/,
  name: /^-\s*\*\*名字[：:]\*\*\s*(.*)$/,
}

export function parseIdentityMd(md: string): ParsedIdentityFields {
  const text = (md || '').replace(/\r\n/g, '\n').trim()
  if (!text) return { role: '', style: '', signature: '', extraBody: '' }

  // 拆分 `---` 分割线前后的名片头与自由附注
  const dividerMatch = text.match(/\n---\n/)
  const headerPart = dividerMatch && dividerMatch.index !== undefined
    ? text.slice(0, dividerMatch.index)
    : text
  const bodyAfterDivider = dividerMatch && dividerMatch.index !== undefined
    ? text.slice(dividerMatch.index + dividerMatch[0].length).trim()
    : ''

  let role = ''
  let style = ''
  let signature = ''
  const unmatchedHeaderLines: string[] = []

  for (const line of headerPart.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    let matched = false
    if (IDENTITY_FIELD_PATTERNS.name.test(trimmed)) {
      matched = true
    } else {
      const mRole = trimmed.match(IDENTITY_FIELD_PATTERNS.role)
      if (mRole) { role = mRole[1].trim(); matched = true }
      const mStyle = trimmed.match(IDENTITY_FIELD_PATTERNS.style)
      if (mStyle) { style = mStyle[1].trim(); matched = true }
      const mSig = trimmed.match(IDENTITY_FIELD_PATTERNS.signature)
      if (mSig) { signature = mSig[1].trim(); matched = true }
    }
    if (!matched) {
      unmatchedHeaderLines.push(line)
    }
  }

  const extraParts = [unmatchedHeaderLines.join('\n').trim(), bodyAfterDivider].filter(Boolean)
  return {
    role,
    style,
    signature,
    extraBody: extraParts.join('\n\n'),
  }
}

export function composeIdentityMd(name: string, fields: ParsedIdentityFields): string {
  const lines: string[] = ['# IDENTITY.md - 你的名片', '']
  if (name.trim()) lines.push(`- **名字：** ${name.trim()}`)
  if (fields.role.trim()) lines.push(`- **身份：** ${fields.role.trim()}`)
  if (fields.style.trim()) lines.push(`- **风格：** ${fields.style.trim()}`)
  if (fields.signature.trim()) lines.push(`- **签名：** ${fields.signature.trim()}`)

  const extra = fields.extraBody.trim()
  if (extra) {
    lines.push('', '---', '', extra)
  }
  return lines.join('\n') + '\n'
}

// ====== 开发功能门禁 ======

export interface GeneEditorFeatureStatus {
  dev_runtime: boolean
  enabled: boolean
}

export async function getGeneEditorFeatureStatus(): Promise<GeneEditorFeatureStatus> {
  const res = await fetch(`${API_BASE}/debug/features/gene-editor`)
  if (!res.ok) return { dev_runtime: false, enabled: false }
  return res.json()
}

export async function unlockGeneEditorFeature(): Promise<GeneEditorFeatureStatus> {
  const res = await fetch(`${API_BASE}/debug/features/gene-editor/unlock`, { method: 'POST' })
  if (!res.ok) return { dev_runtime: false, enabled: false }
  return res.json()
}

// ====== 文件读写 ======

/** 读取角色的某个 .md 文件 */
export async function getAgentFile(agentId: string, filename: string): Promise<string> {
  const res = await fetch(`${API_BASE}/agents/${agentId}/files/${encodeURIComponent(filename)}`)
  if (!res.ok) throw new Error(`无法读取 ${filename}: ${res.statusText}`)
  const data = await res.json()
  return data.content || ''
}

/** 保存角色的某个 .md 文件 */
export async function saveAgentFile(agentId: string, filename: string, content: string): Promise<void> {
  const res = await fetch(`${API_BASE}/agents/${agentId}/files/${encodeURIComponent(filename)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error(`无法保存 ${filename}: ${res.statusText}`)
}

/** 读取角色的境遇词条（LORE.json，实例优先、模板回退） */
export async function getAgentLore(agentId: string): Promise<LoreEntry[]> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/lore`)
  if (!res.ok) return []
  const data = await res.json()
  return Array.isArray(data.entries) ? data.entries : []
}

/** 保存角色的境遇词条（LORE.json） */
export async function saveAgentLore(agentId: string, entries: LoreEntry[]): Promise<LoreEntry[]> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/lore`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  })
  if (!res.ok) throw new Error(`无法保存境遇词条: ${res.statusText}`)
  const data = await res.json()
  return Array.isArray(data.entries) ? data.entries : []
}

// ====== 批量操作 ======

/** 加载角色的全部人设数据（用于编辑模式） */
export async function loadAgentPersona(agentId: string): Promise<PersonaData> {
  // 并行加载所有文件（GENOME.md 后端支持只读预览；PERSONALITY.md 仅老角色可能非空；LORE.json 为可选境遇词条）
  const [identity, soul, personality, genome, loreEntries] = await Promise.all([
    getAgentFile(agentId, 'IDENTITY.md').catch(() => ''),
    getAgentFile(agentId, 'SOUL.md').catch(() => ''),
    getAgentFile(agentId, 'PERSONALITY.md').catch(() => ''),
    getAgentFile(agentId, 'GENOME.md').catch(() => ''),
    getAgentLore(agentId).catch(() => []),
  ])

  // 加载实例 meta
  const metaRes = await fetch(`${API_BASE}/agents/${agentId}`)
  let fullMeta: Partial<AgentFullMeta> = {}
  if (metaRes.ok) {
    const metaJson = await metaRes.json()
    fullMeta = (metaJson.agent && typeof metaJson.agent === 'object') ? metaJson.agent : metaJson
  }

  // 如果实例缺少新字段（旧数据或旧光谱键被过滤后为空），从源模板补充
  const currentSpectrum = normalizeSpectrum(fullMeta.spectrum)
  const currentCharm = normalizeCharmLayers(fullMeta.charm_layers)
  const hasAnyCharm = currentCharm.some(Boolean)

  let mergedMeta = { ...fullMeta }
  let resolvedSpectrum = currentSpectrum
  let resolvedCharm = currentCharm

  const needsTemplateMerge =
    !fullMeta.prototype ||
    !fullMeta.core ||
    Object.keys(currentSpectrum).length === 0 ||
    !hasAnyCharm

  if (needsTemplateMerge) {
    try {
      const tplKey = fullMeta.source_template || fullMeta.template || ''
      if (tplKey && tplKey !== 'default') {
        const templatesRes = await fetch(`${API_BASE}/agents/templates`)
        const { templates } = await templatesRes.json()
        const tpl = templates.find((t: any) => t.template_id === tplKey)
        if (tpl) {
          mergedMeta = {
            ...mergedMeta,
            prototype: mergedMeta.prototype || tpl.prototype || '',
            core: mergedMeta.core || tpl.core || '',
            tags: mergedMeta.tags || [],
          }
          if (Object.keys(resolvedSpectrum).length === 0) {
            resolvedSpectrum = normalizeSpectrum(tpl.spectrum)
          }
          if (!hasAnyCharm) {
            resolvedCharm = normalizeCharmLayers(tpl.charm_layers)
          }
        }
      }
    } catch (e) {
      console.warn('[Workshop] 模板字段补充失败，使用空值', e)
    }
  }

  return {
    name: mergedMeta.name || '',
    description: mergedMeta.description || '',
    avatar: mergedMeta.avatar || '🤖',
    avatar_url: mergedMeta.avatar_url || null,
    prototype: mergedMeta.prototype || '',
    core: mergedMeta.core || '',
    tags: mergedMeta.tags || [],
    spectrum: resolvedSpectrum,
    charm_layers: resolvedCharm,
    response_directive: typeof mergedMeta.response_directive === 'string' ? mergedMeta.response_directive : '',
    dialogue_examples: normalizeDialogueExamples(mergedMeta.dialogue_examples),
    discipline_stance: typeof mergedMeta.discipline_stance === 'string' ? mergedMeta.discipline_stance : null,
    lore_entries: loreEntries,
    identity_md: identity,
    soul_md: soul,
    personality_md: personality,
    genome_md: genome,
  }
}

/** 批量保存人设数据 */
export async function saveAgentPersona(
  agentId: string,
  data: Partial<PersonaData>,
  options?: { skipFiles?: string[] },
): Promise<void> {
  const skipFiles = new Set(options?.skipFiles || [])

  // 保存 meta 字段
  const metaUpdates: Record<string, any> = {}
  if (data.name !== undefined) metaUpdates.name = data.name
  if (data.description !== undefined) metaUpdates.description = data.description
  if (data.avatar !== undefined) metaUpdates.avatar = data.avatar
  if (data.prototype !== undefined) metaUpdates.prototype = data.prototype
  if (data.core !== undefined) metaUpdates.core = data.core
  if (data.tags !== undefined) metaUpdates.tags = data.tags
  if (data.spectrum !== undefined) {
    const cleanSpec = normalizeSpectrum(data.spectrum)
    if (Object.keys(cleanSpec).length > 0) {
      metaUpdates.spectrum = cleanSpec
    }
  }
  if (data.charm_layers !== undefined) {
    metaUpdates.charm_layers = normalizeCharmLayers(data.charm_layers)
  }
  if (data.response_directive !== undefined) {
    metaUpdates.response_directive = data.response_directive.trim()
  }
  if (data.dialogue_examples !== undefined) {
    metaUpdates.dialogue_examples = data.dialogue_examples
      .map(ex => ({ user: ex.user.trim(), assistant: ex.assistant.trim() }))
      .filter(ex => ex.assistant.length > 0)
  }
  if (data.discipline_stance !== undefined) {
    metaUpdates.discipline_stance = data.discipline_stance || ''
  }

  if (Object.keys(metaUpdates).length > 0) {
    const res = await fetch(`${API_BASE}/agents/${agentId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metaUpdates),
    })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new Error(`无法更新 meta (${res.status}): ${errBody || res.statusText}`)
    }
  }

  // 保存各 .md 文件
  const fileSaves: Array<Promise<void>> = []

  if (data.identity_md !== undefined && !skipFiles.has('IDENTITY.md')) {
    fileSaves.push(saveAgentFile(agentId, 'IDENTITY.md', data.identity_md))
  }
  if (data.soul_md !== undefined && !skipFiles.has('SOUL.md')) {
    fileSaves.push(saveAgentFile(agentId, 'SOUL.md', data.soul_md))
  }
  if (data.personality_md !== undefined && !skipFiles.has('PERSONALITY.md')) {
    fileSaves.push(saveAgentFile(agentId, 'PERSONALITY.md', data.personality_md))
  }
  if (data.genome_md !== undefined && !skipFiles.has('GENOME.md')) {
    fileSaves.push(saveAgentFile(agentId, 'GENOME.md', data.genome_md))
  }
  if (data.lore_entries !== undefined && !skipFiles.has('LORE.json')) {
    fileSaves.push(saveAgentLore(agentId, data.lore_entries).then(() => undefined))
  }

  await Promise.all(fileSaves)
}

// ====== 模板操作 ======

/** 从模板加载默认人设数据（用于新建模式） */
export async function loadTemplatePersona(templateId: string): Promise<PersonaData> {
  const templatesRes = await fetch(`${API_BASE}/agents/templates`)
  const { templates } = await templatesRes.json()
  const tpl = templates.find((t: any) => t.template_id === templateId)
  if (!tpl) throw new Error(`模板 ${templateId} 不存在`)

  let identity_md = ''
  let soul_md = ''
  let personality_md = ''
  let genome_md = ''
  let lore_entries: LoreEntry[] = []

  if (templateId !== 'custom') {
    try {
      [identity_md, soul_md, personality_md, genome_md, lore_entries] = await Promise.all([
        getAgentFile(templateId, 'IDENTITY.md').catch(() => ''),
        getAgentFile(templateId, 'SOUL.md').catch(() => ''),
        getAgentFile(templateId, 'PERSONALITY.md').catch(() => ''),
        getAgentFile(templateId, 'GENOME.md').catch(() => ''),
        getAgentLore(templateId).catch(() => []),
      ])
    } catch (e) {
      console.warn('[Workshop] 模板md文件读取失败，使用空值', e)
    }
  }

  return {
    name: tpl.name || '',
    description: tpl.description || '',
    avatar: tpl.avatar || '✨',
    prototype: tpl.prototype || '',
    core: tpl.core || '',
    tags: [],
    spectrum: normalizeSpectrum(tpl.spectrum),
    charm_layers: normalizeCharmLayers(tpl.charm_layers),
    response_directive: typeof tpl.response_directive === 'string' ? tpl.response_directive : '',
    dialogue_examples: normalizeDialogueExamples(tpl.dialogue_examples),
    discipline_stance: null,
    lore_entries,
    identity_md,
    soul_md,
    personality_md,
    genome_md,
  }
}

// ====== 头像图片上传 / 移除 ======

/** 上传一张图片作为该角色的自定义头像。
 *  - 自动压缩到 ≤256px / quality 0.85
 *  - 后端写到 agent_dir/custom_avatar.png 并设置 meta.avatar_url
 *  - 返回新 avatar_url（不带 cache buster，调用方按需自加 ?v=Date.now()）
 */
export async function uploadAgentAvatar(
  agentId: string,
  file: File,
): Promise<{ avatar_url: string }> {
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('图片不能超过 5MB')
  }
  const base64 = await compressImageToBase64(file, { maxSize: 256, quality: 0.85 })
  const res = await fetch(`${API_BASE}/agents/${agentId}/avatar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_data: base64 }),
  })
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(`上传失败 (${res.status}): ${txt || res.statusText}`)
  }
  const data = await res.json()
  return { avatar_url: data.avatar_url || `/agents/${agentId}/avatar` }
}

/** 移除该角色的自定义头像，回退到 emoji 显示。 */
export async function removeAgentAvatar(agentId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/agents/${agentId}/avatar`, { method: 'DELETE' })
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(`移除失败 (${res.status}): ${txt || res.statusText}`)
  }
}
