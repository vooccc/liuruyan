import type { sidebarZhCN } from '../zh-CN/sidebar'

export const sidebarEnUS: Record<keyof typeof sidebarZhCN, string> = {
  'sidebar.searchPlaceholder': 'Search',
  'sidebar.clearSearch': 'Clear search',
  'sidebar.newAgent': 'New Agent',
  'sidebar.exportImport': 'Import / Export Data',
  'sidebar.exportImportTitle': 'Export agents or global memory as ZIP, or merge a ZIP backup locally',

  'sidebar.searchHitsHeader': 'Conversations & Messages',
  'sidebar.searching': 'Searching…',
  'sidebar.roundtable': 'Roundtable',
  'sidebar.untitledSession': 'Untitled chat',
  'sidebar.noMatches': 'No matching agents or conversations',

  'sidebar.dragToReorder': 'Drag to reorder',
  'sidebar.acpEngineTitle': 'ACP Native Engine: {engine}',
  'sidebar.sessionCountTitle': '{count} conversations',
  'sidebar.moreActions': 'More actions',
  'sidebar.collapseSessions': 'Collapse sessions',
  'sidebar.expandSessions': 'Expand sessions',

  'sidebar.updatedAt': '{title}\nUpdated {time}',
  'sidebar.collabTag': 'Collab',
  'sidebar.collabWorkbench': 'Collaboration',
  'sidebar.rename': 'Rename',
  'sidebar.copyTranscriptPath': 'Copy transcript file path',
  'sidebar.copyFolderPath': 'Copy session folder path',
  'sidebar.pathCopiedToast': 'Copied: {path}',
  'sidebar.openSessionFolder': 'Open session folder',
  'sidebar.collapseMore': 'Show less',
  'sidebar.expandMore': 'Show more ({count})',
  'sidebar.newChat': 'New Chat',

  'sidebar.menu.changeAvatar': 'Change Avatar',
  'sidebar.menu.configureAcp': 'Configure External Agent',
  'sidebar.menu.workshop': 'Character Workshop',
  'sidebar.menu.openFolder': 'Open Folder',
  'sidebar.menu.deleteAgent': 'Delete Agent',

  'sidebar.avatar.current': 'Current Avatar',
  'sidebar.avatar.loading': 'Loading avatar templates...',
  'sidebar.avatar.loadFailed': 'Unable to load avatar templates. Check if the backend is running.',
  'sidebar.avatar.clickRetry': 'Click to retry',
  'sidebar.avatar.empty': 'No avatar templates available',
  'sidebar.avatar.uploadCustom': 'Upload Custom Avatar',
  'sidebar.avatar.imageLoadFailed': 'Failed to load image',

  'sidebar.editAgent.title': 'Edit Agent',
  'sidebar.editAgent.nameLabel': 'Name',
  'sidebar.editAgent.namePlaceholder': 'Agent name',
  'sidebar.editAgent.descLabel': 'Description',
  'sidebar.editAgent.descPlaceholder': 'One-line description',

  'sidebar.confirm.removeAcpTitle': 'Remove External Agent',
  'sidebar.confirm.removeAcpMsg': 'Remove this external agent? Its existing conversation history will be kept.',
  'sidebar.confirm.deleteAgentTitle': 'Delete Agent',
  'sidebar.confirm.deleteAgentMsg': 'Delete this agent? Its conversations will not be deleted.',
  'sidebar.confirm.deleteSessionTitle': 'Delete Conversation',
  'sidebar.confirm.deleteSessionMsg': 'Delete this conversation? This action cannot be undone.',

  'sidebar.alert.sessionInvalid': 'This conversation is unavailable and has been removed from the list.',
  'sidebar.alert.deleteFailed': 'Delete failed: {error}',

  'sidebar.defaultAssistant': 'Assistant',
  'sidebar.newChatTitle': 'New Chat',
  'sidebar.chatWithAgentTitle': 'Chat with {name}',
}
