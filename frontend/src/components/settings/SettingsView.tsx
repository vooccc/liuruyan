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
  label: string
  icon: React.ReactNode
  description?: string
}

interface TabGroupDef {
  id: string
  label: string
  items: TabDef[]
}

const TAB_GROUPS: TabGroupDef[] = [
  {
    id: 'models',
    label: '模型与算力',
    items: [
      {
        id: 'providers',
        label: '模型服务',
        icon: <Hexagon size={16} />,
        description: '按 provider 分组管理，支持一键发现免费模型',
      },
      {
        id: 'compute_accounts',
        label: '算力账号',
        icon: <Server size={16} />,
        description: '直接关联登录 Google / Codex / Grok 等官方账号，免 API Key 享受高额免费/订阅算力',
      },
      {
        id: 'gateway',
        label: '模型共享',
        icon: <CloudKey size={16} />,
        description: '把柳如烟变成本地 LLM 网关，让外部客户端（Cursor / 终端工具等）共用柳如烟 provider 池',
      },
    ],
  },
  {
    id: 'capabilities',
    label: '能力与安全',
    items: [
      {
        id: 'tools',
        label: '工具',
        icon: <ToolInspectIcon size={16} />,
        description: '查看内置/MCP/IDE 工具的 description 与 schema，按角色配工具白名单',
      },
      {
        id: 'skills',
        label: '技能',
        icon: <Wrench size={16} />,
        description: '全局技能池 / 角色装备 / 技能市场',
      },
      {
        id: 'mcp',
        label: 'MCP',
        icon: <McpIcon size={15} />,
        description: '通过 Model Context Protocol 接入第三方工具',
      },
      {
        id: 'permissions',
        label: '权限',
        icon: <ShieldCheck size={16} />,
        description: '按角色配置文件 / 命令 / 后端代码权限',
      },
      {
        id: 'computer_use',
        label: '电脑控制',
        icon: <Monitor size={16} />,
        description: '让 AI 截屏 / 点击 / 键入 — 总开关、动作黑名单、限流、立即停止',
      },
    ],
  },
  {
    id: 'connect',
    label: '连接与协作',
    items: [
      {
        id: 'acp',
        label: '外部智能体',
        icon: <Terminal size={16} />,
        description: '通过官方 ACP / 原生 CLI 接入 Antigravity / Codex / Claude Code / Gemini CLI 为工作角色',
      },
      {
        id: 'channels',
        label: '频道',
        icon: <Radio size={16} />,
        description: 'IM 接入与对外通道',
      },
      {
        id: 'remote',
        label: '远程访问',
        icon: <Smartphone size={16} />,
        description: '让外部设备（手机 / 出差笔记本）通过 Tailscale 等私网访问完整柳如烟 UI + PWA 添加到主屏',
      },
    ],
  },
  {
    id: 'system',
    label: '记忆与系统',
    items: [
      {
        id: 'appearance',
        label: '外观与显示',
        icon: <Palette size={16} />,
        description: '配色主题、聊天正文字号与字体风格、界面整体缩放',
      },
      {
        id: 'embedding',
        label: '长期记忆',
        icon: <Brain size={16} />,
        description: '给 recall_memory 升级向量语义检索（embedding，可选）',
      },
      {
        id: 'lry',
        label: '工作区',
        icon: <FolderOpen size={16} />,
        description: '查看柳如烟在本项目积累的规则、工作流、记忆与笔记（.lry/）',
      },
      {
        id: 'aux',
        label: '辅助功能',
        icon: <Wand2 size={16} />,
        description: '翻译 / 流式语音 / 语音转写 / 语音输出（TTS）/ 搜索引擎 / 代码探索',
      },
      {
        id: 'observability',
        label: '运行观测',
        icon: <Activity size={16} />,
        description: '每日 Token 用量趋势、工具调用数据、健康洞察与 Prompt Cache 命中率',
      },
      {
        id: 'updates',
        label: '版本更新',
        icon: <RefreshCw size={16} />,
        description: '检测新版本、在线更新与历史发布日志',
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
        aria-label="设置分类"
        style={{ ['--settings-tabs-width' as string]: `${tabsWidth}px` } as React.CSSProperties}
      >
        <nav className="settings-tabs-list">
          {TAB_GROUPS.map((group) => (
            <div key={group.id} className="settings-tab-group" role="group" aria-label={group.label}>
              <div className="settings-tab-group-label">{group.label}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`settings-tab-item ${tab === item.id ? 'active' : ''}`}
                  onClick={() => setTab(item.id)}
                  title={item.description}
                >
                  <span className="settings-tab-icon">{item.icon}</span>
                  <span className="settings-tab-label">{item.label}</span>
                </button>
              ))}
            </div>
          ))}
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
        aria-label="设置内容"
      >
        <Suspense fallback={<div className="empty-state">面板载入中…</div>}>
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
