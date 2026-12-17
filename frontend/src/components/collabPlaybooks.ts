import type { CollabComposerMode, CollabRoleAssignment, SceneInfo } from '../api/chat'

export type CollabPlaybookId = 'arch_review' | 'red_blue' | 'model_arena' | 'brainstorm' | 'free'

export interface CollabPlaybookDef {
  id: CollabPlaybookId
  label: string
  shortLabel: string
  desc: string
  accent: string
  instruction: string
  defaultMode: CollabComposerMode
  defaultCleanBlind: boolean
  defaultReadOnlyGuard: boolean
  defaultAngles: CollabRoleAssignment[]
  synthesisPrompt: string
  critiquePrompt: string
  matrixPrompt: string
}

export interface CollabSquadPreset {
  id: string
  name: string
  playbookId: CollabPlaybookId
  participants: string[]
  roleAssignments: Record<string, CollabRoleAssignment>
  defaultMode: CollabComposerMode
  cleanBlind: boolean
  createdAt: string
}

const SQUAD_PRESETS_STORAGE_KEY = 'lry_collab_squad_presets_v1'

export const DEFAULT_MATRIX_CONVERGENCE_PROMPT = [
  '请综合上方各位刚才的独立回答与调研，输出一份结构化的**共识与分歧裁决报告**，严格包含以下 4 个部分：',
  '1. **共同共识**：各方一致认可的事实、方向或必须守住的底线；',
  '2. **核心分歧对比矩阵**：用 Markdown 表格列出每个争议维度、各方立场、支撑证据强弱与潜在风险；',
  '3. **最终拍板建议（按 P0 / P1 / P2 排序）**：明确推荐采纳哪条路径、放弃什么以及原因；',
  '4. **最小可执行下一步**：给出可直接派给单聊角色落地的清晰行动清单。',
].join('\n')

export const COLLAB_PLAYBOOKS: CollabPlaybookDef[] = [
  {
    id: 'arch_review',
    label: '架构盲审团',
    shortLabel: '架构盲审',
    desc: '默认并行盲答 + 纯净盲审，自动按架构/风险/体验分配差异化视角',
    accent: 'var(--scene-gathering)',
    instruction: '本场为工程与架构独立评审会：所有判断须尽量以工作区真实代码、测试与约束为依据，拒绝空泛套话，明确区分事实证据与推测，并标注改动风险等级。',
    defaultMode: 'parallel',
    defaultCleanBlind: true,
    defaultReadOnlyGuard: true,
    defaultAngles: [
      { role: '架构与演进', instruction: '重点审视模块边界、职责拆分、抽象成本、状态一致性与长期可维护性' },
      { role: '风险与性能', instruction: '专职排查并发竞态、异常回退、边界条件、性能热点与隐性回归隐患' },
      { role: '体验与最小落地', instruction: '评估交互流畅度、心智负担、最小可行改动范围与验证闭环' },
      { role: '安全与兼容', instruction: '审查权限守卫、路径与数据安全、向后兼容性与降级策略' },
    ],
    synthesisPrompt: '请综合上面各位架构评审的独立结论，按「P0 必改项 / P1 建议项 / 共识与分歧 / 推荐落地顺序」给出最终评审拍板。',
    critiquePrompt: '现在各位可见彼此的独立审查结论。请聚焦最有价值的工程分歧点，指出他人遗漏的边界隐患或过度设计之处。',
    matrixPrompt: DEFAULT_MATRIX_CONVERGENCE_PROMPT,
  },
  {
    id: 'red_blue',
    label: '红蓝对抗',
    shortLabel: '红蓝对抗',
    desc: '红方主推方案、蓝方专职挑刺找漏洞、第三席位担任客观裁判',
    accent: 'var(--scene-conflict)',
    instruction: '本场为高强度红蓝对抗辩论：禁止和稀泥与礼貌附和，红蓝双方必须立场鲜明、用具体证据与反例交锋，裁判则基于论据强度做冷静裁决。',
    defaultMode: 'parallel',
    defaultCleanBlind: true,
    defaultReadOnlyGuard: true,
    defaultAngles: [
      { role: '红方 · 主推', instruction: '为目标方案做最强有力辩护：论证核心收益、可行性、ROI 与最优实施路径' },
      { role: '蓝方 · 挑刺', instruction: '担任魔鬼代言人：全力寻找隐含假设、失败模式、工程暗雷与更优替代解' },
      { role: '裁判 · 裁决', instruction: '保持中立客观，提前划定评估标准与关键胜负手，合流时综合红蓝论据做出裁定' },
      { role: '实证核查', instruction: '从现有代码与真实数据出发，核验红蓝双方前提是否成立' },
    ],
    synthesisPrompt: '请作为本场裁判，综合红方主推论据与蓝方致命质疑，明确判定：方案是否通过、必须先修掉哪些蓝方指出的关键风险，以及最终折中/采纳路线。',
    critiquePrompt: '红蓝双方现已互见彼此立论！请针对对方最核心的论点发起正面反驳或补充致命反例，拒绝客套。',
    matrixPrompt: [
      '请以本场裁判视角，输出结构化**红蓝对抗裁决矩阵**：',
      '1. **红方最强立论（成立点）**；',
      '2. **蓝方最致命质疑（真实风险）**；',
      '3. **交锋争议矩阵（Markdown 表格：争议点 | 红方观点 | 蓝方质疑 | 裁判判定）**；',
      '4. **最终裁决与放行前提（Go / Conditional Go / No-Go）**。',
    ].join('\n'),
  },
  {
    id: 'model_arena',
    label: '多模型擂台',
    shortLabel: '模型擂台',
    desc: '同题剥离记忆纯粹盲测，可在泳道底部随时换模型横向对比能力与耗时',
    accent: 'var(--primary-color)',
    instruction: '本场为同题独立盲测擂台：请脱离历史记忆与客套，完全凭当前上下文与工具实查，直接交出你最准确、最凝练、最具可操作性的独立答卷。',
    defaultMode: 'parallel',
    defaultCleanBlind: true,
    defaultReadOnlyGuard: true,
    defaultAngles: [],
    synthesisPrompt: '请横向复盘上方各份独立答卷，按「准确性 / 实证深度 / 方案可执行性 / 盲区遗漏」逐一评点，并综合出最优答案。',
    critiquePrompt: '现在可以看到各方独立答卷了。请客观指出其他答案里比你更优的洞见，以及其中存在事实错误或遗漏之处。',
    matrixPrompt: [
      '请横向对比上方各份独立答卷，输出**多视角质量对照矩阵**：',
      '1. **Markdown 横评表**：列清各参与方在「实证准确度 / 洞察深度 / 方案可落地性 / 独特亮点 / 明显短板」上的表现；',
      '2. **最佳融合答案**：吸收各家最强之处，给出可直接采用的终稿方案。',
    ].join('\n'),
  },
  {
    id: 'brainstorm',
    label: '方案脑暴',
    shortLabel: '方案脑暴',
    desc: '多视角发散破局：用户洞察 × 差异化创新 × 极简 MVP 裁剪',
    accent: 'var(--scene-cooperation)',
    instruction: '本场为产品与创意方案脑暴会：鼓励先充分发散、提出反共识的高杠杆点子，再收敛到高投入产出比的最小可行闭环。',
    defaultMode: 'parallel',
    defaultCleanBlind: false,
    defaultReadOnlyGuard: true,
    defaultAngles: [
      { role: '用户与场景', instruction: '紧扣真实使用频次、情绪价值、直觉体验与核心痛点' },
      { role: '破局创新', instruction: '跳出惯性框架，提出高差异化、能拉开代差的突破方向' },
      { role: '极简裁剪', instruction: '无情砍掉伪需求与过度设计，提炼最小高价值 MVP 与验证路径' },
      { role: '底座复用', instruction: '评估现有架构杠杆，找出投入最小、收益最大的落地方案' },
    ],
    synthesisPrompt: '请收敛上方各方脑暴点子，筛选出最值得立刻落地的 Top 1~3 个高杠杆方向，并说明取舍理由与 MVP 切入点。',
    critiquePrompt: '现在各位可见彼此的创意提案。请互相吸收最亮眼的点子进行组合升级，同时果断指出哪些属于伪需求。',
    matrixPrompt: DEFAULT_MATRIX_CONVERGENCE_PROMPT,
  },
  {
    id: 'free',
    label: '自由协作',
    shortLabel: '自由',
    desc: '无预设剧本与视角约束，纯多人自由讨论，可随时切盲答或手动分工',
    accent: 'var(--scene-free)',
    instruction: '',
    defaultMode: 'sequential',
    defaultCleanBlind: false,
    defaultReadOnlyGuard: true,
    defaultAngles: [],
    synthesisPrompt: '请综合上面各位刚才的独立盲答，提炼共同共识、核心分歧，并给出你的最终综合建议。',
    critiquePrompt: '现在你们可以看到彼此刚才的独立回答了。请针对其他人的观点做补充、质疑或修正，重点指出最有价值的分歧点。',
    matrixPrompt: DEFAULT_MATRIX_CONVERGENCE_PROMPT,
  },
]

export const QUICK_ROLE_ANGLES: CollabRoleAssignment[] = [
  { role: '架构与演进', instruction: '重点审视模块边界、抽象复杂度与长期可维护性' },
  { role: '风险与性能', instruction: '排查并发竞态、异常边界、性能瓶颈与隐性回归' },
  { role: '红方 · 主推', instruction: '深度论证方案收益、可行性与最优落地路径' },
  { role: '蓝方 · 挑刺', instruction: '专职寻找隐藏假设、漏洞、反例与更优替代解' },
  { role: '裁判 · 裁决', instruction: '客观权衡各方论据强弱并给出明确拍板结论' },
  { role: '体验与极简', instruction: '聚焦用户心智负担、交互美感与最小可行 MVP' },
  { role: '安全与兼容', instruction: '审查权限边界、数据安全与向后兼容性' },
]

export function getCollabPlaybook(id?: string | null): CollabPlaybookDef {
  return COLLAB_PLAYBOOKS.find((p) => p.id === id) || COLLAB_PLAYBOOKS[COLLAB_PLAYBOOKS.length - 1]
}

export function buildDefaultRoleAssignments(
  playbookId: CollabPlaybookId,
  participantIds: string[],
): Record<string, CollabRoleAssignment> {
  const playbook = getCollabPlaybook(playbookId)
  if (playbook.defaultAngles.length === 0) return {}
  const out: Record<string, CollabRoleAssignment> = {}
  participantIds.forEach((aid, idx) => {
    const spec = playbook.defaultAngles[idx % playbook.defaultAngles.length]
    if (spec) {
      out[aid] = { role: spec.role, instruction: spec.instruction }
    }
  })
  return out
}

export function extractSceneRoleAssignments(scene?: SceneInfo | null): Record<string, CollabRoleAssignment> {
  const raw = scene?.shared_context?.role_assignments
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, CollabRoleAssignment> = {}
  for (const [aid, spec] of Object.entries(raw as Record<string, unknown>)) {
    if (!spec || typeof spec !== 'object') continue
    const role = typeof (spec as any).role === 'string' ? (spec as any).role.trim() : ''
    const instruction = typeof (spec as any).instruction === 'string' ? (spec as any).instruction.trim() : ''
    if (role || instruction) {
      out[aid] = { role, instruction }
    }
  }
  return out
}

export function extractScenePlaybook(scene?: SceneInfo | null): {
  id: CollabPlaybookId | null
  label: string | null
  def: CollabPlaybookDef | null
} {
  const sc = scene?.shared_context
  const rawId = sc && typeof sc.playbook_id === 'string' ? sc.playbook_id.trim() : ''
  const rawLabel = sc && typeof sc.playbook_label === 'string' ? sc.playbook_label.trim() : ''
  const matched = COLLAB_PLAYBOOKS.find((p) => p.id === rawId) || null
  if (!matched && !rawLabel) return { id: null, label: null, def: null }
  return {
    id: matched?.id ?? null,
    label: rawLabel || matched?.label || null,
    def: matched,
  }
}

export function loadCollabSquadPresets(): CollabSquadPreset[] {
  try {
    const raw = window.localStorage.getItem(SQUAD_PRESETS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is CollabSquadPreset => (
        Boolean(item)
        && typeof item.id === 'string'
        && typeof item.name === 'string'
        && Array.isArray(item.participants)
      ),
    )
  } catch {
    return []
  }
}

export function saveCollabSquadPreset(preset: Omit<CollabSquadPreset, 'id' | 'createdAt'>): CollabSquadPreset[] {
  const existing = loadCollabSquadPresets()
  const cleanName = preset.name.trim() || '常用评审班组'
  const nextItem: CollabSquadPreset = {
    ...preset,
    id: `squad_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    createdAt: new Date().toISOString(),
  }
  // 同名覆盖更新，保持列表清爽
  const deduped = existing.filter((item) => item.name !== cleanName)
  const nextList = [nextItem, ...deduped].slice(0, 12)
  try {
    window.localStorage.setItem(SQUAD_PRESETS_STORAGE_KEY, JSON.stringify(nextList))
  } catch {
    // ignore storage errors
  }
  return nextList
}

export function deleteCollabSquadPreset(id: string): CollabSquadPreset[] {
  const nextList = loadCollabSquadPresets().filter((item) => item.id !== id)
  try {
    window.localStorage.setItem(SQUAD_PRESETS_STORAGE_KEY, JSON.stringify(nextList))
  } catch {
    // ignore storage errors
  }
  return nextList
}
