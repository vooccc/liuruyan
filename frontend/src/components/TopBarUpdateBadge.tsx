import { Loader2, RotateCw, Sparkles } from 'lucide-react'
import { useUpdaterContext } from '../context/UpdaterContext'

export function TopBarUpdateBadge() {
  const { phase, updateAvailable, updateInfo, downloadProgress, openModal } = useUpdaterContext()

  if (!updateAvailable || !updateInfo) {
    return null
  }

  const isDownloading = phase === 'downloading'
  const isVerifying = phase === 'verifying'
  const isReady = phase === 'ready'
  const isInstalling = phase === 'installing'

  let label = `新版本 v${updateInfo.version}`
  let title = `发现新版本 v${updateInfo.version}，点击查看详情并一键自动更新`
  let variantClass = 'is-available'

  if (isDownloading) {
    label = `更新中 ${downloadProgress}%`
    title = `正在后台自动下载 v${updateInfo.version} (${downloadProgress}%)，点击查看进度`
    variantClass = 'is-downloading'
  } else if (isVerifying) {
    label = '安全校验中'
    title = `正在校验 v${updateInfo.version} SHA-256 官方摘要`
    variantClass = 'is-downloading'
  } else if (isReady) {
    label = '重启更新'
    title = `v${updateInfo.version} 已在后台准备就绪，点击立即重启完成升级`
    variantClass = 'is-ready'
  } else if (isInstalling) {
    label = '安装中…'
    title = `正在拉起 v${updateInfo.version} 自动更新程序`
    variantClass = 'is-downloading'
  }

  return (
    <button
      type="button"
      className={`top-bar-update-badge ${variantClass}`}
      onClick={(e) => {
        e.stopPropagation()
        openModal()
      }}
      title={title}
      data-no-drag
    >
      {isDownloading || isVerifying || isInstalling ? (
        <Loader2 size={11} className="animate-spin" />
      ) : isReady ? (
        <RotateCw size={11} />
      ) : (
        <Sparkles size={11} />
      )}
      <span className="top-bar-update-text">{label}</span>
    </button>
  )
}

export default TopBarUpdateBadge
