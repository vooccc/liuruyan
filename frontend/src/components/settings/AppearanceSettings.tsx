/**
 * 设置 → 外观与显示（v2 极简卡片布局）。
 *
 * 覆盖：
 *   1. 配色主题（浅色 / 深色，与左下角月牙按钮及所有独立窗口实时同步）
 *   2. 聊天阅读排版（正文字号 14/16/17/18px + 字体风格 系统默认/思源黑体/书卷衬线 + 实时预览）
 *   3. 界面整体缩放（90%~110% + Ctrl+ / Ctrl- / Ctrl+0 快捷键）
 */
import './AppearanceSettings.css'
import { useEffect, useState } from 'react'
import { Moon, Palette, RotateCcw, Sun } from 'lucide-react'
import {
  BODY_FONT_OPTIONS,
  CHAT_FONT_SIZE_OPTIONS,
  DISPLAY_PREFS_CHANGED_EVENT,
  UI_ZOOM_OPTIONS,
  getStoredDisplayPrefs,
  isDefaultDisplayPrefs,
  resetDisplayPrefs,
  saveDisplayPrefs,
  type BodyFontFamily,
  type ChatFontSize,
  type DisplayPrefs,
  type UiZoom,
} from '../../displayPrefs'
import { applyTheme, getCurrentTheme, subscribeTheme, type Theme } from '../../theme'

export default function AppearanceSettings() {
  const [theme, setTheme] = useState<Theme>(() => getCurrentTheme())
  const [prefs, setPrefs] = useState<DisplayPrefs>(() => getStoredDisplayPrefs())

  useEffect(() => {
    const onPrefs = (ev: Event) => {
      const detail = (ev as CustomEvent<DisplayPrefs>).detail
      setPrefs(detail ?? getStoredDisplayPrefs())
    }
    window.addEventListener(DISPLAY_PREFS_CHANGED_EVENT, onPrefs)
    const unsubscribeTheme = subscribeTheme(setTheme)
    return () => {
      window.removeEventListener(DISPLAY_PREFS_CHANGED_EVENT, onPrefs)
      unsubscribeTheme()
    }
  }, [])

  const handleThemeChange = (next: Theme) => {
    applyTheme(next)
  }

  const handleFontSizeChange = (chatFontSize: ChatFontSize) => {
    setPrefs(saveDisplayPrefs({ chatFontSize }))
  }

  const handleBodyFontChange = (bodyFont: BodyFontFamily) => {
    setPrefs(saveDisplayPrefs({ bodyFont }))
  }

  const handleZoomChange = (uiZoom: UiZoom) => {
    setPrefs(saveDisplayPrefs({ uiZoom }))
  }

  const handleReset = () => {
    setPrefs(resetDisplayPrefs())
  }

  const activeSizeMeta =
    CHAT_FONT_SIZE_OPTIONS.find((o) => o.value === prefs.chatFontSize) ||
    CHAT_FONT_SIZE_OPTIONS[1]
  const activeFontMeta =
    BODY_FONT_OPTIONS.find((o) => o.value === prefs.bodyFont) ||
    BODY_FONT_OPTIONS[0]
  const isDefault = isDefaultDisplayPrefs(prefs)

  return (
    <div className="tts-v2 appearance-v2">
      {/* ── 紧凑单行顶栏 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <Palette size={17} />
          </span>
          <div>
            <h2>外观与显示</h2>
            <p>调整配色主题、聊天阅读字号与字体风格、界面整体缩放，所有修改即时生效并同步至各窗口。</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <button
            type="button"
            className="tts-v2-btn"
            onClick={handleReset}
            disabled={isDefault}
            title="恢复默认字号、字体与 100% 缩放"
          >
            <RotateCcw size={13} />
            恢复默认
          </button>
        </div>
      </header>

      {/* ── 卡片 1：配色主题 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">配色主题</div>
            <div className="tts-v2-sub-desc">浅色温润纸感与深色静谧墨韵，与左下角快捷键实时同步。</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label="配色主题">
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'light'}
              className={`tts-v2-seg-btn ${theme === 'light' ? 'is-active' : ''}`}
              onClick={() => handleThemeChange('light')}
            >
              <span className="appearance-v2-seg-item">
                <Sun size={13} /> 浅色
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'dark'}
              className={`tts-v2-seg-btn ${theme === 'dark' ? 'is-active' : ''}`}
              onClick={() => handleThemeChange('dark')}
            >
              <span className="appearance-v2-seg-item">
                <Moon size={13} /> 深色
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* ── 卡片 2：聊天阅读排版（字号 + 字体风格 + 实时预览）── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">聊天正文字号</div>
            <div className="tts-v2-sub-desc">仅调整单聊与议事厅消息正文及代码块字号，不影响按钮栏布局。</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label="聊天正文字号">
            {CHAT_FONT_SIZE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={prefs.chatFontSize === opt.value}
                className={`tts-v2-seg-btn ${prefs.chatFontSize === opt.value ? 'is-active' : ''}`}
                onClick={() => handleFontSizeChange(opt.value)}
              >
                <span className="appearance-v2-seg-item">
                  <span>{opt.label}</span>
                  <span className="appearance-v2-seg-sub">{opt.value}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="tts-v2-card-divider" />

        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-sub-title">正文字体风格</div>
            <div className="tts-v2-sub-desc">{activeFontMeta.desc}</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label="正文字体风格">
            {BODY_FONT_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={prefs.bodyFont === opt.value}
                className={`tts-v2-seg-btn ${prefs.bodyFont === opt.value ? 'is-active' : ''}`}
                onClick={() => handleBodyFontChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* 实时阅读预览 */}
        <div className="appearance-v2-preview" aria-label="聊天正文效果预览">
          <div className="appearance-v2-preview-head">
            <span className="appearance-v2-preview-label">实时预览</span>
            <span className="appearance-v2-preview-meta">
              正文 {activeSizeMeta.value}px · 代码 {activeSizeMeta.codeSize}px · {activeFontMeta.label}
            </span>
          </div>
          <p className="appearance-v2-preview-body">
            万界如烟，千面归一。调整字号与字体风格后，单聊回答与议事厅长文讨论都会立刻按这里的质感呈现。
          </p>
          <pre className="appearance-v2-preview-code">
            <code>{`memory_hub(action="write", target="reflection", trigger="排版巡检")`}</code>
          </pre>
        </div>
      </section>

      {/* ── 卡片 3：界面整体缩放 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">界面整体缩放</div>
            <div className="tts-v2-sub-desc">
              适配高分大屏与小屏笔记本；随时可用{' '}
              <kbd className="appearance-v2-kbd">Ctrl</kbd>+<kbd className="appearance-v2-kbd">+</kbd> /{' '}
              <kbd className="appearance-v2-kbd">-</kbd> / <kbd className="appearance-v2-kbd">0</kbd> 快速调节。
            </div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label="界面整体缩放">
            {UI_ZOOM_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={prefs.uiZoom === opt.value}
                className={`tts-v2-seg-btn ${prefs.uiZoom === opt.value ? 'is-active' : ''}`}
                onClick={() => handleZoomChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>
  )
}
