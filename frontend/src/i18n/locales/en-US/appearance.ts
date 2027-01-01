import type { appearanceZhCN } from '../zh-CN/appearance'

export const appearanceEnUS: Record<keyof typeof appearanceZhCN, string> = {
  'appearance.title': 'Appearance & Display',
  'appearance.subtitle': 'Customize language, theme, chat typography, and UI zoom. Changes take effect immediately across all windows.',
  'appearance.reset': 'Reset defaults',
  'appearance.resetTitle': 'Restore default font size, font family, and 100% zoom',

  'appearance.language.title': 'Interface Language',
  'appearance.language.desc': 'Switch the workbench language across all windows. English is rolling out incrementally—untranslated text automatically falls back to Chinese.',
  'appearance.language.ariaLabel': 'Interface Language',
  'appearance.language.system': 'System',
  'appearance.language.zhCN': '简体中文',
  'appearance.language.enUS': 'English',
  'appearance.language.beta': 'Beta',
  'appearance.language.systemDetected': 'Detected from system: {locale}',

  'appearance.theme.title': 'Color Theme',
  'appearance.theme.desc': 'Warm paper light or quiet ink dark, synced in real time with the bottom-left shortcut.',
  'appearance.theme.ariaLabel': 'Color Theme',
  'appearance.theme.light': 'Light',
  'appearance.theme.dark': 'Dark',

  'appearance.fontSize.title': 'Chat Font Size',
  'appearance.fontSize.desc': 'Adjusts message body and code block sizes in 1:1 chats and Roundtable without shifting toolbars.',
  'appearance.fontSize.ariaLabel': 'Chat Font Size',
  'appearance.fontSize.14': 'Compact',
  'appearance.fontSize.16': 'Default',
  'appearance.fontSize.17': 'Comfort',
  'appearance.fontSize.18': 'Large',

  'appearance.bodyFont.title': 'Reading Font Style',
  'appearance.bodyFont.ariaLabel': 'Reading Font Style',
  'appearance.bodyFont.system.label': 'System',
  'appearance.bodyFont.system.desc': 'Segoe UI / PingFang / Microsoft YaHei — sharpest rendering on Windows and HiDPI screens',
  'appearance.bodyFont.noto.label': 'Noto Sans',
  'appearance.bodyFont.noto.desc': 'Inter + Noto Sans SC variable weights for balanced CJK and Latin typography',
  'appearance.bodyFont.serif.label': 'Book Serif',
  'appearance.bodyFont.serif.desc': 'Editorial serif texture suited for long-form reading, writing, and companion chats',

  'appearance.preview.ariaLabel': 'Chat typography preview',
  'appearance.preview.label': 'Live Preview',
  'appearance.preview.meta': 'Body {bodySize}px · Code {codeSize}px · {fontLabel}',
  'appearance.preview.body': 'Many minds, one workspace. Adjusting font size and typeface immediately updates both 1:1 replies and Roundtable discussions.',
  'appearance.preview.codeTrigger': 'typography_check',

  'appearance.zoom.title': 'Interface Zoom',
  'appearance.zoom.ariaLabel': 'Interface Zoom',
  'appearance.zoom.descPrefix': 'Tailor scaling for 4K displays or compact laptops; press',
  'appearance.zoom.descSuffix': 'anytime.',
}
