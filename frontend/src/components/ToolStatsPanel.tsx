/**
 * 兼容壳（已迁入 设置 → 运行观测：components/settings/ObservabilitySettings.tsx）。
 * 保留文件名与默认导出避免外部或旧引用报错。
 */
import ObservabilitySettings from './settings/ObservabilitySettings'

interface ToolStatsPanelProps {
  onClose?: () => void
}

export default function ToolStatsPanel(_props: ToolStatsPanelProps) {
  return <ObservabilitySettings initialSubTab="tools" />
}
