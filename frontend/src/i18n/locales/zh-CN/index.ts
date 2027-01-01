import { appearanceZhCN } from './appearance'
import { canvasZhCN } from './canvas'
import { chatZhCN } from './chat'
import { chatExtraZhCN } from './chatExtra'
import { collabZhCN } from './collab'
import { commonZhCN } from './common'
import { computeAccountsZhCN } from './computeAccounts'
import { memoryZhCN } from './memory'
import { modalsZhCN } from './modals'
import { providersZhCN } from './providers'
import { settingsZhCN } from './settings'
import { settingsConnectZhCN } from './settingsConnect'
import { settingsCoreZhCN } from './settingsCore'
import { settingsOpsZhCN } from './settingsOps'
import { shellZhCN } from './shell'
import { sidebarZhCN } from './sidebar'
import { workshopZhCN } from './workshop'
import { workspaceZhCN } from './workspace'

export const zhCN = {
  ...commonZhCN,
  ...shellZhCN,
  ...settingsZhCN,
  ...appearanceZhCN,
  ...canvasZhCN,
  ...sidebarZhCN,
  ...chatZhCN,
  ...modalsZhCN,
  ...workspaceZhCN,
  ...providersZhCN,
  ...collabZhCN,
  ...workshopZhCN,
  ...memoryZhCN,
  ...chatExtraZhCN,
  ...settingsCoreZhCN,
  ...settingsConnectZhCN,
  ...settingsOpsZhCN,
  ...computeAccountsZhCN,
} as const

export type TranslationKey = keyof typeof zhCN
export type TranslationDict = Record<TranslationKey, string>
