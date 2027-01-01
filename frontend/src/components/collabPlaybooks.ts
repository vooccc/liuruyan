import type { CollabComposerMode, CollabRoleAssignment, SceneInfo } from '../api/chat'
import { t, type Locale } from '../i18n'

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

export function getDefaultMatrixConvergencePrompt(locale?: Locale): string {
  return t('collab.playbook.defaultMatrixPrompt', undefined, locale)
}

export const DEFAULT_MATRIX_CONVERGENCE_PROMPT = getDefaultMatrixConvergencePrompt('zh-CN')

export function getCollabPlaybooks(locale?: Locale): CollabPlaybookDef[] {
  const defaultMatrix = getDefaultMatrixConvergencePrompt(locale)
  return [
    {
      id: 'arch_review',
      label: t('collab.playbook.archReview.label', undefined, locale),
      shortLabel: t('collab.playbook.archReview.shortLabel', undefined, locale),
      desc: t('collab.playbook.archReview.desc', undefined, locale),
      accent: 'var(--scene-gathering)',
      instruction: '本场为工程与架构独立评审会：所有判断须尽量以工作区真实代码、测试与约束为依据，拒绝空泛套话，明确区分事实证据与推测，并标注改动风险等级。',
      defaultMode: 'parallel',
      defaultCleanBlind: true,
      defaultReadOnlyGuard: true,
      defaultAngles: [
        {
          role: t('collab.playbook.archReview.angle0.role', undefined, locale),
          instruction: t('collab.playbook.archReview.angle0.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.archReview.angle1.role', undefined, locale),
          instruction: t('collab.playbook.archReview.angle1.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.archReview.angle2.role', undefined, locale),
          instruction: t('collab.playbook.archReview.angle2.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.archReview.angle3.role', undefined, locale),
          instruction: t('collab.playbook.archReview.angle3.instruction', undefined, locale),
        },
      ],
      synthesisPrompt: t('collab.playbook.archReview.synthesisPrompt', undefined, locale),
      critiquePrompt: t('collab.playbook.archReview.critiquePrompt', undefined, locale),
      matrixPrompt: defaultMatrix,
    },
    {
      id: 'red_blue',
      label: t('collab.playbook.redBlue.label', undefined, locale),
      shortLabel: t('collab.playbook.redBlue.shortLabel', undefined, locale),
      desc: t('collab.playbook.redBlue.desc', undefined, locale),
      accent: 'var(--scene-conflict)',
      instruction: '本场为高强度红蓝对抗辩论：禁止和稀泥与礼貌附和，红蓝双方必须立场鲜明、用具体证据与反例交锋，裁判则基于论据强度做冷静裁决。',
      defaultMode: 'parallel',
      defaultCleanBlind: true,
      defaultReadOnlyGuard: true,
      defaultAngles: [
        {
          role: t('collab.playbook.redBlue.angle0.role', undefined, locale),
          instruction: t('collab.playbook.redBlue.angle0.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.redBlue.angle1.role', undefined, locale),
          instruction: t('collab.playbook.redBlue.angle1.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.redBlue.angle2.role', undefined, locale),
          instruction: t('collab.playbook.redBlue.angle2.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.redBlue.angle3.role', undefined, locale),
          instruction: t('collab.playbook.redBlue.angle3.instruction', undefined, locale),
        },
      ],
      synthesisPrompt: t('collab.playbook.redBlue.synthesisPrompt', undefined, locale),
      critiquePrompt: t('collab.playbook.redBlue.critiquePrompt', undefined, locale),
      matrixPrompt: t('collab.playbook.redBlue.matrixPrompt', undefined, locale),
    },
    {
      id: 'model_arena',
      label: t('collab.playbook.modelArena.label', undefined, locale),
      shortLabel: t('collab.playbook.modelArena.shortLabel', undefined, locale),
      desc: t('collab.playbook.modelArena.desc', undefined, locale),
      accent: 'var(--primary-color)',
      instruction: '本场为同题独立盲测擂台：请脱离历史记忆与客套，完全凭当前上下文与工具实查，直接交出你最准确、最凝练、最具可操作性的独立答卷。',
      defaultMode: 'parallel',
      defaultCleanBlind: true,
      defaultReadOnlyGuard: true,
      defaultAngles: [],
      synthesisPrompt: t('collab.playbook.modelArena.synthesisPrompt', undefined, locale),
      critiquePrompt: t('collab.playbook.modelArena.critiquePrompt', undefined, locale),
      matrixPrompt: t('collab.playbook.modelArena.matrixPrompt', undefined, locale),
    },
    {
      id: 'brainstorm',
      label: t('collab.playbook.brainstorm.label', undefined, locale),
      shortLabel: t('collab.playbook.brainstorm.shortLabel', undefined, locale),
      desc: t('collab.playbook.brainstorm.desc', undefined, locale),
      accent: 'var(--scene-cooperation)',
      instruction: '本场为产品与创意方案脑暴会：鼓励先充分发散、提出反共识的高杠杆点子，再收敛到高投入产出比的最小可行闭环。',
      defaultMode: 'parallel',
      defaultCleanBlind: false,
      defaultReadOnlyGuard: true,
      defaultAngles: [
        {
          role: t('collab.playbook.brainstorm.angle0.role', undefined, locale),
          instruction: t('collab.playbook.brainstorm.angle0.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.brainstorm.angle1.role', undefined, locale),
          instruction: t('collab.playbook.brainstorm.angle1.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.brainstorm.angle2.role', undefined, locale),
          instruction: t('collab.playbook.brainstorm.angle2.instruction', undefined, locale),
        },
        {
          role: t('collab.playbook.brainstorm.angle3.role', undefined, locale),
          instruction: t('collab.playbook.brainstorm.angle3.instruction', undefined, locale),
        },
      ],
      synthesisPrompt: t('collab.playbook.brainstorm.synthesisPrompt', undefined, locale),
      critiquePrompt: t('collab.playbook.brainstorm.critiquePrompt', undefined, locale),
      matrixPrompt: defaultMatrix,
    },
    {
      id: 'free',
      label: t('collab.playbook.free.label', undefined, locale),
      shortLabel: t('collab.playbook.free.shortLabel', undefined, locale),
      desc: t('collab.playbook.free.desc', undefined, locale),
      accent: 'var(--scene-free)',
      instruction: '',
      defaultMode: 'sequential',
      defaultCleanBlind: false,
      defaultReadOnlyGuard: true,
      defaultAngles: [],
      synthesisPrompt: t('collab.ui.parallelSynthesisPrompt', undefined, locale),
      critiquePrompt: t('collab.ui.parallelCritiquePrompt', undefined, locale),
      matrixPrompt: defaultMatrix,
    },
  ]
}

export const COLLAB_PLAYBOOKS: CollabPlaybookDef[] = getCollabPlaybooks('zh-CN')

export function getQuickRoleAngles(locale?: Locale): CollabRoleAssignment[] {
  return [
    {
      role: t('collab.roleAngle.arch.role', undefined, locale),
      instruction: t('collab.roleAngle.arch.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.risk.role', undefined, locale),
      instruction: t('collab.roleAngle.risk.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.red.role', undefined, locale),
      instruction: t('collab.roleAngle.red.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.blue.role', undefined, locale),
      instruction: t('collab.roleAngle.blue.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.judge.role', undefined, locale),
      instruction: t('collab.roleAngle.judge.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.ux.role', undefined, locale),
      instruction: t('collab.roleAngle.ux.instruction', undefined, locale),
    },
    {
      role: t('collab.roleAngle.security.role', undefined, locale),
      instruction: t('collab.roleAngle.security.instruction', undefined, locale),
    },
  ]
}

export const QUICK_ROLE_ANGLES: CollabRoleAssignment[] = getQuickRoleAngles('zh-CN')

export function getCollabPlaybook(id?: string | null, locale?: Locale): CollabPlaybookDef {
  const playbooks = getCollabPlaybooks(locale)
  return playbooks.find((p) => p.id === id) || playbooks[playbooks.length - 1]
}

export function buildDefaultRoleAssignments(
  playbookId: CollabPlaybookId,
  participantIds: string[],
  locale?: Locale,
): Record<string, CollabRoleAssignment> {
  const playbook = getCollabPlaybook(playbookId, locale)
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

export function extractScenePlaybook(scene?: SceneInfo | null, locale?: Locale): {
  id: CollabPlaybookId | null
  label: string | null
  def: CollabPlaybookDef | null
} {
  const sc = scene?.shared_context
  const rawId = sc && typeof sc.playbook_id === 'string' ? sc.playbook_id.trim() : ''
  const rawLabel = sc && typeof sc.playbook_label === 'string' ? sc.playbook_label.trim() : ''
  const playbooks = getCollabPlaybooks(locale)
  const matched = playbooks.find((p) => p.id === rawId) || null
  if (!matched && !rawLabel) return { id: null, label: null, def: null }
  const zhDefaultLabel = matched ? getCollabPlaybook(matched.id, 'zh-CN').label : ''
  const enDefaultLabel = matched ? getCollabPlaybook(matched.id, 'en-US').label : ''
  const isBuiltInLabel = Boolean(matched && (!rawLabel || rawLabel === zhDefaultLabel || rawLabel === enDefaultLabel))
  return {
    id: matched?.id ?? null,
    label: isBuiltInLabel && matched ? matched.label : (rawLabel || matched?.label || null),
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

export function saveCollabSquadPreset(
  preset: Omit<CollabSquadPreset, 'id' | 'createdAt'>,
  locale?: Locale,
): CollabSquadPreset[] {
  const existing = loadCollabSquadPresets()
  const cleanName = preset.name.trim() || t('collab.playbook.defaultSquadName', undefined, locale)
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
