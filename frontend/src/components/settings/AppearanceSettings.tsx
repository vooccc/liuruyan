/**
 * 设置 → 外观与显示（v2 极简卡片布局）。
 *
 * 覆盖：
 *   1. 界面语言（跟随系统 / 简体中文 / English [Beta]，与所有独立窗口实时同步）
 *   2. 配色主题（浅色 / 深色，与左下角月牙按钮及所有独立窗口实时同步）
 *   3. 聊天阅读排版（正文字号 14/16/17/18px + 字体风格 系统默认/思源黑体/书卷衬线 + 实时预览）
 *   4. 界面整体缩放（90%~110% + Ctrl+ / Ctrl- / Ctrl+0 快捷键）
 */
import './AppearanceSettings.css'
import { useEffect, useState } from 'react'
import { Globe, Moon, Palette, RotateCcw, Sun } from 'lucide-react'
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
import {
  detectSystemLocale,
  useI18n,
  type LocalePreference,
  type TranslationKey,
} from '../../i18n'
import { applyTheme, getCurrentTheme, subscribeTheme, type Theme } from '../../theme'

const FONT_SIZE_LABEL_KEYS: Record<ChatFontSize, TranslationKey> = {
  14: 'appearance.fontSize.14',
  16: 'appearance.fontSize.16',
  17: 'appearance.fontSize.17',
  18: 'appearance.fontSize.18',
}

const BODY_FONT_KEYS: Record<BodyFontFamily, { label: TranslationKey; desc: TranslationKey }> = {
  system: {
    label: 'appearance.bodyFont.system.label',
    desc: 'appearance.bodyFont.system.desc',
  },
  noto: {
    label: 'appearance.bodyFont.noto.label',
    desc: 'appearance.bodyFont.noto.desc',
  },
  serif: {
    label: 'appearance.bodyFont.serif.label',
    desc: 'appearance.bodyFont.serif.desc',
  },
}

export default function AppearanceSettings() {
  const { preference: localePref, setLocale, t } = useI18n()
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

  const handleLanguageChange = (next: LocalePreference) => {
    setLocale(next)
  }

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
  const activeFontKeys = BODY_FONT_KEYS[activeFontMeta.value]
  const isDefault = isDefaultDisplayPrefs(prefs)
  const detectedSystemLocale = detectSystemLocale()
  const detectedLocaleLabel =
    detectedSystemLocale === 'en-US'
      ? t('appearance.language.enUS')
      : t('appearance.language.zhCN')

  return (
    <div className="tts-v2 appearance-v2">
      {/* ── 紧凑单行顶栏 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <Palette size={17} />
          </span>
          <div>
            <h2>{t('appearance.title')}</h2>
            <p>{t('appearance.subtitle')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <button
            type="button"
            className="tts-v2-btn"
            onClick={handleReset}
            disabled={isDefault}
            title={t('appearance.resetTitle')}
          >
            <RotateCcw size={13} />
            {t('appearance.reset')}
          </button>
        </div>
      </header>

      {/* ── 卡片 1：界面语言 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">{t('appearance.language.title')}</div>
            <div className="tts-v2-sub-desc">{t('appearance.language.desc')}</div>
            {localePref === 'system' && (
              <div className="appearance-v2-lang-note">
                {t('appearance.language.systemDetected', { locale: detectedLocaleLabel })}
              </div>
            )}
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('appearance.language.ariaLabel')}>
            <button
              type="button"
              role="radio"
              aria-checked={localePref === 'system'}
              className={`tts-v2-seg-btn ${localePref === 'system' ? 'is-active' : ''}`}
              onClick={() => handleLanguageChange('system')}
            >
              <span className="appearance-v2-seg-item">
                <Globe size={13} />
                <span>{t('appearance.language.system')}</span>
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={localePref === 'zh-CN'}
              className={`tts-v2-seg-btn ${localePref === 'zh-CN' ? 'is-active' : ''}`}
              onClick={() => handleLanguageChange('zh-CN')}
            >
              {t('appearance.language.zhCN')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={localePref === 'en-US'}
              className={`tts-v2-seg-btn ${localePref === 'en-US' ? 'is-active' : ''}`}
              onClick={() => handleLanguageChange('en-US')}
            >
              <span className="appearance-v2-seg-item">
                <span>{t('appearance.language.enUS')}</span>
                <span className="appearance-v2-beta-tag">{t('appearance.language.beta')}</span>
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* ── 卡片 2：配色主题 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">{t('appearance.theme.title')}</div>
            <div className="tts-v2-sub-desc">{t('appearance.theme.desc')}</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('appearance.theme.ariaLabel')}>
            <button
              type="button"
              role="radio"
              aria-checked={theme === 'light'}
              className={`tts-v2-seg-btn ${theme === 'light' ? 'is-active' : ''}`}
              onClick={() => handleThemeChange('light')}
            >
              <span className="appearance-v2-seg-item">
                <Sun size={13} /> {t('appearance.theme.light')}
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
                <Moon size={13} /> {t('appearance.theme.dark')}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* ── 卡片 3：聊天阅读排版（字号 + 字体风格 + 实时预览）── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">{t('appearance.fontSize.title')}</div>
            <div className="tts-v2-sub-desc">{t('appearance.fontSize.desc')}</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('appearance.fontSize.ariaLabel')}>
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
                  <span>{t(FONT_SIZE_LABEL_KEYS[opt.value])}</span>
                  <span className="appearance-v2-seg-sub">{opt.value}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="tts-v2-card-divider" />

        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-sub-title">{t('appearance.bodyFont.title')}</div>
            <div className="tts-v2-sub-desc">{t(activeFontKeys.desc)}</div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('appearance.bodyFont.ariaLabel')}>
            {BODY_FONT_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={prefs.bodyFont === opt.value}
                className={`tts-v2-seg-btn ${prefs.bodyFont === opt.value ? 'is-active' : ''}`}
                onClick={() => handleBodyFontChange(opt.value)}
              >
                {t(BODY_FONT_KEYS[opt.value].label)}
              </button>
            ))}
          </div>
        </div>

        {/* 实时阅读预览 */}
        <div className="appearance-v2-preview" aria-label={t('appearance.preview.ariaLabel')}>
          <div className="appearance-v2-preview-head">
            <span className="appearance-v2-preview-label">{t('appearance.preview.label')}</span>
            <span className="appearance-v2-preview-meta">
              {t('appearance.preview.meta', {
                bodySize: activeSizeMeta.value,
                codeSize: activeSizeMeta.codeSize,
                fontLabel: t(activeFontKeys.label),
              })}
            </span>
          </div>
          <p className="appearance-v2-preview-body">{t('appearance.preview.body')}</p>
          <pre className="appearance-v2-preview-code">
            <code>{`memory_hub(action="write", target="reflection", trigger="${t('appearance.preview.codeTrigger')}")`}</code>
          </pre>
        </div>
      </section>

      {/* ── 卡片 4：界面整体缩放 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-card-title">{t('appearance.zoom.title')}</div>
            <div className="tts-v2-sub-desc">
              {t('appearance.zoom.descPrefix')}{' '}
              <kbd className="appearance-v2-kbd">Ctrl</kbd>+<kbd className="appearance-v2-kbd">+</kbd> /{' '}
              <kbd className="appearance-v2-kbd">-</kbd> / <kbd className="appearance-v2-kbd">0</kbd>{' '}
              {t('appearance.zoom.descSuffix')}
            </div>
          </div>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('appearance.zoom.ariaLabel')}>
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
