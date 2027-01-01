import type { Message as ChatMessage } from '../api/chat'
import type { CollabHandoffArtifact, CollabHandoffBundle } from '../api/collabRuns'
import { t, type Locale } from '../i18n'
import type { CollabBubble } from './CollabMessageItem'
import { parseUserMessageAttachments } from './userAttachmentFooter'

/** 剥离思考标签与多余空白，只留人类可读正文 */
function cleanPlainText(raw: string): string {
  return (raw || '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function truncateClip(text: string, maxChars: number): string {
  const cleaned = cleanPlainText(text)
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

export type CouncilBriefScope = 'recent3' | 'latest1' | 'ai_full'

/**
 * 从当前单聊消息提炼适合带入议事厅评审的精炼背景与问题草稿（零 Token）。
 * - scope='recent3'：最近 6 条有效消息（约最近 3 轮），用户 320 字 / 助手 480 字；
 * - scope='latest1'：最新一轮完整方案（最近一组 user + assistant），放宽至 用户 800 字 / 助手 2400 字，防止长方案被截腰。
 */
export function buildChatToCouncilBrief(options: {
  messages: ChatMessage[]
  sessionTitle?: string | null
  currentAgentName?: string | null
  maxTurns?: number
  scope?: 'recent3' | 'latest1'
  locale?: Locale
}): string {
  const { messages, sessionTitle, currentAgentName, maxTurns = 6, scope = 'recent3', locale } = options
  const valid = (messages || []).filter((m) => {
    if (!m || m.ephemeral) return false
    if (m.role !== 'user' && m.role !== 'assistant') return false
    return Boolean(cleanPlainText(m.content || ''))
  })

  if (valid.length === 0) {
    return sessionTitle?.trim()
      ? t('collab.handoff.emptyWithTitle', { title: sessionTitle.trim() }, locale)
      : t('collab.handoff.emptyGeneric', undefined, locale)
  }

  let picked: ChatMessage[]
  if (scope === 'latest1') {
    // 取最后一条 assistant 及其紧邻的前一条 user；若最后一条是 user 则取最后 2 条
    const lastIdx = valid.length - 1
    if (valid[lastIdx].role === 'assistant' && lastIdx > 0 && valid[lastIdx - 1].role === 'user') {
      picked = [valid[lastIdx - 1], valid[lastIdx]]
    } else {
      picked = valid.slice(-2)
    }
  } else {
    picked = valid.slice(-maxTurns)
  }

  const agentLabel = currentAgentName?.trim() || t('collab.handoff.currentPartner', undefined, locale)
  const userCap = scope === 'latest1' ? 800 : 320
  const asstCap = scope === 'latest1' ? 2400 : 480
  const lines = picked.map((m) => {
    const raw = m.role === 'user'
      ? parseUserMessageAttachments(m.content || '').cleanedText || m.content || ''
      : (m.content || '')
    const roleLabel = m.role === 'user' ? t('collab.ui.userName', undefined, locale) : agentLabel
    const cap = m.role === 'user' ? userCap : asstCap
    return t('collab.handoff.bulletLine', { role: roleLabel, text: truncateClip(raw, cap) }, locale)
  })

  const header = sessionTitle?.trim()
    ? t('collab.handoff.headerWithTitle', { title: sessionTitle.trim() }, locale)
    : t('collab.handoff.headerGeneric', undefined, locale)

  const sectionTitle = scope === 'latest1'
    ? t('collab.handoff.sectionLatest1', undefined, locale)
    : t('collab.handoff.sectionRecent3', undefined, locale)

  return [
    header,
    '',
    sectionTitle,
    ...lines,
    '',
    t('collab.handoff.evalHeading', undefined, locale),
    t('collab.handoff.evalQ1', undefined, locale),
    t('collab.handoff.evalQ2', undefined, locale),
  ].join('\n')
}

function formatSupportingArtifactLines(
  artifacts: CollabHandoffArtifact[],
  locale?: Locale,
): string[] {
  const lines: string[] = []
  for (const art of artifacts) {
    const tier =
      art.tier === 'formal_supporting'
        ? t('collab.handoff.autoTierFormal', undefined, locale)
        : t('collab.handoff.autoTierProcess', undefined, locale)
    const summaryClean = cleanPlainText(art.summary || '')
    const summaryPart = summaryClean ? ` — ${truncateClip(summaryClean, 120)}` : ''
    const pathPart = art.path ? ` · \`${art.path}\`` : ''
    lines.push(
      t(
        'collab.handoff.autoArtifactBullet',
        {
          tier,
          name: art.name,
          version: art.version,
          owner: art.owner_name || art.owner_id,
          summaryPart,
          pathPart,
        },
        locale,
      ),
    )
  }
  return lines
}

/**
 * 将自主协作交接包整理为自包含的结构化正文：
 * - 携带 run_id、轮次、主报告名与版本、制品路径；
 * - 直接嵌入主报告完整正文（避免单聊沙箱跨目录读取失败或成果丢失）；
 * - 将独立评审与过程复核按层级单列，明确其仅作依据、不覆盖主报告裁决。
 */
export function buildAutonomousDeliveryContent(
  bundle: CollabHandoffBundle,
  options?: { locale?: Locale; maxPrimaryChars?: number },
): string {
  const locale = options?.locale
  const maxPrimaryChars = options?.maxPrimaryChars ?? 24000
  const lines: string[] = [
    t(
      'collab.handoff.autoSourceRun',
      { runId: bundle.run_id, round: bundle.round_index || 1 },
      locale,
    ),
  ]

  const primary = bundle.primary_artifact
  if (primary) {
    const metaKey =
      primary.latest_version > primary.version
        ? 'collab.handoff.autoPrimaryMetaSuperseded'
        : 'collab.handoff.autoPrimaryMeta'
    lines.push(
      t(
        metaKey,
        {
          name: primary.name,
          version: primary.version,
          owner: primary.owner_name || primary.owner_id,
          latest: primary.latest_version,
        },
        locale,
      ),
    )
    if (primary.path) {
      lines.push(t('collab.handoff.autoArtifactPath', { path: primary.path }, locale))
    }
  }

  const incompleteTasks = Array.isArray(bundle.incomplete_required_tasks)
    ? bundle.incomplete_required_tasks
    : []
  if (bundle.completion_kind === 'partial' || incompleteTasks.length > 0) {
    lines.push(
      '',
      t('collab.handoff.autoPartialHeading', { count: incompleteTasks.length }, locale),
      t('collab.handoff.autoPartialNotice', undefined, locale),
    )
    for (const task of incompleteTasks) {
      lines.push(
        t(
          'collab.handoff.autoPartialTaskLine',
          {
            id: task.id,
            title: task.title,
            owner: task.owner_name || task.owner_id || t('collab.inspector.unclaimed', undefined, locale),
            status: task.status,
          },
          locale,
        ),
      )
    }
  }

  const summary = cleanPlainText(bundle.summary || '')
  if (summary) {
    lines.push('', t('collab.handoff.autoSummaryHeading', undefined, locale), summary)
  }

  if (primary && cleanPlainText(primary.content || '')) {
    const rawPrimary = cleanPlainText(primary.content || '')
    const exceedsCap = rawPrimary.length > maxPrimaryChars
    const bodyText = exceedsCap ? truncateClip(rawPrimary, maxPrimaryChars) : rawPrimary
    lines.push(
      '',
      t(
        'collab.handoff.autoPrimaryBodyHeading',
        { name: primary.name, version: primary.version },
        locale,
      ),
      bodyText,
    )
    if ((primary.truncated || exceedsCap) && primary.path) {
      lines.push('', t('collab.handoff.autoPrimaryTruncatedNote', { path: primary.path }, locale))
    }
  }

  if (bundle.supporting_artifacts && bundle.supporting_artifacts.length > 0) {
    lines.push(
      '',
      t('collab.handoff.autoSupportingHeading', undefined, locale),
      ...formatSupportingArtifactLines(bundle.supporting_artifacts, locale),
    )
  }

  return lines.join('\n')
}

/**
 * 从议事厅拍板的某条角色回复（或自主协作交接包）构造派发给单聊角色的结构化任务书。
 */
export function buildCouncilToChatTaskBrief(options: {
  councilTitle: string
  adoptedAgentName: string
  adoptedContent: string
  extraNote?: string
  autonomousBundle?: CollabHandoffBundle | null
  locale?: Locale
}): string {
  const { locale, autonomousBundle } = options
  const title = options.councilTitle.trim() || t('collab.handoff.defaultCouncilTitle', undefined, locale)
  const source = options.adoptedAgentName.trim() || t('collab.handoff.defaultMember', undefined, locale)
  const body = autonomousBundle
    ? buildAutonomousDeliveryContent(autonomousBundle, { locale })
    : cleanPlainText(options.adoptedContent)
  const note = (options.extraNote || '').trim()

  const parts = [
    t('collab.handoff.taskIntro', { title }, locale),
    '',
    t('collab.handoff.adoptedFrom', { source }, locale),
    body,
  ]

  const isPartialAuto = Boolean(
    autonomousBundle &&
      (autonomousBundle.completion_kind === 'partial' ||
        (autonomousBundle.incomplete_required_tasks?.length ?? 0) > 0),
  )

  if (autonomousBundle) {
    parts.push(
      '',
      t('collab.handoff.defaultReqHeading', undefined, locale),
      isPartialAuto
        ? t('collab.handoff.autoPartialBoundaryReqBody', undefined, locale)
        : t('collab.handoff.autoBoundaryReqBody', undefined, locale),
    )
    if (note) {
      parts.push('', t('collab.handoff.extraNoteHeading', undefined, locale), note)
    }
  } else if (note) {
    parts.push('', t('collab.handoff.extraNoteHeading', undefined, locale), note)
  } else {
    parts.push(
      '',
      t('collab.handoff.defaultReqHeading', undefined, locale),
      t('collab.handoff.defaultReqBody', undefined, locale),
    )
  }

  return parts.join('\n')
}

/**
 * 从议事厅历史气泡（或自主协作交接包）自动整理一份结构化 Markdown 决议纪要草案（ADR / 项目笔记）。
 */
export function buildCouncilDecisionNoteDraft(options: {
  councilTitle: string
  participantNames: string[]
  bubbles: CollabBubble[]
  focusedBubble?: CollabBubble | null
  autonomousBundle?: CollabHandoffBundle | null
  extraNote?: string
  locale?: Locale
}): string {
  const { locale, autonomousBundle } = options
  const extraNote = (options.extraNote || '').trim()
  const title = options.councilTitle.trim() || t('collab.handoff.defaultNoteTitle', undefined, locale)
  const today = new Date().toISOString().slice(0, 10)
  const sep = t('collab.ui.listSep', undefined, locale)
  const participantsText = options.participantNames.length > 0
    ? options.participantNames.join(sep)
    : t('collab.handoff.defaultMember', undefined, locale)

  const meaningful = (options.bubbles || []).filter(
    (b) => b && b.agentId !== '__system__' && !b.isStreaming && Boolean(cleanPlainText(b.content || '')),
  )

  const firstUser = meaningful.find((b) => b.agentId === '__user__')
  const topicSummary = autonomousBundle?.goal?.trim()
    ? truncateClip(autonomousBundle.goal, 480)
    : firstUser
      ? truncateClip(parseUserMessageAttachments(firstUser.content || '').cleanedText || firstUser.content || '', 360)
      : title

  const focused = options.focusedBubble && cleanPlainText(options.focusedBubble.content || '')
    ? options.focusedBubble
    : null

  // 收集各方最新一条代表性发言（用于“各方核心视角”节）
  const latestByAgent = new Map<string, CollabBubble>()
  for (const b of meaningful) {
    if (b.agentId === '__user__' || b.hasError || b.isEmptyReply) continue
    latestByAgent.set(b.agentId, b)
  }

  // 选定最终结论块：优先用户指定聚焦气泡，其次最后一条非并行合流回复，再次最后一条角色发言
  const nonParallelAgents = meaningful.filter(
    (b) => b.agentId !== '__user__' && !b.parallelGroupId && !b.hasError && !b.isEmptyReply,
  )
  const finalBubble = focused
    || nonParallelAgents[nonParallelAgents.length - 1]
    || meaningful.slice().reverse().find((b) => b.agentId !== '__user__' && !b.hasError && !b.isEmptyReply)
    || null

  const lines: string[] = [
    t('collab.handoff.noteHeading', { title }, locale),
    '',
    t('collab.handoff.noteDate', { date: today }, locale),
    t('collab.handoff.noteParticipants', { participants: participantsText }, locale),
    '',
    t('collab.handoff.noteTopicHeading', undefined, locale),
    topicSummary,
    '',
  ]

  if (autonomousBundle) {
    const leadLabel =
      finalBubble?.agentName ||
      autonomousBundle.lead_name ||
      t('collab.handoff.defaultMember', undefined, locale)
    lines.push(
      t('collab.handoff.noteAdoptedHeading', { agentName: leadLabel }, locale),
      buildAutonomousDeliveryContent(autonomousBundle, { locale }),
      '',
    )
  } else if (finalBubble) {
    lines.push(
      t('collab.handoff.noteAdoptedHeading', { agentName: finalBubble.agentName }, locale),
      truncateClip(finalBubble.content || '', 3600),
      '',
    )
  }

  const otherViews = Array.from(latestByAgent.values()).filter(
    (b) => !finalBubble || b.id !== finalBubble.id,
  )
  if (!autonomousBundle && otherViews.length > 0) {
    lines.push(t('collab.handoff.noteOtherViewsHeading', undefined, locale))
    for (const view of otherViews) {
      lines.push(t('collab.handoff.bulletLine', { role: view.agentName, text: truncateClip(view.content || '', 420) }, locale))
    }
    lines.push('')
  }

  lines.push(t('collab.handoff.noteTodoHeading', undefined, locale))
  const partialMissing =
    autonomousBundle &&
    (autonomousBundle.completion_kind === 'partial' ||
      (autonomousBundle.incomplete_required_tasks?.length ?? 0) > 0)
      ? autonomousBundle.incomplete_required_tasks || []
      : []
  if (partialMissing.length > 0) {
    for (const task of partialMissing) {
      lines.push(
        t('collab.handoff.autoPartialTodoItem', { id: task.id, title: task.title }, locale),
      )
    }
  }
  lines.push(t('collab.handoff.noteTodoItem', undefined, locale))

  if (extraNote) {
    lines.push('', t('collab.handoff.noteExtraHeading', undefined, locale), extraNote)
  }

  return lines.join('\n')
}
