import '../styles/characterWorkshop.css'
/**
 * CharacterWorkshop — 角色人设工坊（3 页签正交架构）
 *
 * 3 个正交页签（零重叠、渐进披露）：
 *   1. 档案（profile）   — 融合名片头（头像/姓名/简介 + 可折叠原型/底色/标签）+ 大脑与声线 + 记忆资产直达
 *   2. 灵魂（soul）      — SOUL.md 单一真相源 + 折叠抽屉（名片定位 / 表达短指令 / 语感示范 / 境遇词条 / 出厂基因锁）
 *   3. 能力（capability）— 工具能力档位 + 工作纪律 + 专长技能快览 + 行为准则
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import {
  X,
  Save,
  RotateCcw,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Loader2,
  BookmarkPlus,
  Contact,
  Wrench,
  Lock,
  Unlock,
  BookOpen,
  BookMarked,
  ExternalLink,
  Merge,
  MessageSquareQuote,
  Plus,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react'
import ExternalAgentQuickCreatePanel from './settings/ExternalAgentQuickCreatePanel'
import type { LucideIcon } from 'lucide-react'

import MarkdownEditor from './workshop/MarkdownEditor'
import SaveAsTemplateDialog from './workshop/SaveAsTemplateDialog'
import VoiceSummaryCard from './workshop/VoiceSummaryCard'
import CapabilityTab, { type InitialLessonDraft, type WorkshopToolPresetChoice } from './workshop/CapabilityTab'
import type { MemoryPanelTab } from './MemoryPanel'
import {
  DialogueExample,
  LoreEntry,
  PersonaData,
  composeIdentityMd,
  getGeneEditorFeatureStatus,
  loadAgentPersona,
  loadTemplatePersona,
  parseIdentityMd,
  removeAgentAvatar,
  saveAgentPersona,
  unlockGeneEditorFeature,
  uploadAgentAvatar,
} from '../api/workshop'
import {
  Agent,
  Template,
  applyTemplateAvatarBackend,
  clearAgentSessionModelOverrides,
  createAgentBackend,
  createReflectionLesson,
  fetchTemplates,
  listSessions,
  syncAgentsFromBackend,
  updatePeerImpression,
  CLEAR_SESSION_MODEL_OVERRIDES_EVENT,
} from '../api/chat'
import {
  ActiveModelView,
  ProviderView,
  getActiveModel,
  listProviders,
  setActiveModel,
} from '../api/providers'
import { setAgentToolPreset } from '../api/toolsInventory'
import { API_BASE, appendAuthToken } from '../api/base'
import AgentAvatar from './AgentAvatar'
import { useConfirmDialog, useAlertDialog } from './ConfirmDialog'
import { AGENT_ACTIVE_MODEL_CHANGED_EVENT } from './useChatModelManager'
import { useI18n, type TranslationKey } from '../i18n'

/** 计算模板的真实头像 URL（avatar_url 优先，fallback 到后端默认插槽） */
function templateAvatarSrc(tpl: Template | null | undefined): string | null {
  if (!tpl || tpl.template_id === 'custom') return null
  if (tpl.avatar_url) {
    if (/^(?:data:|https?:|blob:)/i.test(tpl.avatar_url)) return tpl.avatar_url
    return appendAuthToken(`${API_BASE}${tpl.avatar_url}`)
  }
  return appendAuthToken(`${API_BASE}/agents/templates/${tpl.template_id}/avatar`)
}

function resolveToolPresetChoice(meta: {
  tool_preset?: string | null
  tools?: string[] | null
}): { choice: WorkshopToolPresetChoice; customCount?: number } {
  if (meta.tool_preset === 'companion') return { choice: 'companion' }
  if (meta.tool_preset === 'minimal') return { choice: 'minimal' }
  if (Array.isArray(meta.tools)) {
    return { choice: 'custom', customCount: meta.tools.length }
  }
  return { choice: 'full' }
}

// ====== 类型 ======

export type WorkshopMode = 'create' | 'edit'

interface InitialPeerDraft {
  peerId: string
  initialNote: string
}

interface CharacterWorkshopProps {
  open: boolean
  onClose: () => void
  /** 模式：创建新角色 or 编辑已有 */
  mode: WorkshopMode
  /** 编辑模式时必传：角色ID */
  agentId?: string
  /** 独立窗口模式：使用系统窗口 chrome，不再渲染 DOM overlay/拖动浮窗 */
  standalone?: boolean
  /** 侧边栏的 agents 列表（用于创建/更新后刷新） */
  onAgentCreated?: (agentId: string) => void
  onAgentUpdated?: () => void
  /** 可选：跳转到记忆浏览器查看该角色的指定页签（默认 user） */
  onOpenMemoryBrowser?: (agentId: string, tab?: MemoryPanelTab) => void
  /** 可选：跳转到主窗口设置页指定页签（独立 Tauri 窗口通过 IPC 转发给主窗口） */
  onOpenSettings?: (tab: 'skills' | 'tools' | 'aux' | 'acp', agentId: string, auxSubTab?: 'tts') => void
}

// ====== 3 个正交页签定义 ======

type TabId = 'profile' | 'soul' | 'capability'

type WorkshopTab = {
  id: TabId
  labelKey: TranslationKey
  Icon: LucideIcon
}

const TABS: WorkshopTab[] = [
  { id: 'profile',    labelKey: 'workshop.tab.profile', Icon: Contact },
  { id: 'soul',       labelKey: 'workshop.tab.soul', Icon: Sparkles },
  { id: 'capability', labelKey: 'workshop.tab.capability', Icon: Wrench },
]

// ====== 主组件 ======

export default function CharacterWorkshop({
  open,
  onClose,
  mode,
  agentId,
  standalone = false,
  onAgentCreated,
  onAgentUpdated,
  onOpenMemoryBrowser,
  onOpenSettings,
}: CharacterWorkshopProps) {
  const { t } = useI18n()
  const [activeTab, setActiveTab] = useState<TabId>('profile')
  const [geneEditorEnabled, setGeneEditorEnabled] = useState(false)
  const [geneEditorDevRuntime, setGeneEditorDevRuntime] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 人设表单数据
  const [data, setData] = useState<PersonaData>({
    name: '',
    description: '',
    avatar: '🤖',
    prototype: '',
    core: '',
    tags: [],
    response_directive: '',
    dialogue_examples: [],
    discipline_stance: null,
    lore_entries: [],
    identity_md: '',
    soul_md: '',
    personality_md: '',
    genome_md: '',
  })

  // 脏数据追踪
  const [initialData, setInitialData] = useState<PersonaData | null>(null)
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false)

  // per-agent 默认模型（受控，随顶部「保存」统一提交）
  const [providersList, setProvidersList] = useState<ProviderView[]>([])
  const [initialActiveModel, setInitialActiveModel] = useState<ActiveModelView>({ provider_id: '', model: '' })
  const [pendingActiveModel, setPendingActiveModel] = useState<ActiveModelView>({ provider_id: '', model: '' })

  // per-agent 工具能力档位（受控，随顶部「保存」统一提交）
  const [initialToolPreset, setInitialToolPreset] = useState<WorkshopToolPresetChoice>('full')
  const [pendingToolPreset, setPendingToolPreset] = useState<WorkshopToolPresetChoice>('full')
  const [customToolCount, setCustomToolCount] = useState<number | undefined>(undefined)

  // 模板选择（仅 create 模式：双轨分流「自有伙伴」与「外部智能体」）
  const [templates, setTemplates] = useState<Template[]>([])
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null)
  const [step, setStep] = useState<'select' | 'edit'>('select')
  const [createTrack, setCreateTrack] = useState<'persona' | 'external'>('persona')

  const applyTemplatePreview = useCallback((tpl: Template) => {
    setSelectedTemplateId(tpl.template_id)
    setData(prev => ({
      ...prev,
      name: tpl.template_id === 'custom' ? '' : (tpl.name || ''),
      description: tpl.template_id === 'custom' ? '' : (tpl.description || ''),
      avatar: tpl.template_id === 'custom' ? '✨' : (tpl.avatar || '🤖'),
    }))
  }, [])

  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { alert, dialog: alertDialog } = useAlertDialog()

  const [resettingSessions, setResettingSessions] = useState(false)
  const [saveAsTemplateOpen, setSaveAsTemplateOpen] = useState(false)
  const [avatarVer, setAvatarVer] = useState(0)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [panelPosition, setPanelPosition] = useState<{ x: number; y: number } | null>(null)
  // 创建新角色时的可选初始沉淀（置顶行为准则 + 与已有伙伴的初始渊源）
  const [existingAgents, setExistingAgents] = useState<Agent[]>([])
  const [initialLessons, setInitialLessons] = useState<InitialLessonDraft[]>([])
  const [initialPeers, setInitialPeers] = useState<InitialPeerDraft[]>([])

  const handleResetSessionModels = useCallback(async () => {
    if (mode !== 'edit' || !agentId) return
    const ok = await confirm(
      t('workshop.model.resetConfirmTitle'),
      t('workshop.model.resetConfirmDesc'),
      'danger',
      t('workshop.model.resetConfirmBtn'),
    )
    if (!ok) return
    setResettingSessions(true)
    try {
      const res = await clearAgentSessionModelOverrides(agentId)
      window.dispatchEvent(
        new CustomEvent(CLEAR_SESSION_MODEL_OVERRIDES_EVENT, { detail: { agentId } }),
      )
      try { await listSessions() } catch { /* ignore */ }
      await alert(
        res.cleared > 0
          ? t('workshop.model.resetSuccessCount', { count: res.cleared })
          : t('workshop.model.resetNoneNeeded'),
      )
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      await alert(t('workshop.model.resetFailed', { error: msg || '' }))
    } finally {
      setResettingSessions(false)
    }
  }, [mode, agentId, confirm, alert, t])

  // ====== 加载数据 ======

  useEffect(() => {
    if (!open) return
    setActiveTab('profile')
    setGeneEditorEnabled(false)
    setGeneEditorDevRuntime(false)
    setError(null)
    const panelWidth = Math.min(740, Math.max(320, window.innerWidth - 96))
    setPanelPosition({ x: Math.max(10, window.innerWidth - panelWidth - 18), y: 52 })

    void getGeneEditorFeatureStatus()
      .then(status => {
        setGeneEditorEnabled(!!status.enabled)
        setGeneEditorDevRuntime(!!status.dev_runtime)
      })
      .catch(() => {
        setGeneEditorEnabled(false)
        setGeneEditorDevRuntime(false)
      })

    if (mode === 'edit' && agentId) {
      void loadFullPersona(agentId)
    } else if (mode === 'create') {
      setCreateTrack('persona')
      setInitialLessons([])
      setInitialPeers([])
      void loadTemplateList()
      void syncAgentsFromBackend()
        .then(list => setExistingAgents(list || []))
        .catch(() => setExistingAgents([]))
    }
  }, [open, mode, agentId])

  async function loadFullPersona(id: string) {
    setLoading(true)
    try {
      const [persona, listRes, active, metaRes] = await Promise.all([
        loadAgentPersona(id),
        listProviders(),
        getActiveModel('agent', id),
        fetch(`${API_BASE}/agents/${id}`)
          .then(r => (r.ok ? r.json() : {}))
          .catch(() => ({})) as Promise<Record<string, any>>,
      ])
      const rawMeta = (metaRes && typeof metaRes.agent === 'object') ? metaRes.agent : metaRes
      const toolState = resolveToolPresetChoice(rawMeta || {})

      setData(persona)
      setInitialData(JSON.parse(JSON.stringify(persona)))
      setProvidersList(listRes.providers.filter(p => p.enabled !== false))
      setInitialActiveModel(active)
      setPendingActiveModel(active)
      setInitialToolPreset(toolState.choice)
      setPendingToolPreset(toolState.choice)
      setCustomToolCount(toolState.customCount)
      setHasUnsavedChanges(false)
      setStep('edit')
    } catch (err) {
      console.error('加载人设失败:', err)
      setError(t('workshop.loadPersonaFailed'))
    } finally {
      setLoading(false)
    }
  }

  async function loadTemplateList() {
    setLoading(true)
    try {
      const [tpls, listRes] = await Promise.all([fetchTemplates(), listProviders()])
      setTemplates(tpls)
      setProvidersList(listRes.providers.filter(p => p.enabled !== false))
      setInitialActiveModel({ provider_id: '', model: '' })
      setPendingActiveModel({ provider_id: '', model: '' })
      setInitialToolPreset('full')
      setPendingToolPreset('full')
      setCustomToolCount(undefined)
      if (tpls.length > 0) {
        applyTemplatePreview(tpls[0])
      }
      setStep('select')
    } catch (err) {
      console.error('加载模板失败:', err)
    } finally {
      setLoading(false)
    }
  }

  const updateData = useCallback((patch: Partial<PersonaData>) => {
    setData(prev => ({ ...prev, ...patch }))
  }, [])

  // ====== 头像操作 ======

  const handleUploadAvatar = useCallback(async (file: File) => {
    if (mode !== 'edit' || !agentId) return
    if (!file.type.startsWith('image/')) {
      await alert(t('workshop.avatar.invalidFile'))
      return
    }
    setAvatarBusy(true)
    try {
      const { avatar_url } = await uploadAgentAvatar(agentId, file)
      setData(prev => ({ ...prev, avatar_url }))
      setInitialData(prev => prev ? { ...prev, avatar_url } : prev)
      setAvatarVer(v => v + 1)
      onAgentUpdated?.()
    } catch (err) {
      console.error('[Workshop] 头像上传失败:', err)
      await alert(t('workshop.avatar.uploadFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setAvatarBusy(false)
    }
  }, [mode, agentId, alert, onAgentUpdated, t])

  const handleRemoveAvatar = useCallback(async () => {
    if (mode !== 'edit' || !agentId) return
    const ok = await confirm(
      t('workshop.avatar.removeConfirmTitle'),
      t('workshop.avatar.removeConfirmDesc'),
      'warning',
      t('workshop.remove'),
    )
    if (!ok) return
    setAvatarBusy(true)
    try {
      await removeAgentAvatar(agentId)
      setData(prev => ({ ...prev, avatar_url: null }))
      setInitialData(prev => prev ? { ...prev, avatar_url: null } : prev)
      setAvatarVer(v => v + 1)
      onAgentUpdated?.()
    } catch (err) {
      console.error('[Workshop] 头像移除失败:', err)
      await alert(t('workshop.avatar.removeFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setAvatarBusy(false)
    }
  }, [mode, agentId, confirm, alert, onAgentUpdated, t])

  const handleApplyTemplateAvatar = useCallback(async (templateId: string) => {
    if (mode !== 'edit' || !agentId) return
    setAvatarBusy(true)
    try {
      const updated = await applyTemplateAvatarBackend(agentId, templateId)
      const newUrl = updated.avatar_url || `/agents/${agentId}/avatar`
      setData(prev => ({ ...prev, avatar_url: newUrl }))
      setInitialData(prev => prev ? { ...prev, avatar_url: newUrl } : prev)
      setAvatarVer(v => v + 1)
      onAgentUpdated?.()
    } catch (err) {
      console.error('[Workshop] 应用模板头像失败:', err)
      await alert(t('workshop.avatar.applyTemplateFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setAvatarBusy(false)
    }
  }, [mode, agentId, alert, onAgentUpdated, t])

  const ensureTemplatesLoaded = useCallback(async () => {
    if (templates.length > 0) return
    try {
      const tpls = await fetchTemplates()
      setTemplates(tpls)
    } catch (err) {
      console.warn('[Workshop] 拉模板列表失败:', err)
    }
  }, [templates.length])

  // ====== 解锁出厂基因编辑（Decision 3A：页内安静确认，移除 7 连击彩蛋）======

  const handleUnlockGeneEditor = useCallback(async () => {
    if (geneEditorEnabled) return
    if (!geneEditorDevRuntime) {
      await alert(t('workshop.genome.devOnlyAlert'))
      return
    }
    const ok = await confirm(
      t('workshop.genome.unlockConfirmTitle'),
      t('workshop.genome.unlockConfirmDesc'),
      'warning',
      t('workshop.genome.unlockBtn'),
    )
    if (!ok) return
    const status = await unlockGeneEditorFeature()
    setGeneEditorEnabled(!!status.enabled)
    setGeneEditorDevRuntime(!!status.dev_runtime)
  }, [geneEditorEnabled, geneEditorDevRuntime, confirm, alert, t])

  // ====== 脏数据检测 ======

  useEffect(() => {
    if (mode !== 'edit' || !initialData) return
    const dataChanged = JSON.stringify(data) !== JSON.stringify(initialData)
    const modelChanged = (
      pendingActiveModel.provider_id !== initialActiveModel.provider_id ||
      pendingActiveModel.model !== initialActiveModel.model
    )
    const toolPresetChanged = pendingToolPreset !== initialToolPreset
    setHasUnsavedChanges(dataChanged || modelChanged || toolPresetChanged)
  }, [
    data,
    initialData,
    pendingActiveModel,
    initialActiveModel,
    pendingToolPreset,
    initialToolPreset,
    mode,
  ])

  // ====== 保存 ======

  const handleSave = async () => {
    if (!data.name.trim()) return
    if (mode === 'create') {
      await handleCreate()
    } else {
      await handleEditSave()
    }
  }

  async function handleCreate() {
    setSaving(true)
    setError(null)
    try {
      const templateId = selectedTemplateId && selectedTemplateId !== 'custom' ? selectedTemplateId : undefined
      const newAgent = await createAgentBackend(
        data.name.trim(),
        data.description.trim(),
        data.avatar,
        templateId || undefined,
      )

      const skipFiles: string[] = ['PERSONALITY.md']
      if (!data.identity_md) skipFiles.push('IDENTITY.md')
      if (!data.soul_md) skipFiles.push('SOUL.md')
      if (!geneEditorEnabled || !data.genome_md) skipFiles.push('GENOME.md')
      if (!data.lore_entries || data.lore_entries.length === 0) skipFiles.push('LORE.json')

      try {
        await saveAgentPersona(newAgent.id, data, { skipFiles })
      } catch (e) {
        console.error('保存人设文件失败（角色已创建）:', e)
      }

      if (pendingActiveModel.model && pendingActiveModel.provider_id) {
        try {
          await setActiveModel({
            scope: 'agent',
            agent_id: newAgent.id,
            provider_id: pendingActiveModel.provider_id,
            model: pendingActiveModel.model,
          })
        } catch (e) {
          console.error('设置默认模型失败（角色已创建）:', e)
        }
      }

      if (pendingToolPreset === 'companion' || pendingToolPreset === 'minimal') {
        try {
          await setAgentToolPreset(newAgent.id, pendingToolPreset)
        } catch (e) {
          console.error('设置工具档位失败（角色已创建）:', e)
        }
      }

      // 落盘预置的置顶行为准则（非致命，失败不影响新角色创建）
      for (const draft of initialLessons) {
        const trigger = draft.trigger.trim()
        const rule = draft.rule.trim()
        if (trigger.length < 2 || rule.length < 4) continue
        try {
          await createReflectionLesson(
            { category: draft.category, trigger, rule, pinned: true },
            newAgent.id,
          )
        } catch (e) {
          console.warn('写入初始行为准则失败（非致命）:', e)
        }
      }

      // 落盘与已有伙伴的初始渊源（非致命）
      for (const peerDraft of initialPeers) {
        const pid = peerDraft.peerId.trim()
        const note = peerDraft.initialNote.trim()
        if (!pid || !note || pid === newAgent.id) continue
        try {
          await updatePeerImpression(pid, { initial_note: note }, newAgent.id)
        } catch (e) {
          console.warn('写入初始伙伴渊源失败（非致命）:', e)
        }
      }

      onAgentCreated?.(newAgent.id)
      onClose()
    } catch (err: any) {
      console.error('创建角色失败:', err)
      setError(err.message || t('workshop.createFailed'))
    } finally {
      setSaving(false)
    }
  }

  async function handleEditSave() {
    if (!agentId) return
    setError(null)

    const genomeChanged = Boolean(
      geneEditorEnabled &&
      initialData &&
      (data.genome_md || '') !== (initialData.genome_md || ''),
    )

    if (genomeChanged) {
      const ok = await confirm(
        t('workshop.genome.saveConfirmTitle'),
        t('workshop.genome.saveConfirmDesc'),
        'warning',
        t('workshop.genome.saveConfirmBtn'),
      )
      if (!ok) return
    }

    const skipFiles: string[] = []
    if (!genomeChanged) skipFiles.push('GENOME.md')
    // 只有用户主动触发过“合并旧版 PERSONALITY.md”导致其变化时才写回，平时不碰
    const personalityChanged = Boolean(
      initialData && (data.personality_md || '') !== (initialData.personality_md || ''),
    )
    if (!personalityChanged) skipFiles.push('PERSONALITY.md')
    const loreChanged = Boolean(
      initialData && JSON.stringify(data.lore_entries || []) !== JSON.stringify(initialData.lore_entries || []),
    )
    if (!loreChanged) skipFiles.push('LORE.json')

    setSaving(true)
    try {
      await saveAgentPersona(agentId, data, { skipFiles })

      const modelChanged = (
        pendingActiveModel.provider_id !== initialActiveModel.provider_id ||
        pendingActiveModel.model !== initialActiveModel.model
      )
      if (modelChanged) {
        await setActiveModel({
          scope: 'agent',
          agent_id: agentId,
          provider_id: pendingActiveModel.provider_id,
          model: pendingActiveModel.model,
        })
        window.dispatchEvent(new CustomEvent(AGENT_ACTIVE_MODEL_CHANGED_EVENT, {
          detail: { agentId },
        }))
      }

      if (pendingToolPreset !== initialToolPreset && pendingToolPreset !== 'custom') {
        await setAgentToolPreset(agentId, pendingToolPreset === 'full' ? null : pendingToolPreset)
      }

      onAgentUpdated?.()
      onClose()
    } catch (err: any) {
      console.error('保存失败:', err)
      setError(err.message || t('workshop.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  // ====== 模板选择（create Step 1）======

  function handleSelectTemplate(tpl: Template) {
    applyTemplatePreview(tpl)
  }

  function handleConfirmTemplate() {
    if (!selectedTemplateId) return
    setStep('edit')
    if (selectedTemplateId === 'custom') {
      setData(prev => ({
        ...prev,
        prototype: '',
        core: '',
        tags: [],
        response_directive: '',
        dialogue_examples: [],
        discipline_stance: null,
        lore_entries: [],
        identity_md: '',
        soul_md: '',
        personality_md: '',
        genome_md: '',
      }))
      return
    }
    setLoading(true)
    void loadTemplatePersona(selectedTemplateId)
      .then(tplData => {
        setData(prev => ({
          ...prev,
          name: prev.name || tplData.name,
          description: prev.description || tplData.description,
          avatar: prev.avatar || tplData.avatar,
          prototype: tplData.prototype || prev.prototype,
          core: tplData.core || prev.core,
          tags: tplData.tags || prev.tags,
          response_directive: tplData.response_directive || '',
          dialogue_examples: tplData.dialogue_examples || [],
          discipline_stance: null,
          lore_entries: tplData.lore_entries || [],
          identity_md: tplData.identity_md,
          soul_md: tplData.soul_md,
          personality_md: '',
          genome_md: tplData.genome_md,
        }))
      })
      .catch(err => {
        console.warn('[Workshop] 预加载模板内容失败:', err)
      })
      .finally(() => {
        setLoading(false)
      })
  }

  // ====== 跨面板导航辅助 ======

  function jumpToSettings(tab: 'skills' | 'tools' | 'aux' | 'acp', auxSubTab?: 'tts') {
    if (!agentId && tab !== 'acp') return
    const targetAid = agentId || ''
    if (onOpenSettings) {
      onOpenSettings(tab, targetAid, auxSubTab)
      if (!standalone) onClose()
      return
    }
    if (standalone && typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)) {
      void (async () => {
        try {
          const { emitTo } = await import('@tauri-apps/api/event')
          await emitTo('main', 'liuruyan://open-settings', { tab, agentId: targetAid || null, auxSubTab })
          const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
          const mainWin = await WebviewWindow.getByLabel('main')
          if (mainWin) {
            await mainWin.show().catch(() => {})
            await mainWin.setFocus().catch(() => {})
          }
        } catch (err) {
          console.warn('[Workshop] jumpToSettings IPC failed:', err)
        }
      })()
      return
    }
    if (tab === 'acp') {
      window.dispatchEvent(new CustomEvent('liuruyan:open-acp-settings'))
    } else {
      window.dispatchEvent(new CustomEvent('lry:open-settings', {
        detail: { tab, agentId: targetAid, auxSubTab },
      }))
    }
    if (!standalone) onClose()
  }

  function handleJumpToMemoryBrowser(tab: MemoryPanelTab = 'user') {
    if (!agentId) return
    if (onOpenMemoryBrowser) {
      onOpenMemoryBrowser(agentId, tab)
      if (!standalone) onClose()
      return
    }
    if (standalone && typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)) {
      void (async () => {
        try {
          const { emitTo } = await import('@tauri-apps/api/event')
          await emitTo('main', 'liuruyan://open-memory-browser', { agentId, tab })
        } catch (err) {
          console.warn('[Workshop] handleJumpToMemoryBrowser IPC failed:', err)
        }
      })()
      return
    }
    // 纯浏览器独立标签页兜底：打开记忆浏览器路由并带入目标页签
    window.open(
      `/#memory-browser?agentId=${encodeURIComponent(agentId)}&tab=${encodeURIComponent(tab)}`,
      '_blank',
    )
  }

  // ====== 面板拖拽 ======

  function handlePanelDragStart(e: React.MouseEvent<HTMLElement>) {
    const target = e.target as HTMLElement
    if (target.closest('button, input, select, textarea, a')) return
    const startX = e.clientX
    const startY = e.clientY

    if (standalone) {
      function cleanup() {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', cleanup)
      }
      function onMove(moveEvent: MouseEvent) {
        if (Math.abs(moveEvent.clientX - startX) <= 2 && Math.abs(moveEvent.clientY - startY) <= 2) return
        cleanup()
        moveEvent.preventDefault()
        void import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
          .catch(() => {})
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', cleanup)
      return
    }

    const startPos = panelPosition || { x: Math.max(10, window.innerWidth - 758), y: 52 }
    const panel = target.closest('.workshop-panel') as HTMLElement | null
    const panelWidth = panel?.offsetWidth || 740
    const panelHeight = panel?.offsetHeight || Math.min(window.innerHeight - 70, 760)

    function onMove(moveEvent: MouseEvent) {
      const nextX = Math.min(
        Math.max(10, startPos.x + moveEvent.clientX - startX),
        Math.max(10, window.innerWidth - panelWidth - 10),
      )
      const nextY = Math.min(
        Math.max(10, startPos.y + moveEvent.clientY - startY),
        Math.max(10, window.innerHeight - panelHeight - 10),
      )
      setPanelPosition({ x: nextX, y: nextY })
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    e.preventDefault()
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  if (!open) return null

  const title = mode === 'create'
    ? (step === 'select'
      ? t('workshop.title.create')
      : t('workshop.title.createNamed', { name: data.name || t('workshop.title.defaultNewName') }))
    : t('workshop.title.edit', { name: data.name || t('workshop.title.defaultEditName') })

  return (
    <div className={standalone ? 'workshop-window-root' : 'workshop-overlay'}>
      <div
        className={`workshop-panel ${standalone ? 'standalone' : ''}`}
        style={!standalone && panelPosition ? { left: panelPosition.x, top: panelPosition.y } : undefined}
      >
        {/* === Header === */}
        <header className="workshop-header" onMouseDown={handlePanelDragStart}>
          <div className="workshop-header-left">
            {mode === 'create' && step === 'edit' && (
              <button className="workshop-back-btn" onClick={() => setStep('select')} type="button">
                {t('workshop.backToTemplates')}
              </button>
            )}
            <h2 className="workshop-title">{title}</h2>
            {mode === 'edit' && <span className="workshop-mode-badge">{t('workshop.badge.edit')}</span>}
            {mode === 'create' && step === 'edit' && <span className="workshop-mode-badge create">{t('workshop.badge.create')}</span>}
          </div>
          <div className="workshop-header-right" data-tauri-drag-region={false}>
            {mode === 'edit' && agentId && (
              <button
                className="btn-save-as-template"
                onClick={() => setSaveAsTemplateOpen(true)}
                disabled={saving || hasUnsavedChanges}
                title={hasUnsavedChanges ? t('workshop.saveAsTpl.unsavedTitle') : t('workshop.saveAsTpl.title')}
                type="button"
              >
                <BookmarkPlus size={15} />
                {t('workshop.saveAsTpl.btn')}
              </button>
            )}
            {!(mode === 'create' && step === 'select' && createTrack === 'external') && (
              <button
                className={`btn-save ${saving ? 'saving' : ''} ${!hasUnsavedChanges && mode === 'edit' ? 'disabled' : ''}`}
                onClick={handleSave}
                disabled={
                  saving ||
                  !data.name.trim() ||
                  (mode === 'create' && step === 'select') ||
                  (mode === 'create' && !selectedTemplateId && step === 'edit') ||
                  (mode === 'edit' && !hasUnsavedChanges)
                }
                type="button"
              >
                {saving ? t('workshop.saving') : (
                  <>
                    <Save size={15} />
                    {mode === 'create' ? t('workshop.btn.create') : t('workshop.btn.save')}
                  </>
                )}
              </button>
            )}
            <button className="btn-close-workshop" onClick={onClose} type="button" title={t('workshop.closeTitle')}>
              <X size={18} />
            </button>
          </div>
        </header>

        {/* === Body === */}
        <div className="workshop-body">
          {/* Step 1: 双轨入口（create 模式：自有伙伴 vs 外部智能体） */}
          {mode === 'create' && step === 'select' && (
            <div className="workshop-step-select">
              <div className="ws-create-track-bar" role="tablist" aria-label={t('workshop.createTrack.ariaLabel')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTrack === 'persona'}
                  className={`ws-create-track-btn ${createTrack === 'persona' ? 'is-active' : ''}`}
                  onClick={() => setCreateTrack('persona')}
                >
                  <Sparkles size={14} />
                  <span className="ws-create-track-text">
                    <strong>{t('workshop.createTrack.personaTitle')}</strong>
                    <small>{t('workshop.createTrack.personaDesc')}</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTrack === 'external'}
                  className={`ws-create-track-btn ${createTrack === 'external' ? 'is-active' : ''}`}
                  onClick={() => setCreateTrack('external')}
                >
                  <Terminal size={14} />
                  <span className="ws-create-track-text">
                    <strong>{t('workshop.createTrack.externalTitle')}</strong>
                    <small>{t('workshop.createTrack.externalDesc')}</small>
                  </span>
                </button>
              </div>

              {createTrack === 'external' ? (
                <ExternalAgentQuickCreatePanel
                  onCreated={(role) => {
                    onAgentCreated?.(role.id)
                    onClose()
                  }}
                  onOpenAdvancedSettings={() => jumpToSettings('acp')}
                />
              ) : loading ? (
                <div className="workshop-loading">{t('workshop.loadingTemplates')}</div>
              ) : (
                <>
                  <div className="workshop-step-intro">
                    <h3 className="workshop-step-title">{t('workshop.step1.title')}</h3>
                    <p className="workshop-step-hint">{t('workshop.step1.hint')}</p>
                  </div>
                  <div className="workshop-template-grid">
                    {templates.map(tpl => {
                      const avatarSrc = templateAvatarSrc(tpl)
                      const isSelected = selectedTemplateId === tpl.template_id
                      return (
                        <button
                          key={tpl.template_id}
                          className={`ws-tpl-card ${isSelected ? 'selected' : ''}`}
                          onClick={() => handleSelectTemplate(tpl)}
                          title={tpl.description || tpl.name}
                          type="button"
                        >
                          <span className="ws-tpl-avatar">
                            <AgentAvatar
                              name={tpl.name}
                              src={avatarSrc}
                              imageClassName="ws-tpl-avatar-img"
                              plainClassName="ws-tpl-avatar-emoji"
                            />
                          </span>
                          <span className="ws-tpl-name">{tpl.name || tpl.template_id}</span>
                        </button>
                      )
                    })}
                    <button
                      className={`ws-tpl-card custom ${selectedTemplateId === 'custom' ? 'selected' : ''}`}
                      onClick={() => handleSelectTemplate({ template_id: 'custom', name: '', avatar: '✨', prototype: '自由创作' } as Template)}
                      type="button"
                    >
                      <span className="ws-tpl-avatar">
                        <span className="ws-tpl-avatar-emoji ws-tpl-avatar-custom">
                          <Sparkles size={28} strokeWidth={1.5} />
                        </span>
                      </span>
                      <span className="ws-tpl-name">{t('workshop.step1.customTemplate')}</span>
                    </button>
                  </div>
                  <div className="workshop-template-confirm">
                    {selectedTemplateId && (() => {
                      const sel = selectedTemplateId === 'custom'
                        ? { name: t('workshop.step1.customAgentName') }
                        : templates.find(tplItem => tplItem.template_id === selectedTemplateId)
                      return (
                        <>
                          <span className="workshop-template-selected-label">
                            {t('workshop.step1.selectedPrefix')}<strong>{sel?.name || ''}</strong>
                          </span>
                          <button className="btn-primary" onClick={handleConfirmTemplate} type="button">
                            {t('workshop.step1.startCreate')}
                            <ChevronRight size={16} />
                          </button>
                        </>
                      )
                    })()}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Step 2 / Edit Mode: 4 页签正交编辑区 */}
          {(mode === 'edit' || (mode === 'create' && step === 'edit')) && (
            <>
              <nav className="workshop-tabs workshop-tabs--four">
                {TABS.map(tab => (
                  <button
                    key={tab.id}
                    className={`workshop-tab ${activeTab === tab.id ? 'active' : ''}`}
                    onClick={() => setActiveTab(tab.id)}
                    type="button"
                  >
                    <tab.Icon size={14} className="workshop-tab-icon" />
                    <span>{t(tab.labelKey)}</span>
                  </button>
                ))}
              </nav>

              <div className="workshop-content">
                {error && (
                  <div className="workshop-error-banner" onClick={() => setError(null)}>
                    {t('workshop.errorDismiss', { error })}
                  </div>
                )}
                {loading ? (
                  <div className="workshop-loading">{t('workshop.loadingData')}</div>
                ) : renderTabContent()}
              </div>
            </>
          )}
        </div>
      </div>

      {confirmDialog}
      {alertDialog}
      {mode === 'edit' && agentId && (
        <SaveAsTemplateDialog
          open={saveAsTemplateOpen}
          onClose={() => setSaveAsTemplateOpen(false)}
          agentId={agentId}
          agentName={data.name}
          onSaved={async (tmpl) => {
            try { await alert(t('workshop.saveAsTpl.savedAlert', { name: tmpl.name || tmpl.template_id || '' })) } catch {}
            onAgentUpdated?.()
          }}
        />
      )}
    </div>
  )

  // ====== Tab 渲染器 ======

  function renderTabContent() {
    switch (activeTab) {
      case 'profile': {
        let resolvedAvatarUrl: string | null = null
        if (mode === 'edit' && data.avatar_url) {
          if (/^(?:data:|https?:|blob:)/i.test(data.avatar_url)) {
            resolvedAvatarUrl = data.avatar_url
          } else {
            const sep = data.avatar_url.includes('?') ? '&' : '?'
            resolvedAvatarUrl = appendAuthToken(`${API_BASE}${data.avatar_url}${sep}vv=${avatarVer}`)
          }
        } else if (mode === 'create' && selectedTemplateId && selectedTemplateId !== 'custom') {
          resolvedAvatarUrl = templateAvatarSrc(templates.find(t => t.template_id === selectedTemplateId))
        }
        return (
          <ProfileTab
            data={data}
            onChange={updateData}
            avatarUrl={resolvedAvatarUrl}
            mode={mode}
            agentId={agentId}
            providers={providersList}
            activeModel={pendingActiveModel}
            onActiveModelChange={setPendingActiveModel}
            onResetSessionModels={mode === 'edit' && agentId ? handleResetSessionModels : undefined}
            resettingSessionModels={resettingSessions}
            templates={templates}
            avatarBusy={avatarBusy}
            onUploadAvatar={mode === 'edit' && agentId ? handleUploadAvatar : undefined}
            onRemoveAvatar={mode === 'edit' && agentId && data.avatar_url ? handleRemoveAvatar : undefined}
            onApplyTemplateAvatar={mode === 'edit' && agentId ? handleApplyTemplateAvatar : undefined}
            onEnsureTemplatesLoaded={mode === 'edit' ? ensureTemplatesLoaded : undefined}
            onOpenMemoryBrowser={mode === 'edit' && agentId ? handleJumpToMemoryBrowser : undefined}
            onOpenGlobalVoiceSettings={mode === 'edit' && agentId ? () => jumpToSettings('aux', 'tts') : undefined}
            existingAgents={mode === 'create' ? existingAgents : undefined}
            initialPeers={mode === 'create' ? initialPeers : undefined}
            onInitialPeersChange={mode === 'create' ? setInitialPeers : undefined}
          />
        )
      }

      case 'soul':
        return (
          <SoulTab
            value={data.soul_md || ''}
            identityMd={data.identity_md || ''}
            legacyPersonality={data.personality_md || ''}
            responseDirective={data.response_directive || ''}
            dialogueExamples={data.dialogue_examples || []}
            loreEntries={data.lore_entries || []}
            genomeMd={data.genome_md || ''}
            geneEditorEnabled={geneEditorEnabled}
            geneEditorDevRuntime={geneEditorDevRuntime}
            agentName={data.name}
            onChange={v => updateData({ soul_md: v })}
            onIdentityMdChange={v => updateData({ identity_md: v })}
            onResponseDirectiveChange={v => updateData({ response_directive: v })}
            onDialogueExamplesChange={v => updateData({ dialogue_examples: v })}
            onLoreEntriesChange={v => updateData({ lore_entries: v })}
            onGenomeChange={v => updateData({ genome_md: v })}
            onRequestUnlockGenome={handleUnlockGeneEditor}
            onMergeLegacyPersonality={() => {
              const legacy = (data.personality_md || '').trim()
              if (!legacy) return
              const current = (data.soul_md || '').trim()
              const merged = current
                ? `${current}\n\n---\n\n${legacy}\n`
                : `${legacy}\n`
              updateData({ soul_md: merged, personality_md: '' })
            }}
          />
        )

      case 'capability':
        return (
          <CapabilityTab
            mode={mode}
            agentId={agentId}
            toolPresetChoice={pendingToolPreset}
            customToolCount={customToolCount}
            disciplineStance={data.discipline_stance ?? null}
            initialLessons={mode === 'create' ? initialLessons : undefined}
            onInitialLessonsChange={mode === 'create' ? setInitialLessons : undefined}
            onToolPresetChange={choice => setPendingToolPreset(choice)}
            onDisciplineStanceChange={stance => {
              setData(prev => ({ ...prev, discipline_stance: stance }))
              setInitialData(prev => (prev ? { ...prev, discipline_stance: stance } : prev))
            }}
            onOpenSkillPanel={mode === 'edit' && agentId ? () => jumpToSettings('skills') : undefined}
            onOpenToolsInventory={mode === 'edit' && agentId ? () => jumpToSettings('tools') : undefined}
            onOpenReflectionsBrowser={mode === 'edit' && agentId ? () => handleJumpToMemoryBrowser('reflections') : undefined}
          />
        )

      default:
        return null
    }
  }
}

// ====== 子组件：档案 Tab（融合身份头 + 大脑与声线 + 记忆资产直达）======

function ProfileTab({
  data,
  onChange,
  avatarUrl,
  mode,
  agentId,
  providers,
  activeModel,
  onActiveModelChange,
  onResetSessionModels,
  resettingSessionModels,
  templates,
  avatarBusy,
  onUploadAvatar,
  onRemoveAvatar,
  onApplyTemplateAvatar,
  onEnsureTemplatesLoaded,
  onOpenMemoryBrowser,
  onOpenGlobalVoiceSettings,
  existingAgents = [],
  initialPeers = [],
  onInitialPeersChange,
}: {
  data: PersonaData
  onChange: (p: Partial<PersonaData>) => void
  avatarUrl?: string | null
  mode: WorkshopMode
  agentId?: string
  providers: ProviderView[]
  activeModel: ActiveModelView
  onActiveModelChange: (v: ActiveModelView) => void
  onResetSessionModels?: () => Promise<void> | void
  resettingSessionModels?: boolean
  templates: Template[]
  avatarBusy: boolean
  onUploadAvatar?: (file: File) => Promise<void> | void
  onRemoveAvatar?: () => Promise<void> | void
  onApplyTemplateAvatar?: (templateId: string) => Promise<void> | void
  onEnsureTemplatesLoaded?: () => Promise<void> | void
  onOpenMemoryBrowser?: (tab?: MemoryPanelTab) => void
  onOpenGlobalVoiceSettings?: () => void
  existingAgents?: Agent[]
  initialPeers?: InitialPeerDraft[]
  onInitialPeersChange?: (next: InitialPeerDraft[]) => void
}) {
  const { t } = useI18n()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [tplPickerOpen, setTplPickerOpen] = useState(false)
  const [dragHover, setDragHover] = useState(false)
  const [newTagInput, setNewTagInput] = useState('')
  const [metaAttrsOpen, setMetaAttrsOpen] = useState(false)
  const [peerSeedsOpen, setPeerSeedsOpen] = useState(false)

  const canUpload = !!onUploadAvatar
  const canApplyTpl = !!onApplyTemplateAvatar
  const showCreateAvatarLinks = mode === 'create' && canApplyTpl

  const parsedIdentity = parseIdentityMd(data.identity_md || '')

  function handleNameChange(nextName: string) {
    onChange({
      name: nextName,
      identity_md: composeIdentityMd(nextName, parsedIdentity),
    })
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (file && onUploadAvatar) void onUploadAvatar(file)
    e.target.value = ''
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault()
    setDragHover(false)
    if (!canUpload) return
    const file = e.dataTransfer.files?.[0]
    if (file && onUploadAvatar) void onUploadAvatar(file)
  }

  const tags = data.tags || []
  const hasMetaSummary = Boolean((data.prototype || '').trim() || (data.core || '').trim() || tags.length > 0)

  return (
    <div className="tab-basic tab-profile">
      {/* === 1. 融合身份头卡（头像 + 姓名 + 简介 + 轻量元数据胶囊）=== */}
      <div className="ws-hero-card">
        <div className="ws-hero-main">
          <div className="ws-avatar-wrap ws-avatar-wrap--compact">
            <div
              className={`ws-avatar-display ws-avatar-display--compact ${dragHover ? 'drag-hover' : ''} ${canUpload ? 'can-upload' : ''}`}
              onClick={canUpload ? () => fileInputRef.current?.click() : undefined}
              onDragOver={e => {
                if (!canUpload) return
                e.preventDefault()
                setDragHover(true)
              }}
              onDragLeave={() => setDragHover(false)}
              onDrop={handleDrop}
              title={canUpload
                ? t('workshop.avatar.uploadTitle')
                : (mode === 'create' ? t('workshop.avatar.createHintTitle') : undefined)}
            >
              <AgentAvatar
                name={data.name}
                src={avatarUrl || null}
                imageClassName="ws-avatar-display-img"
                plainClassName="ws-avatar-display-initial"
              />
              {canUpload && (
                <div className={`ws-avatar-overlay ${avatarBusy ? 'busy' : ''}`}>
                  {avatarBusy ? <Loader2 size={16} className="spin" /> : <span>{t('workshop.avatar.change')}</span>}
                </div>
              )}
            </div>
            {canUpload && onRemoveAvatar && data.avatar_url && (
              <button
                type="button"
                className="ws-avatar-remove"
                onClick={e => { e.stopPropagation(); void onRemoveAvatar() }}
                disabled={avatarBusy}
                title={t('workshop.avatar.removeTitle')}
                aria-label={t('workshop.avatar.removeAria')}
              >
                <X size={11} strokeWidth={2.5} />
              </button>
            )}
          </div>

          <div className="ws-hero-fields">
            <div className="ws-hero-name-row">
              <input
                className="form-input ws-hero-name-input"
                type="text"
                value={data.name}
                onChange={e => handleNameChange(e.target.value)}
                placeholder={t('workshop.profile.namePlaceholder')}
                aria-label={t('workshop.profile.nameAria')}
                autoFocus
              />
              {showCreateAvatarLinks && (
                <button
                  type="button"
                  className="ws-link-btn ws-hero-tpl-btn"
                  onClick={() => {
                    setTplPickerOpen(s => !s)
                    if (!tplPickerOpen) void onEnsureTemplatesLoaded?.()
                  }}
                >
                  {t('workshop.profile.pickTemplateAvatar')}
                </button>
              )}
            </div>
            <input
              className="form-input ws-hero-desc-input"
              type="text"
              value={data.description}
              onChange={e => onChange({ description: e.target.value })}
              placeholder={t('workshop.profile.descPlaceholder')}
              aria-label={t('workshop.profile.descAria')}
            />
            {canUpload && !data.avatar_url && (
              <p className="ws-identity-hint">{t('workshop.profile.avatarUploadHint')}</p>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleFileSelect}
          />
        </div>

        {showCreateAvatarLinks && tplPickerOpen && (
          <div className="ws-avatar-tpl-picker inline">
            {templates.length === 0 ? (
              <div className="ws-avatar-tpl-empty">{t('workshop.profile.loadingTemplates')}</div>
            ) : (
              <div className="ws-avatar-tpl-grid">
                {templates
                  .filter(tplItem => tplItem.template_id !== 'custom')
                  .map(tpl => {
                    const src = templateAvatarSrc(tpl)
                    return (
                      <button
                        key={tpl.template_id}
                        type="button"
                        className="ws-avatar-tpl-item"
                        onClick={() => {
                          void onApplyTemplateAvatar?.(tpl.template_id)
                          setTplPickerOpen(false)
                        }}
                        disabled={avatarBusy}
                        title={tpl.name}
                      >
                        <AgentAvatar
                          name={tpl.name}
                          src={src}
                          imageClassName="ws-avatar-tpl-img"
                          plainClassName="ws-avatar-tpl-initial"
                        />
                      </button>
                    )
                  })}
              </div>
            )}
          </div>
        )}

        {/* 角色原型 / 核心底色 / 标签：平时收成轻量摘要条，点击展开编辑 */}
        <div className="ws-hero-meta-bar">
          <div className="ws-hero-meta-pills">
            {(data.prototype || '').trim() && (
              <span className="ws-meta-pill is-primary">{data.prototype}</span>
            )}
            {(data.core || '').trim() && (
              <span className="ws-meta-pill" title={t('workshop.profile.coreLabel')}>{data.core}</span>
            )}
            {tags.map((tag, i) => (
              <span key={i} className="ws-meta-pill is-tag">#{tag}</span>
            ))}
            {!hasMetaSummary && (
              <span className="ws-hero-meta-empty">{t('workshop.profile.metaEmpty')}</span>
            )}
          </div>
          <button
            type="button"
            className="ws-link-btn ws-hero-meta-toggle"
            onClick={() => setMetaAttrsOpen(v => !v)}
          >
            <span>
              {metaAttrsOpen
                ? t('workshop.profile.collapseAttrs')
                : (hasMetaSummary ? t('workshop.profile.editAttrs') : t('workshop.profile.addAttrs'))}
            </span>
            {metaAttrsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>

        {metaAttrsOpen && (
          <div className="ws-hero-meta-editor">
            <div className="ws-profile-grid-2">
              <div className="form-group">
                <label className="form-label">{t('workshop.profile.coreLabel')}</label>
                <input
                  className="form-input"
                  type="text"
                  value={data.core || ''}
                  onChange={e => onChange({ core: e.target.value })}
                  placeholder={t('workshop.profile.corePlaceholder')}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t('workshop.profile.prototypeLabel')}</label>
                <input
                  className="form-input"
                  type="text"
                  value={data.prototype || ''}
                  onChange={e => onChange({ prototype: e.target.value })}
                  placeholder={t('workshop.profile.prototypePlaceholder')}
                />
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">{t('workshop.profile.tagsLabel')}</label>
              <div className="tag-list-editor">
                {tags.map((tag, i) => (
                  <span key={i} className="tag-chip">
                    #{tag}
                    <button
                      className="tag-remove"
                      onClick={() => onChange({ tags: tags.filter((_, j) => j !== i) })}
                      type="button"
                    >×</button>
                  </span>
                ))}
                <input
                  className="tag-input"
                  type="text"
                  value={newTagInput}
                  onChange={e => setNewTagInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && newTagInput.trim()) {
                      e.preventDefault()
                      onChange({ tags: [...tags, newTagInput.trim()] })
                      setNewTagInput('')
                    }
                  }}
                  placeholder={t('workshop.profile.tagPlaceholder')}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* === 2. 大脑与声线（高频运行配置，稳居首屏黄金位）=== */}
      <div className="ws-runtime-stack">
        {providers.length > 0 && (
          <div className="ws-runtime-card">
            <AgentModelSelector
              providers={providers}
              value={activeModel}
              onChange={onActiveModelChange}
              onResetSessionModels={onResetSessionModels}
              resetting={!!resettingSessionModels}
            />
          </div>
        )}

        <VoiceSummaryCard
          mode={mode}
          agentId={agentId}
          agentName={data.name}
          onOpenGlobalSettings={onOpenGlobalVoiceSettings}
        />
      </div>

      {/* === 4. 记忆资产直达（编辑态） / 初始伙伴渊源（新建态折叠可选）=== */}
      {mode === 'edit' && onOpenMemoryBrowser && (
        <div className="ws-user-memory-bridge">
          <div className="ws-user-memory-bridge-left">
            <BookOpen size={14} className="ws-voice-card-icon" />
            <span>{t('workshop.profile.memoryBridgeTitle')}</span>
          </div>
          <div className="ws-memory-bridge-links">
            <button type="button" className="ws-link-btn" onClick={() => onOpenMemoryBrowser('user')}>
              <span>{t('workshop.profile.memoryUser')}</span>
              <ExternalLink size={10} />
            </button>
            <button type="button" className="ws-link-btn" onClick={() => onOpenMemoryBrowser('peers')}>
              <span>{t('workshop.profile.memoryPeers')}</span>
              <ExternalLink size={10} />
            </button>
            <button type="button" className="ws-link-btn" onClick={() => onOpenMemoryBrowser('reflections')}>
              <span>{t('workshop.profile.memoryReflections')}</span>
              <ExternalLink size={10} />
            </button>
          </div>
        </div>
      )}

      {mode === 'create' && existingAgents.length > 0 && onInitialPeersChange && (
        <div className="ws-peer-seed-card">
          <div className="ws-peer-seed-head">
            <div className="ws-user-memory-bridge-left">
              <BookOpen size={14} className="ws-voice-card-icon" />
              <span>{t('workshop.profile.peerSeedTitle')}</span>
            </div>
            <button
              type="button"
              className="ws-link-btn"
              onClick={() => setPeerSeedsOpen(v => !v)}
            >
              <span>
                {peerSeedsOpen
                  ? t('workshop.collapse')
                  : (initialPeers.length > 0
                    ? t('workshop.profile.peerSeedCount', { count: initialPeers.length })
                    : t('workshop.profile.peerSeedExpand'))}
              </span>
              {peerSeedsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          </div>
          {peerSeedsOpen && (
            <div className="ws-seed-box" style={{ marginTop: 8 }}>
              <p className="ws-cap-desc" style={{ margin: 0 }}>
                {t('workshop.profile.peerSeedDesc')}
              </p>
              {initialPeers.map((row, idx) => (
                <div key={idx} className="ws-seed-row-top">
                  <select
                    className="ws-seed-select"
                    value={row.peerId}
                    onChange={e => {
                      const next = initialPeers.map((it, i) =>
                        i === idx ? { ...it, peerId: e.target.value } : it,
                      )
                      onInitialPeersChange(next)
                    }}
                  >
                    {existingAgents.map(ag => (
                      <option key={ag.id} value={ag.id}>{ag.name}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="ws-seed-input"
                    value={row.initialNote}
                    maxLength={120}
                    placeholder={t('workshop.profile.peerSeedPlaceholder')}
                    onChange={e => {
                      const next = initialPeers.map((it, i) =>
                        i === idx ? { ...it, initialNote: e.target.value } : it,
                      )
                      onInitialPeersChange(next)
                    }}
                  />
                  <button
                    type="button"
                    className="ws-seed-del"
                    title={t('workshop.remove')}
                    onClick={() => onInitialPeersChange(initialPeers.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {initialPeers.length < Math.min(3, existingAgents.length) && (
                <button
                  type="button"
                  className="ws-seed-add-btn"
                  onClick={() => {
                    const used = new Set(initialPeers.map(p => p.peerId))
                    const nextAgent = existingAgents.find(a => !used.has(a.id)) || existingAgents[0]
                    if (!nextAgent) return
                    onInitialPeersChange([...initialPeers, { peerId: nextAgent.id, initialNote: '' }])
                  }}
                >
                  <Plus size={12} />
                  <span>{t('workshop.profile.addPeerSeed')}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ====== 子组件：角色默认模型选择（受控，per-agent model routing）======

export function AgentModelSelector({
  providers,
  value,
  onChange,
  onResetSessionModels,
  resetting,
}: {
  providers: ProviderView[]
  value: ActiveModelView
  onChange: (v: ActiveModelView) => void
  onResetSessionModels?: () => Promise<void> | void
  resetting?: boolean
}) {
  const { t } = useI18n()
  const currentValue = value.model
    ? `${value.provider_id}::${value.model}`
    : ''
  const isMissingSelection = Boolean(value.model) && !providers.some(
    p => p.models.some(m => `${p.id}::${m.id}` === currentValue),
  )

  function handleChange(v: string) {
    if (!v) {
      onChange({ provider_id: '', model: '' })
      return
    }
    const sep = v.indexOf('::')
    onChange({
      provider_id: v.slice(0, sep),
      model: v.slice(sep + 2),
    })
  }

  return (
    <div className="form-group">
      <label className="form-label">
        {t('workshop.model.label')}
        <span className="form-label-hint">{t('workshop.model.labelHint')}</span>
      </label>
      <div className="workshop-model-row">
        <select
          className="form-input workshop-model-select"
          value={currentValue}
          onChange={e => handleChange(e.target.value)}
        >
          <option value="">{t('workshop.model.useGlobalDefault')}</option>
          {isMissingSelection && (
            <option value={currentValue}>
              {t('workshop.model.missingOption', { model: value.model || '' })}
            </option>
          )}
          {providers.map(p => (
            <optgroup key={p.id} label={p.name || p.id}>
              {p.models.map(m => (
                <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                  {m.name || m.id}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {onResetSessionModels && (
          <button
            type="button"
            className="workshop-model-reset-btn"
            onClick={() => { void onResetSessionModels() }}
            disabled={resetting}
            title={t('workshop.model.resetBtnTitle')}
          >
            {resetting ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />}
            <span>{t('workshop.model.resetBtn')}</span>
          </button>
        )}
      </div>
    </div>
  )
}

// ====== 子组件：灵魂 Tab（SOUL.md 单一真相源 + 表达短指令 + 语感示范 + 境遇词条）======

function LoreEntryCard({
  entry,
  onChange,
  onRemove,
}: {
  entry: LoreEntry
  onChange: (patch: Partial<LoreEntry>) => void
  onRemove: () => void
}) {
  const { t, locale } = useI18n()
  const triggerSep = locale === 'en-US' ? ', ' : '、'
  // 单独维护逗号/顿号分隔字符串，避免输入中文顿号时被实时 split 吞掉光标
  const [triggersText, setTriggersText] = useState(() => (entry.triggers || []).join(triggerSep))

  useEffect(() => {
    setTriggersText((entry.triggers || []).join(triggerSep))
  }, [entry.id, triggerSep])

  function commitTriggers(raw: string) {
    const parsed = raw
      .split(/[,，、;\n]+/)
      .map(s => s.trim())
      .filter(Boolean)
    onChange({ triggers: parsed })
  }

  return (
    <div className={`ws-lore-card ${entry.enabled ? '' : 'disabled'}`}>
      <div className="ws-lore-head">
        <input
          className="form-input ws-lore-name-input"
          type="text"
          value={entry.name}
          onChange={e => onChange({ name: e.target.value })}
          placeholder={t('workshop.lore.namePlaceholder')}
        />
        <div className="ws-lore-head-actions">
          <button
            type="button"
            className={`ws-lore-enable-pill ${entry.enabled ? 'on' : ''}`}
            onClick={() => onChange({ enabled: !entry.enabled })}
            title={entry.enabled ? t('workshop.lore.pauseTitle') : t('workshop.lore.enableTitle')}
          >
            {entry.enabled ? t('workshop.enabled') : t('workshop.disabled')}
          </button>
          <button
            type="button"
            className="ws-example-remove"
            onClick={onRemove}
            title={t('workshop.lore.deleteTitle')}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      <div className="ws-lore-field">
        <span className="ws-lore-label">{t('workshop.lore.triggersLabel')}</span>
        <input
          className="form-input ws-example-input"
          type="text"
          value={triggersText}
          onChange={e => {
            setTriggersText(e.target.value)
            commitTriggers(e.target.value)
          }}
          onBlur={e => commitTriggers(e.target.value)}
          placeholder={t('workshop.lore.triggersPlaceholder')}
        />
      </div>

      <div className="ws-lore-field">
        <span className="ws-lore-label">{t('workshop.lore.contentLabel')}</span>
        <textarea
          className="form-input ws-example-textarea"
          rows={2}
          value={entry.content}
          onChange={e => onChange({ content: e.target.value })}
          placeholder={t('workshop.lore.contentPlaceholder')}
        />
      </div>
    </div>
  )
}

function SoulTab({
  value,
  identityMd,
  legacyPersonality,
  responseDirective,
  dialogueExamples,
  loreEntries,
  genomeMd,
  geneEditorEnabled,
  geneEditorDevRuntime,
  agentName,
  onChange,
  onIdentityMdChange,
  onResponseDirectiveChange,
  onDialogueExamplesChange,
  onLoreEntriesChange,
  onGenomeChange,
  onRequestUnlockGenome,
  onMergeLegacyPersonality,
}: {
  value: string
  identityMd: string
  legacyPersonality: string
  responseDirective: string
  dialogueExamples: DialogueExample[]
  loreEntries: LoreEntry[]
  genomeMd: string
  geneEditorEnabled: boolean
  geneEditorDevRuntime: boolean
  agentName?: string
  onChange: (v: string) => void
  onIdentityMdChange: (v: string) => void
  onResponseDirectiveChange: (v: string) => void
  onDialogueExamplesChange: (v: DialogueExample[]) => void
  onLoreEntriesChange: (v: LoreEntry[]) => void
  onGenomeChange: (v: string) => void
  onRequestUnlockGenome: () => Promise<void>
  onMergeLegacyPersonality: () => void
}) {
  const { t } = useI18n()
  const [identityOpen, setIdentityOpen] = useState(false)
  const [directiveOpen, setDirectiveOpen] = useState(false)
  const [examplesOpen, setExamplesOpen] = useState(false)
  const [loreOpen, setLoreOpen] = useState(false)
  const [genomeOpen, setGenomeOpen] = useState(false)

  const parsedIdentity = parseIdentityMd(identityMd || '')
  const hasIdentityContent = Boolean(
    parsedIdentity.role.trim()
    || parsedIdentity.style.trim()
    || parsedIdentity.signature.trim()
    || parsedIdentity.extraBody.trim(),
  )
  const identityPreview = (parsedIdentity.role || parsedIdentity.style || parsedIdentity.signature || '').trim()

  function updateIdentityField(patch: Partial<typeof parsedIdentity>) {
    const merged = { ...parsedIdentity, ...patch }
    onIdentityMdChange(composeIdentityMd(agentName || '', merged))
  }

  const hasLegacy = legacyPersonality.trim().length > 0
  const directiveLen = responseDirective.trim().length
  const filledExampleCount = dialogueExamples.filter(e => e.assistant.trim()).length
  const enabledLoreCount = loreEntries.filter(e => e.enabled && e.name.trim() && e.content.trim()).length

  function handleUpdateExample(idx: number, patch: Partial<DialogueExample>) {
    const next = dialogueExamples.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    onDialogueExamplesChange(next)
  }

  function handleAddExample() {
    if (dialogueExamples.length >= 6) return
    onDialogueExamplesChange([...dialogueExamples, { user: '', assistant: '' }])
    setExamplesOpen(true)
  }

  function handleRemoveExample(idx: number) {
    onDialogueExamplesChange(dialogueExamples.filter((_, i) => i !== idx))
  }

  function handleAddLore() {
    if (loreEntries.length >= 32) return
    const nextId = `lore_${Date.now().toString(36)}`
    onLoreEntriesChange([
      ...loreEntries,
      { id: nextId, name: '', triggers: [], content: '', enabled: true, priority: 10 },
    ])
    setLoreOpen(true)
  }

  function handleUpdateLore(idx: number, patch: Partial<LoreEntry>) {
    onLoreEntriesChange(loreEntries.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  function handleRemoveLore(idx: number) {
    onLoreEntriesChange(loreEntries.filter((_, i) => i !== idx))
  }

  return (
    <div className="tab-md-section tab-soul-enhanced">
      <div className="tab-md-header">
        <h3><Sparkles size={14} className="tab-md-icon" /> {t('workshop.soul.title')}</h3>
        <p className="tab-md-desc">
          {t('workshop.soul.desc')}
        </p>
      </div>

      {hasLegacy && (
        <div className="ws-legacy-merge-banner">
          <div className="ws-legacy-merge-text">
            {t('workshop.soul.legacyPrefix')}<code>PERSONALITY.md</code>{t('workshop.soul.legacySuffix')}
          </div>
          <button
            type="button"
            className="ws-subtle-btn active"
            onClick={onMergeLegacyPersonality}
          >
            <Merge size={13} />
            <span>{t('workshop.soul.mergeLegacyBtn')}</span>
          </button>
        </div>
      )}

      <div className="ws-soul-editor-wrap">
        <MarkdownEditor
          value={value}
          onChange={onChange}
          placeholder={t('workshop.soul.editorPlaceholder')}
        />
      </div>

      {/* === 折叠抽屉 0：名片定位（IDENTITY.md 静态自我定位，从档案页迁入统一归口）=== */}
      <div className={`ws-soul-drawer ${identityOpen ? 'open' : ''}`}>
        <button
          type="button"
          className="ws-soul-drawer-toggle"
          onClick={() => setIdentityOpen(s => !s)}
        >
          <span className="ws-soul-drawer-left">
            <Contact size={13} className="ws-voice-card-icon" />
            <span className="ws-soul-drawer-title">{t('workshop.soul.identityTitle')}</span>
            <span className="ws-soul-drawer-badge">
              {hasIdentityContent ? 'IDENTITY.md' : t('workshop.notSet')}
            </span>
          </span>
          <span className="ws-soul-drawer-right">
            <span className="ws-soul-drawer-hint ws-soul-drawer-hint--ellipsis">
              {identityPreview || t('workshop.soul.identityHint')}
            </span>
            {identityOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </button>

        {identityOpen && (
          <div className="ws-soul-drawer-body">
            <p className="ws-soul-drawer-desc">
              {t('workshop.soul.identityDesc')}
            </p>
            <div className="form-group">
              <label className="form-label">{t('workshop.soul.roleLabel')}</label>
              <textarea
                className="form-input form-textarea-sm"
                rows={2}
                value={parsedIdentity.role}
                onChange={e => updateIdentityField({ role: e.target.value })}
                placeholder={t('workshop.soul.rolePlaceholder')}
              />
            </div>
            <div className="ws-profile-grid-2">
              <div className="form-group">
                <label className="form-label">{t('workshop.soul.styleLabel')}</label>
                <textarea
                  className="form-input form-textarea-sm"
                  rows={2}
                  value={parsedIdentity.style}
                  onChange={e => updateIdentityField({ style: e.target.value })}
                  placeholder={t('workshop.soul.stylePlaceholder')}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t('workshop.soul.signatureLabel')}</label>
                <textarea
                  className="form-input form-textarea-sm"
                  rows={2}
                  value={parsedIdentity.signature}
                  onChange={e => updateIdentityField({ signature: e.target.value })}
                  placeholder={t('workshop.soul.signaturePlaceholder')}
                />
              </div>
            </div>
            <div className="form-group">
              <label className="form-label">{t('workshop.soul.extraBodyLabel')}</label>
              <textarea
                className="form-input form-textarea-sm"
                rows={4}
                value={parsedIdentity.extraBody}
                onChange={e => updateIdentityField({ extraBody: e.target.value })}
                placeholder={t('workshop.soul.extraBodyPlaceholder')}
              />
            </div>
          </div>
        )}
      </div>

      {/* === 折叠抽屉 1：表达短指令（陪伴态近因尾注）=== */}
      <div className={`ws-soul-drawer ${directiveOpen ? 'open' : ''}`}>
        <button
          type="button"
          className="ws-soul-drawer-toggle"
          onClick={() => setDirectiveOpen(s => !s)}
        >
          <span className="ws-soul-drawer-left">
            <Zap size={13} className="ws-voice-card-icon" />
            <span className="ws-soul-drawer-title">{t('workshop.soul.directiveTitle')}</span>
            <span className="ws-soul-drawer-badge">
              {directiveLen > 0 ? t('workshop.soul.directiveBadge', { count: directiveLen }) : t('workshop.notSet')}
            </span>
          </span>
          <span className="ws-soul-drawer-right">
            <span className="ws-soul-drawer-hint">{t('workshop.soul.directiveHint')}</span>
            {directiveOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </button>

        {directiveOpen && (
          <div className="ws-soul-drawer-body">
            <p className="ws-soul-drawer-desc">
              {t('workshop.soul.directiveDesc')}
            </p>
            <textarea
              className="form-input form-textarea-sm ws-directive-textarea"
              rows={3}
              maxLength={240}
              value={responseDirective}
              onChange={e => onResponseDirectiveChange(e.target.value)}
              placeholder={t('workshop.soul.directivePlaceholder')}
            />
            <div className={`ws-char-counter ${directiveLen > 200 ? 'warn' : ''}`}>
              {t('workshop.soul.directiveCounter', { count: directiveLen })}
            </div>
          </div>
        )}
      </div>

      {/* === 折叠抽屉 2：语感示范（Few-Shot 对话示例）=== */}
      <div className={`ws-soul-drawer ${examplesOpen ? 'open' : ''}`}>
        <button
          type="button"
          className="ws-soul-drawer-toggle"
          onClick={() => setExamplesOpen(s => !s)}
        >
          <span className="ws-soul-drawer-left">
            <MessageSquareQuote size={13} className="ws-voice-card-icon" />
            <span className="ws-soul-drawer-title">{t('workshop.soul.examplesTitle')}</span>
            <span className="ws-soul-drawer-badge">
              {filledExampleCount > 0 ? t('workshop.soul.examplesBadge', { count: filledExampleCount }) : t('workshop.notSet')}
            </span>
          </span>
          <span className="ws-soul-drawer-right">
            <span className="ws-soul-drawer-hint">{t('workshop.soul.examplesHint')}</span>
            {examplesOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </button>

        {examplesOpen && (
          <div className="ws-soul-drawer-body">
            <p className="ws-soul-drawer-desc">
              {t('workshop.soul.examplesDesc')}
            </p>

            {dialogueExamples.length === 0 ? (
              <div className="ws-cap-muted-box">{t('workshop.soul.examplesEmpty')}</div>
            ) : (
              <div className="ws-examples-list">
                {dialogueExamples.map((ex, idx) => (
                  <div key={idx} className="ws-example-card">
                    <div className="ws-example-card-head">
                      <span className="ws-example-index">{t('workshop.soul.exampleIndex', { index: idx + 1 })}</span>
                      <button
                        type="button"
                        className="ws-example-remove"
                        onClick={() => handleRemoveExample(idx)}
                        title={t('workshop.soul.deleteExampleTitle')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    <div className="ws-example-field">
                      <span className="ws-example-role">{t('workshop.soul.exampleUserRole')}</span>
                      <input
                        className="form-input ws-example-input"
                        type="text"
                        value={ex.user}
                        onChange={e => handleUpdateExample(idx, { user: e.target.value })}
                        placeholder={t('workshop.soul.exampleUserPlaceholder')}
                      />
                    </div>
                    <div className="ws-example-field">
                      <span className="ws-example-role ws-example-role--char">
                        {t('workshop.soul.exampleAssistantRole', { name: agentName || t('workshop.soul.defaultPronoun') })}
                      </span>
                      <textarea
                        className="form-input ws-example-textarea"
                        rows={2}
                        value={ex.assistant}
                        onChange={e => handleUpdateExample(idx, { assistant: e.target.value })}
                        placeholder={t('workshop.soul.exampleAssistantPlaceholder')}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {dialogueExamples.length < 6 && (
              <button
                type="button"
                className="ws-subtle-btn ws-add-example-btn"
                onClick={handleAddExample}
              >
                <Plus size={13} />
                <span>{t('workshop.soul.addExampleBtn')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* === 折叠抽屉 3：境遇词条（按需翻页世界书 / Lorebook）=== */}
      <div className={`ws-soul-drawer ${loreOpen ? 'open' : ''}`}>
        <button
          type="button"
          className="ws-soul-drawer-toggle"
          onClick={() => setLoreOpen(s => !s)}
        >
          <span className="ws-soul-drawer-left">
            <BookMarked size={13} className="ws-voice-card-icon" />
            <span className="ws-soul-drawer-title">{t('workshop.lore.title')}</span>
            <span className="ws-soul-drawer-badge">
              {enabledLoreCount > 0
                ? t('workshop.lore.badgeActive', { count: enabledLoreCount })
                : (loreEntries.length > 0 ? t('workshop.lore.badgeTotal', { count: loreEntries.length }) : t('workshop.notSet'))}
            </span>
          </span>
          <span className="ws-soul-drawer-right">
            <span className="ws-soul-drawer-hint">{t('workshop.lore.hint')}</span>
            {loreOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </button>

        {loreOpen && (
          <div className="ws-soul-drawer-body">
            <p className="ws-soul-drawer-desc">
              {t('workshop.lore.desc')}
            </p>

            {loreEntries.length === 0 ? (
              <div className="ws-cap-muted-box">{t('workshop.lore.empty')}</div>
            ) : (
              <div className="ws-examples-list">
                {loreEntries.map((entry, idx) => (
                  <LoreEntryCard
                    key={entry.id || idx}
                    entry={entry}
                    onChange={patch => handleUpdateLore(idx, patch)}
                    onRemove={() => handleRemoveLore(idx)}
                  />
                ))}
              </div>
            )}

            {loreEntries.length < 32 && (
              <button
                type="button"
                className="ws-subtle-btn ws-add-example-btn"
                onClick={handleAddLore}
              >
                <Plus size={13} />
                <span>{t('workshop.lore.addBtn')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* === 折叠抽屉 4：出厂基因与绝对红线（GENOME.md，页底安静保护锁栏）=== */}
      <div className={`ws-genome-lock-card ${genomeOpen ? 'open' : ''}`}>
        <div className="ws-genome-lock-row">
          <div className="ws-genome-lock-left">
            {geneEditorEnabled
              ? <Unlock size={14} className="ws-genome-lock-icon unlocked" />
              : <Lock size={14} className="ws-genome-lock-icon" />}
            <div className="ws-genome-lock-meta">
              <span className="ws-genome-lock-title">{t('workshop.genome.title')}</span>
              <span className="ws-genome-lock-sub">
                {geneEditorEnabled
                  ? t('workshop.genome.unlockedSub')
                  : t('workshop.genome.lockedSub')}
              </span>
            </div>
          </div>

          <div className="ws-genome-lock-actions">
            {!geneEditorEnabled && geneEditorDevRuntime && (
              <button
                type="button"
                className="ws-subtle-btn"
                onClick={() => {
                  void onRequestUnlockGenome().then(() => setGenomeOpen(true))
                }}
              >
                <Unlock size={12} />
                <span>{t('workshop.genome.unlockBtn')}</span>
              </button>
            )}
            <button
              type="button"
              className="ws-subtle-btn"
              onClick={() => setGenomeOpen(s => !s)}
            >
              <span>{genomeOpen ? t('workshop.collapse') : (geneEditorEnabled ? t('workshop.mdEditor.edit') : t('workshop.genome.readonlyPreview'))}</span>
              {genomeOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>
        </div>

        {genomeOpen && (
          <div className="ws-genome-lock-body">
            {geneEditorEnabled ? (
              <div className="ws-genome-editor-wrap">
                <MarkdownEditor
                  value={genomeMd}
                  onChange={onGenomeChange}
                  placeholder={t('workshop.genome.placeholder')}
                />
              </div>
            ) : (
              <pre className="ws-genome-readonly-pre">
                {genomeMd.trim() || t('workshop.genome.empty')}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
