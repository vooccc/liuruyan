import type { shellZhCN } from '../zh-CN/shell'

export const shellEnUS: Record<keyof typeof shellZhCN, string> = {
  'app.name': 'Ruyan AI',
  'window.minimize': 'Minimize',
  'window.maximize': 'Maximize',
  'window.restore': 'Restore',
  'window.close': 'Close',

  'rail.ariaLabel': 'Primary view switcher',
  'rail.navAriaLabel': 'View navigation',
  'rail.companions': 'Companions',
  'rail.roundtable': 'Roundtable',
  'rail.switchToLight': 'Switch to light theme',
  'rail.switchToDark': 'Switch to dark theme',
  'rail.feedback': 'Community & Feedback',
  'rail.settings': 'Settings',
  'rail.closeSettings': 'Close settings',
  'rail.runningBadge': '{count} running',

  'header.collapseSidebar': 'Collapse sidebar',
  'header.expandSidebar': 'Expand sidebar',
  'header.defaultWorkspace': 'Chat Workspace',
  'header.sendToCouncilTitle': 'Bring this conversation & workspace to Roundtable for review',
  'header.sendToCouncilAria': 'Send to Roundtable',
  'header.memoryBrowser': 'Memory Browser',
  'header.cronJobs': 'Scheduled Tasks',

  'shell.backendOffline': 'Local backend is offline, waiting to reconnect…',
  'shell.backendExited': 'Local backend exited unexpectedly, attempting automatic restart…',
  'shell.rechecking': 'Checking…',
  'shell.retryNow': 'Retry now',
  'shell.loadingUi': 'Loading interface...',
  'shell.loadingRoundtable': 'Loading Roundtable list...',
  'shell.loadingSettings': 'Loading Settings...',
  'shell.loadingCollab': 'Loading collaboration view...',
  'shell.loadingMemory': 'Loading Memory panel...',
  'shell.loadingCron': 'Loading Scheduled Tasks...',

  'shell.roundtableEmptyTitle': 'Roundtable',
  'shell.roundtableEmptyDesc': 'Select a collaboration session from the left, or start a new one',
  'shell.roundtableEmptyTip': 'Roundtable brings two or more agents together in one session',

  'shell.splashConnect': 'Connecting to local engine',
  'shell.splashLoad': 'Loading agents and sessions',
  'shell.splashReady': 'Workspace ready',

  'shell.orphanSessionsTitle': 'Orphaned sessions found',
  'shell.orphanSessionsDesc': 'Found {count} sessions with invalid agent ownership. Hidden from the sidebar—please delete or review.',

  'shell.windowTitle.memory': 'Memory Browser',
  'shell.windowTitle.createAgent': 'Create Agent',
  'shell.windowTitle.workshop': 'Character Workshop',

  'shell.handoffSentTitle': 'Dispatched and switched back to 1:1 chat',
  'shell.handoffDraftTitle': 'Brief inserted into 1:1 chat draft',
}
