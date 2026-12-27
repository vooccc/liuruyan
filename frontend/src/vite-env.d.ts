/// <reference types="vite/client" />

declare module '@fontsource-variable/*'

interface LrySplashController {
  isActive: () => boolean
  setStage: (text: string, pct?: number) => void
  dismiss: () => void
}

interface Window {
  __LRY_SPLASH__?: LrySplashController
  __LRY_REVEAL_WINDOW__?: () => void
  __LRY_BOOT_DONE__?: () => void
}
