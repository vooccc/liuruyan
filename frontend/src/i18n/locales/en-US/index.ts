import type { TranslationDict } from '../zh-CN'
import { appearanceEnUS } from './appearance'
import { canvasEnUS } from './canvas'
import { chatEnUS } from './chat'
import { chatExtraEnUS } from './chatExtra'
import { collabEnUS } from './collab'
import { commonEnUS } from './common'
import { computeAccountsEnUS } from './computeAccounts'
import { memoryEnUS } from './memory'
import { modalsEnUS } from './modals'
import { providersEnUS } from './providers'
import { settingsEnUS } from './settings'
import { settingsConnectEnUS } from './settingsConnect'
import { settingsCoreEnUS } from './settingsCore'
import { settingsOpsEnUS } from './settingsOps'
import { shellEnUS } from './shell'
import { sidebarEnUS } from './sidebar'
import { workshopEnUS } from './workshop'
import { workspaceEnUS } from './workspace'

export const enUS: TranslationDict = {
  ...commonEnUS,
  ...shellEnUS,
  ...settingsEnUS,
  ...appearanceEnUS,
  ...canvasEnUS,
  ...sidebarEnUS,
  ...chatEnUS,
  ...modalsEnUS,
  ...workspaceEnUS,
  ...providersEnUS,
  ...collabEnUS,
  ...workshopEnUS,
  ...memoryEnUS,
  ...chatExtraEnUS,
  ...settingsCoreEnUS,
  ...settingsConnectEnUS,
  ...settingsOpsEnUS,
  ...computeAccountsEnUS,
}
