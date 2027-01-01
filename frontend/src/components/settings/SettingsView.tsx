import '../../styles/settingsWorkbench.css'
import { lazy, Suspense, useEffect, useState } from 'react'
import {
  Activity,
  Brain,
  FolderOpen,
  Hexagon,
  Monitor,
  Palette,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
  Wand2,
  Wrench,
} from 'lucide-react'
import CloudKey from '../icons/CloudKeyIcon'
import McpIcon from '../icons/McpIcon'
import ToolInspectIcon from '../icons/ToolInspectIcon'
const ProviderSettings = lazy(() => import('./ProviderSettings'))
const ChannelsSettings = lazy(() => import('./ChannelsSettings'))
const PermissionsSettings = lazy(() => import('./PermissionsSettings'))
const MCPSettings = lazy(() => import('./mcp/MCPSettings'))
const VoiceSettings = lazy(() => import('./VoiceSettings'))
const EmbeddingSettings = lazy(() => import('./EmbeddingSettings'))
const ToolsInventory = lazy(() => import('./ToolsInventory'))
const ObservabilitySettings = lazy(() => import('./ObservabilitySettings'))
import type { ObservabilitySubTab } from './ObservabilitySettings'
import type { AuxSubTab } from './VoiceSettings'
const AcpSettings = lazy(() => import('./AcpSettings'))
const GatewaySettings = lazy(() => import('./GatewaySettings'))
const RemoteAccessPanel = lazy(() => import('./RemoteAccessPanel'))
const LryWorkspacePanel = lazy(() => import('./LryWorkspacePanel'))
const ComputerUseSettings = lazy(() => import('./ComputerUseSettings'))
const AppearanceSettings = lazy(() => import('./AppearanceSettings'))
const UpdateSettings = lazy(() => import('./UpdateSettings'))
import { useResizableWidth, ResizeHandle } from '../useResizableWidth'
import { useI18n, type TranslationKey } from '../../i18n'

const SkillPanel = lazy(() => import('../SkillPanel'))
// 算力账号面板（动态懒加载；模块缺失时降级为空面板，不阻塞设置页）
const ComputeAccountsPanel: React.ComponentType = lazy(() =>
  import('../../compute_accounts/ComputeAccountsPanel').catch(() => ({
    default: () => <div />,
  }))
)

export type SettingsTab =
  | 'providers'
  | 'compute_accounts'
  | 'channels'
  | 'permissions'
  | 'mcp'
  | 'acp'
  | 'gateway'
  | 'remote'
  | 'aux'
  | 'embedding'
  | 'tools'
  | 'observability'
  | 'skills'
  | 'computer_use'
  | 'appearance'
  | 'lry'
  | 'updates'

interface TabDef {
  id: SettingsTab
  labelKey: TranslationKey
  icon: React.ReactNode
  descriptionKey: TranslationKey
}

interface TabGroupDef {
  id: string
  labelKey: TranslationKey
  items: TabDef[]
}

const TAB_GROUPS: TabGroupDef[] = [
  {
    id: 'models',
    labelKey: 'settings.group.models',
    items: [
      {
        id: 'providers',
        labelKey: 'settings.tab.providers.label',
        icon: <Hexagon size={16} />,
        descriptionKey: 'settings.tab.providers.desc',
      },
      {
        id: 'compute_accounts',
        labelKey: 'settings.tab.compute_accounts.label',
        icon: <Server size={16} />,
        descriptionKey: 'settings.tab.compute_accounts.desc',
      },
      {
        id: 'gateway',
        labelKey: 'settings.tab.gateway.label',
        icon: <CloudKey size={16} />,
        descriptionKey: 'settings.tab.gateway.desc',
      },
    ],
  },
  {
    id: 'capabilities',
    labelKey: 'settings.group.capabilities',
    items: [
      {
        id: 'tools',
        labelKey: 'settings.tab.tools.label',
        icon: <ToolInspectIcon size={16} />,
        descriptionKey: 'settings.tab.tools.desc',
      },
      {
        id: 'skills',
        labelKey: 'settings.tab.skills.label',
        icon: <Wrench size={16} />,
        descriptionKey: 'settings.tab.skills.desc',
      },
      {
        id: 'mcp',
        labelKey: 'settings.tab.mcp.label',
        icon: <McpIcon size={15} />,
        descriptionKey: 'settings.tab.mcp.desc',
      },
      {
        id: 'permissions',
        labelKey: 'settings.tab.permissions.label',
        icon: <ShieldCheck size={16} />,
        descriptionKey: 'settings.tab.permissions.desc',
      },
      {
        id: 'computer_use',
        labelKey: 'settings.tab.computer_use.label',
        icon: <Monitor size={16} />,
        descriptionKey: 'settings.tab.computer_use.desc',
      },
    ],
  },
  {
    id: 'connect',
    labelKey: 'settings.group.connect',
    items: [
      {
        id: 'acp',
        labelKey: 'settings.tab.acp.label',
        icon: <Terminal size={16} />,
        descriptionKey: 'settings.tab.acp.desc',
      },
      {
        id: 'channels',
        labelKey: 'settings.tab.channels.label',
        icon: <Radio size={16} />,
        descriptionKey: 'settings.tab.channels.desc',
      },
      {
        id: 'remote',
        labelKey: 'settings.tab.remote.label',
        icon: <Smartphone size={16} />,
        descriptionKey: 'settings.tab.remote.desc',
      },
    ],
  },
  {
    id: 'system',
    labelKey: 'settings.group.system',
    items: [
      {
        id: 'appearance',
        labelKey: 'settings.tab.appearance.label',
        icon: <Palette size={16} />,
        descriptionKey: 'settings.tab.appearance.desc',
      },
      {
        id: 'embedding',
        labelKey: 'settings.tab.embedding.label',
        icon: <Brain size={16} />,
        descriptionKey: 'settings.tab.embedding.desc',
      },
      {
        id: 'lry',
        labelKey: 'settings.tab.lry.label',
        icon: <FolderOpen size={16} />,
        descriptionKey: 'settings.tab.lry.desc',
      },
      {
        id: 'aux',
        labelKey: 'settings.tab.aux.label',
        icon: <Wand2 size={16} />,
        descriptionKey: 'settings.tab.aux.desc',
      },
      {
        id: 'observability',
        labelKey: 'settings.tab.observability.label',
        icon: <Activity size={16} />,
        descriptionKey: 'settings.tab.observability.desc',
      },
      {
        id: 'updates',
        labelKey: 'settings.tab.updates.label',
        icon: <RefreshCw size={16} />,
        descriptionKey: 'settings.tab.updates.desc',
      },
    ],
  },
]

interface SettingsViewProps {
  /** 进入设置时定位到哪个 tab；不传默认 providers */
  initialTab?: SettingsTab
  /** 每次由外部显式跳转时递增，确保停留在设置页内也能切到目标 tab */
  initialTabNonce?: number
  /** 运行观测子页签（tokens / tools / insights / cache） */
  observabilitySubTab?: ObservabilitySubTab
  /** 辅助功能子页签（translate / voice_stream / voice_transcription / tts / search / fast_context） */
  auxSubTab?: AuxSubTab
  /** permissions / skills tab 时定位到哪个 agent */
  focusAgentId?: string | null
  /** 当前活跃会话 ID（供工作区面板自动同步当前会话绑定项目） */
  activeSessionId?: string | null
}

/**
 * 设置主视图（替代 companions/roundtable 的 app-body 内容区）。
 *
 * 三段式：左 tab 导航 → tab 内部自带（providers 索引列 + 详情）。
 * 这里只负责 tab 切换与外壳；具体内容由各 tab 组件自管。
 */
export default function SettingsView({
  initialTab,
  initialTabNonce,
  observabilitySubTab,
  auxSubTab,
  focusAgentId,
  activeSessionId,
}: SettingsViewProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<SettingsTab>(() => {
    const raw = initialTab ?? 'providers'
    return raw
  })

  // 外部 initialTab / initialTabNonce 变化（从主聊天 / 顶栏胶囊 / 命令面板跳转时）→ 跟着切
  useEffect(() => {
    if (initialTab) {
      setTab(initialTab)
    }
  }, [initialTab, initialTabNonce])

  // 左侧分类栏可拖拽调宽
  const { width: tabsWidth, handleProps: tabsResizeProps } = useResizableWidth({
    storageKey: 'lr:settings-tabs-width',
    defaultWidth: 220,
    min: 160,
    max: 360,
  })

  return (
    <div className="settings-view">
      {/* ======= 左侧：设置分类 tab ======= */}
      <aside
        className="settings-tabs"
        aria-label={t('settings.tabsAria')}
        style={{ ['--settings-tabs-width' as string]: `${tabsWidth}px` } as React.CSSProperties}
      >
        <nav className="settings-tabs-list">
          {TAB_GROUPS.map((group) => {
            const groupLabel = t(group.labelKey)
            return (
              <div key={group.id} className="settings-tab-group" role="group" aria-label={groupLabel}>
                <div className="settings-tab-group-label">{groupLabel}</div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-tab-item ${tab === item.id ? 'active' : ''}`}
                    onClick={() => setTab(item.id)}
                    title={t(item.descriptionKey)}
                  >
                    <span className="settings-tab-icon">{item.icon}</span>
                    <span className="settings-tab-label">{t(item.labelKey)}</span>
                  </button>
                ))}
              </div>
            )
          })}
        </nav>
        <ResizeHandle {...tabsResizeProps} />
      </aside>

      {/* ======= 右侧：当前 tab 内容（按 tab 懒加载，拆分原 457KB 单块） ======= */}
      <section
        className={`settings-tab-content ${
          tab === 'compute_accounts'
            ? 'tab-compute-accounts'
            : tab === 'observability'
              ? 'tab-observability'
              : tab === 'lry'
                ? 'tab-lry-workspace'
                : ''
        }`}
        aria-label={t('settings.contentAria')}
      >
        <Suspense fallback={<div className="empty-state">{t('settings.loadingPanel')}</div>}>
          {tab === 'providers' && <ProviderSettings />}
          {tab === 'compute_accounts' && <ComputeAccountsPanel />}
          {tab === 'channels' && <ChannelsSettings />}
          {tab === 'permissions' && <PermissionsSettings focusAgentId={focusAgentId} />}
          {tab === 'mcp' && <MCPSettings />}
          {tab === 'acp' && <AcpSettings />}
          {tab === 'gateway' && <GatewaySettings />}
          {tab === 'remote' && <RemoteAccessPanel />}
          {tab === 'aux' && <VoiceSettings initialSubTab={auxSubTab} subTabNonce={initialTabNonce} />}
          {tab === 'embedding' && <EmbeddingSettings />}
          {tab === 'tools' && <ToolsInventory />}
          {tab === 'observability' && (
            <ObservabilitySettings
              initialSubTab={observabilitySubTab}
              subTabNonce={initialTabNonce}
            />
          )}
          {tab === 'computer_use' && <ComputerUseSettings />}
          {tab === 'appearance' && <AppearanceSettings />}
          {tab === 'skills' && <SkillPanel currentAgentId={focusAgentId ?? undefined} />}
          {tab === 'lry' && <LryWorkspacePanel activeSessionId={activeSessionId} />}
          {tab === 'updates' && <UpdateSettings />}
        </Suspense>
      </section>
    </div>
  )
}
