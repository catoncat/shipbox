import { sourceLabels } from '../../core/src/delivery.ts';
export type WidgetLocale = 'en' | 'zh';
export type WidgetLocaleOption = 'auto' | WidgetLocale;

export type I18nHistoryFilter = 'all' | 'active' | 'needs_info' | 'closed';
export type I18nHistoryKindFilter = 'all' | 'feedback' | 'requirement';

export interface WidgetStrings {
  // Launcher & Dock
  readonly launcherAriaLabel: string;
  readonly launcherMark: string;
  readonly launcherMarkTip: string;
  readonly launcherReq: string;
  readonly launcherReqTip: string;
  readonly launcherHistory: string;
  readonly launcherDrafts: string;
  readonly launcherSheetTip: string;
  readonly dockAriaLabel: string;
  readonly dockModeAriaLabel: string;
  readonly dockBrowse: string;
  readonly dockBrowseTip: string;
  readonly dockMark: string;
  readonly dockMarkTip: string;
  readonly dockDelay: string;
  readonly dockDelayTip: string;
  readonly dockUndo: string;
  readonly dockUndoTip: string;
  readonly dockRedo: string;
  readonly dockRedoTip: string;
  readonly dockTargetReq: string;
  readonly dockTargetFollowupPrefix: string;
  readonly dockFinishReq: string;
  readonly dockFinishFollowup: string;
  readonly dockFeedback: string;
  readonly dockSheetTip: string;
  readonly dockClose: string;
  readonly countdownHint: string;

  // Stage popover & annotations
  readonly stagePopHint: string;
  readonly stagePopPlaceholder: string;
  readonly stagePopDelete: string;
  readonly stagePopSave: string;
  readonly stagePopSendNow: string;
  readonly stagePopSaveTarget: string;
  readonly stageBoxAddNote: string;
  readonly stageBoxDeleteAria: string;
  readonly stageHoverClickHint: string;

  // Sheet chrome & tabs
  readonly sheetAriaLabel: string;
  readonly sheetCloseTip: string;
  readonly sheetCloseAria: string;
  readonly sheetGuideTip: string;
  readonly sheetGuideAria: string;
  readonly lightboxAlt: string;
  readonly tabCart: string;
  readonly tabReq: string;
  readonly tabHistory: string;

  // Shared actions & labels
  readonly actionMarkPage: string;
  readonly actionAttachFile: string;
  readonly actionAddText: string;
  readonly actionSend: string;
  readonly actionSending: string;
  /** Audience toggle label when the submission's group viewers (e.g. store manager) can see it. */
  readonly audienceGroup: string;
  readonly audienceAdmins: string;
  readonly audienceTipToAdmins: string;
  readonly audienceTipToGroup: string;
  readonly actionRemove: string;
  readonly actionRetry: string;
  readonly currentPageFallback: string;
  readonly uploadedImageLabel: string;
  readonly attachmentLabel: string;
  readonly attachmentPrefix: string;
  readonly screenshotPrefix: string;
  readonly textIdeaLabel: string;
  readonly imagePreviewAlt: string;
  readonly viewFullImageTip: string;

  // Cart pane
  readonly cartEmptyTitle: string;
  readonly cartOverallPlaceholder: string;
  readonly cartTextPlaceholder: string;
  readonly cartItemPlaceholder: string;
  readonly cartSendAll: string;

  // Requirement pane
  readonly reqBanner: string;
  readonly reqNewHeading: string;
  readonly reqTitlePlaceholder: string;
  readonly reqBodyPlaceholder: string;
  readonly reqMarkPage: string;
  readonly reqSubmit: string;
  readonly reqSubmitting: string;
  readonly reqExistingHeading: string;
  readonly reqLoading: string;
  readonly reqEmpty: string;
  readonly reqContributors: string;
  readonly reqMessageCountOne: string;
  readonly reqMessageCountMany: string;

  // History pane & filters
  readonly historyScopeAria: string;
  readonly historyScopeSelf: string;
  readonly historyScopeGroup: string;
  readonly historyScopeTeam: string;
  readonly historyGroupFilterAria: string;
  readonly historyAllGroups: string;
  readonly historySourceFilterAria: string;
  readonly historySourceFilterTip: string;
  readonly historyAllSources: string;
  readonly historyKindAria: string;
  readonly historyStatusAria: string;
  readonly filterAll: string;
  readonly filterActive: string;
  readonly filterNeedsInfo: string;
  readonly filterClosed: string;
  readonly kindFeedback: string;
  readonly kindRequirement: string;
  readonly historySortTip: string;
  readonly historySortUpdated: string;
  readonly historySortCreated: string;
  readonly historyUnreadAria: string;
  readonly historyUnreadCount: string;
  readonly historyMarkAllRead: string;
  readonly reqBadgeShort: string;
  readonly historyContributors: string;
  readonly historyLoadingSelf: string;
  readonly historyLoadingTeam: string;
  readonly historyLoadErrorTitle: string;
  readonly historyEmptyGroupTitle: string;
  readonly historyEmptyTeamTitle: string;
  readonly historyEmptyTeamDesc: string;
  readonly historyEmptySelfTitle: string;
  readonly historyEmptySelfDesc: string;
  readonly historyEmptyFilteredAll: string;
  readonly historyEmptyFiltered: string;
  readonly historyKindNounFeedback: string;
  readonly historyKindNounRequirement: string;
  readonly historyResetFilter: string;

  // Status labels
  readonly statusNeedsInfo: string;
  readonly statusNeedsInfoTeam: string;
  readonly statusInProgress: string;
  readonly statusOpen: string;
  readonly confirmResolution: string;
  readonly requestPublic: string;
  readonly statusResolved: string;
  readonly statusWontfix: string;
  readonly reqStatusOpen: string;
  readonly reqStatusInProgress: string;
  readonly reqStatusNeedsInfo: string;
  readonly reqStatusResolved: string;
  readonly reqStatusWontfix: string;

  // Detail pane
  readonly loadingTitle: string;
  readonly detailLoading: string;
  readonly detailBackAria: string;
  readonly reqBadgeDetail: string;
  readonly detailViewInRequirements: string;
  readonly detailFollowupMark: string;
  readonly detailReplyPlaceholder: string;
  readonly detailReplyReqPlaceholder: string;
  readonly detailReplyTeamPlaceholder: string;
  readonly detailResolvedReqLabel: string;
  readonly detailResolvedLabel: string;
  readonly detailWontfixLabel: string;
  readonly detailInProgressLabel: string;
  readonly detailReceived: string;
  readonly detailReleaseNoteLabel: string;
  readonly detailReleaseNoteFallback: string;
  readonly authorSelf: string;
  readonly authorTeammate: string;
  readonly deliveryAudienceShop: string;
  readonly deliveryAudienceManagers: string;
  readonly deliveryAudienceBrand: string;
  readonly deliveryAudienceBrandManagers: string;
  readonly deliveryOffered: string;
  readonly deliveryPin: string;
  readonly deliveryRunning: string;
  readonly deliveryCreated: string;
  readonly deliveryFailed: string;
  readonly deliveryCreate: string;
  readonly deliveryEdit: string;
  readonly deliveryOpen: string;

  // Notifications
  readonly notifBadgeNeedsInfo: string;
  readonly notifBadgeResolved: string;
  readonly notifBadgeWontfix: string;
  readonly notifBadgeInProgress: string;
  readonly notifBadgeReply: string;
  readonly notifSummaryNeedsInfo: string;
  readonly notifSummaryResolved: string;
  readonly notifSummaryWontfix: string;
  readonly notifSummaryInProgress: string;
  readonly notifSummaryReply: string;
  readonly notifCloseAria: string;
  readonly notifFooter: string;
  readonly notifDefaultTitle: string;
  readonly notifExtraUpdates: string;

  // Toasts & validation
  readonly toastCapturing: string;
  readonly toastCaptureFallback: string;
  readonly toastMarkHint: string;
  readonly toastFrozenHotkey: string;
  readonly toastFrozenDelay: string;
  readonly toastRemovedUndoable: string;
  readonly toastRemoved: string;
  readonly toastFileAdded: string;
  readonly toastFilesAdded: string;
  readonly toastUndone: string;
  readonly toastRedone: string;
  readonly toastFeedbackSent: string;
  readonly toastReqSent: string;
  readonly toastFollowupMarkHint: string;
  readonly toastConfirmed: string;
  readonly toastChanged: string;
  readonly toastFollowupSent: string;
  readonly warnUnsupportedFile: string;
  readonly warnFileTooLarge: string;
  readonly validationEmptyCart: string;
  readonly validationEmptyText: string;
  readonly validationMissingNote: string;
  readonly validationReqMissingWithFiles: string;
  readonly validationReqEmpty: string;
  readonly validationFollowupEmpty: string;
  readonly defaultFeedbackTitle: string;

  // API errors
  readonly apiErrRateLimited: string;
  readonly apiErrTooLarge: string;
  readonly apiErrUnsupportedFile: string;
  readonly apiErrAuth: string;
  readonly apiErrNetwork: string;
  readonly apiErrGeneric: string;

  // Relative time
  readonly timeJustNow: string;
  readonly timeMinutesAgo: string;
  readonly timeToday: string;
  readonly timeYesterday: string;
  readonly timeUpdated: string;
  readonly timeCreated: string;
}

export const EN_STRINGS: Readonly<WidgetStrings> = {
  launcherAriaLabel: 'Feedback',
  launcherMark: 'Annotate',
  launcherMarkTip: 'Annotate this page',
  launcherReq: 'Request',
  launcherReqTip: 'Submit a request or notes without screenshot',
  launcherHistory: 'My feedback',
  launcherDrafts: 'Drafts',
  launcherSheetTip: 'View my feedback and updates',
  dockAriaLabel: 'Feedback toolbar',
  dockModeAriaLabel: 'Browse or annotate mode',
  dockBrowse: 'Browse',
  dockBrowseTip: 'Return to normal page navigation',
  dockMark: 'Annotate',
  dockMarkTip: 'Freeze screen and click an element or drag to highlight',
  dockDelay: '3s',
  dockDelayTip: 'Freeze screen in 3s for menus or hovers (Alt+Shift+F)',
  dockUndo: 'Undo',
  dockUndoTip: 'Undo (⌘Z)',
  dockRedo: 'Redo',
  dockRedoTip: 'Redo (⌘⇧Z)',
  dockTargetReq: 'Request visual',
  dockTargetFollowupPrefix: 'Attach',
  dockFinishReq: 'Done',
  dockFinishFollowup: 'Done',
  dockFeedback: 'Drafts',
  dockSheetTip: 'Review and send current annotations',
  dockClose: 'Cancel',
  countdownHint: 'Open the menu or hover target to capture',

  stagePopHint: '⌘⏎ Mark another',
  stagePopPlaceholder: 'What is wrong, or what should change…',
  stagePopDelete: 'Delete',
  stagePopSave: 'Mark another',
  stagePopSendNow: 'Send now',
  stagePopSaveTarget: 'Save capture',
  stageBoxAddNote: 'Click to add a note',
  stageBoxDeleteAria: 'Delete annotation',
  stageHoverClickHint: 'Click to select',

  sheetAriaLabel: 'Feedback center',
  sheetCloseTip: 'Close panel',
  sheetCloseAria: 'Close',
  sheetGuideTip: 'Writing tips & triage guide',
  sheetGuideAria: 'Guide',
  lightboxAlt: 'Screenshot preview',
  tabCart: 'Drafts',
  tabReq: 'Requests',
  tabHistory: 'History',

  actionMarkPage: 'Annotate page',
  actionAttachFile: 'Attach',
  actionAddText: 'Text note',
  actionSend: 'Send',
  actionSending: 'Sending…',
  audienceGroup: 'Your group lead can see',
  audienceAdmins: 'Admins only',
  audienceTipToAdmins: 'Click to make this visible only to you and admins',
  audienceTipToGroup: 'Click to let your group lead see this too',
  actionRemove: 'Remove',
  actionRetry: 'Retry',
  currentPageFallback: 'Current page',
  uploadedImageLabel: 'Uploaded image',
  attachmentLabel: 'Attachment',
  attachmentPrefix: 'File',
  screenshotPrefix: 'Shot',
  textIdeaLabel: 'Text note',
  imagePreviewAlt: 'Image preview',
  viewFullImageTip: 'Click to view full size',

  cartEmptyTitle: 'No draft items',
  cartOverallPlaceholder: 'Add an overall summary (required if items lack notes; drop files or ⌘V images)',
  cartTextPlaceholder: 'Describe the issue or idea…',
  cartItemPlaceholder: 'Add a note for this item (or use the summary below)…',
  cartSendAll: 'Send all',

  reqBanner: 'Saved as a product request for ongoing notes and files. Does not change live features immediately.',
  reqNewHeading: 'New request',
  reqTitlePlaceholder: 'Title (optional)',
  reqBodyPlaceholder: 'Describe the idea, context, or problem. Drop files or ⌘V images.',
  reqMarkPage: 'Annotate page',
  reqSubmit: 'Submit request',
  reqSubmitting: 'Submitting…',
  reqExistingHeading: 'Add to existing requests',
  reqLoading: 'Loading requests…',
  reqEmpty: 'No active requests yet. Add the first one above.',
  reqContributors: '{count} people',
  reqMessageCountOne: '{count} note',
  reqMessageCountMany: '{count} notes',

  historyScopeAria: 'Feedback scope',
  historyScopeSelf: 'Mine',
  historyScopeGroup: 'Group',
  historyScopeTeam: 'Team',
  historyGroupFilterAria: 'Filter by group',
  historyAllGroups: 'All groups',
  historySourceFilterAria: 'Filter by source',
  historySourceFilterTip: 'Filter by source',
  historyAllSources: 'All sources',
  historyKindAria: 'Filter by type',
  historyStatusAria: 'Filter by status',
  filterAll: 'All',
  filterActive: 'Active',
  filterNeedsInfo: 'Needs reply',
  filterClosed: 'Closed',
  kindFeedback: 'Feedback',
  kindRequirement: 'Requests',
  historySortTip: 'Switch between updated and submitted time',
  historySortUpdated: 'Updated',
  historySortCreated: 'Created',
  historyUnreadAria: 'Unread update',
  historyUnreadCount: '{count} unread',
  historyMarkAllRead: 'Mark all as read',
  reqBadgeShort: 'Request',
  historyContributors: '{count} participants',
  historyLoadingSelf: 'Loading history…',
  historyLoadingTeam: 'Loading team feedback…',
  historyLoadErrorTitle: 'Could not load history',
  historyEmptyGroupTitle: 'No group feedback yet',
  historyEmptyTeamTitle: 'No team feedback yet',
  historyEmptyTeamDesc: 'Updates from teammates will appear here so everyone can follow along.',
  historyEmptySelfTitle: 'No feedback yet',
  historyEmptySelfDesc: 'Use Annotate page below to capture an issue. Progress will sync here.',
  historyEmptyFilteredAll: 'No {kind} yet',
  historyEmptyFiltered: 'No {kind} in {filter}',
  historyKindNounFeedback: 'feedback',
  historyKindNounRequirement: 'requests',
  historyResetFilter: 'Show all',

  statusNeedsInfo: 'Needs your reply',
  statusNeedsInfoTeam: 'Needs reply',
  statusInProgress: 'In progress',
  statusOpen: 'Received',
  confirmResolution: 'That solved it',
  requestPublic: 'Request a shared feature',
  statusResolved: 'Resolved',
  statusWontfix: 'Closed',
  reqStatusOpen: 'Recorded',
  reqStatusInProgress: 'Planned',
  reqStatusNeedsInfo: 'Needs detail',
  reqStatusResolved: 'Shipped',
  reqStatusWontfix: 'Deferred',

  loadingTitle: 'Loading…',
  detailLoading: 'Loading details…',
  detailBackAria: 'Back to list',
  reqBadgeDetail: 'Request',
  detailViewInRequirements: 'View in requests',
  detailFollowupMark: 'Capture page',
  detailReplyPlaceholder: 'Reply or add more context…',
  detailReplyReqPlaceholder: 'Add more details, drop files, or ⌘V images…',
  detailReplyTeamPlaceholder: 'Add context or confirm (posted under your name)…',
  detailResolvedReqLabel: 'Release note',
  detailResolvedLabel: 'Resolution',
  detailWontfixLabel: 'Status note',
  detailInProgressLabel: 'Progress',
  detailReceived: 'Your feedback is saved. You can add details here and follow updates in this conversation.',
  detailReleaseNoteLabel: 'Release note',
  detailReleaseNoteFallback: 'View corresponding release note',
  authorSelf: 'Me',
  authorTeammate: 'Teammate',
  deliveryAudienceShop: 'Suggested later for your store',
  deliveryAudienceManagers: 'Suggested later for your store managers',
  deliveryAudienceBrand: 'Suggested later for the whole company',
  deliveryAudienceBrandManagers: 'Suggested later for all company managers',
  deliveryOffered: 'Uses your data access · Only you can see it at first',
  deliveryPin: 'Suggested for your sidebar',
  deliveryRunning: 'Creating…',
  deliveryCreated: 'Created',
  deliveryFailed: 'Not finished, sent back for checking',
  deliveryCreate: 'Create it for me',
  deliveryEdit: 'Adjust the plan',
  deliveryOpen: 'Open workspace',

  notifBadgeNeedsInfo: 'Needs your reply',
  notifBadgeResolved: 'Feedback resolved',
  notifBadgeWontfix: 'Status update',
  notifBadgeInProgress: 'In progress',
  notifBadgeReply: 'New reply',
  notifSummaryNeedsInfo: 'More info requested. Click to reply.',
  notifSummaryResolved: 'Your report has been resolved. Click to view details.',
  notifSummaryWontfix: 'A status note was added. Click to view.',
  notifSummaryInProgress: 'Work has started. Click to check progress.',
  notifSummaryReply: 'You have a new reply. Click to view.',
  notifCloseAria: 'Dismiss notification',
  notifFooter: 'View details →',
  notifDefaultTitle: 'Feedback',
  notifExtraUpdates: '+{count} more',

  toastCapturing: 'Freezing screen…',
  toastCaptureFallback: "Couldn't freeze screenshot; you can still annotate or click Annotate to retry",
  toastMarkHint: 'Click what looks wrong, or drag a box',
  toastFrozenHotkey: 'Screen frozen',
  toastFrozenDelay: 'Screen frozen. Drag to highlight.',
  toastRemovedUndoable: 'Removed (⌘Z to undo)',
  toastRemoved: 'Removed',
  toastFileAdded: 'Added 1 attachment',
  toastFilesAdded: 'Added {count} attachments',
  toastUndone: 'Undone',
  toastRedone: 'Redone',
  toastFeedbackSent: 'Sent. You will be notified of replies or updates.',
  toastReqSent: 'Saved to requests. You can add more notes anytime.',
  toastFollowupMarkHint: 'Navigate to the target page, then click Annotate or 3s.',
  toastConfirmed: 'Confirmed as resolved',
  toastChanged: 'The conversation changed. Check the latest reply.',
  toastFollowupSent: 'Reply sent',
  warnUnsupportedFile: 'Unsupported .{ext} file',
  warnFileTooLarge: '{name} exceeds the {limit} limit',
  validationEmptyCart: 'No draft items to send',
  validationEmptyText: 'Describe the issue or idea before sending',
  validationMissingNote: 'Add a brief note so we can locate the issue',
  validationReqMissingWithFiles: 'Add a brief description or title for this request',
  validationReqEmpty: 'Enter a request description or title first',
  validationFollowupEmpty: 'Enter a reply before sending',
  defaultFeedbackTitle: '{page} feedback',

  apiErrRateLimited: 'Too many requests. Try again shortly.',
  apiErrTooLarge: 'File exceeds the 5 MB limit',
  apiErrUnsupportedFile: 'Unsupported or invalid file',
  apiErrAuth: 'Verification failed. Refresh the page and retry.',
  apiErrNetwork: 'Connection failed. Check your network and retry.',
  apiErrGeneric: 'Request failed. Try again shortly.',

  timeJustNow: 'Just now',
  timeMinutesAgo: '{n}m ago',
  timeToday: 'Today',
  timeYesterday: 'Yesterday',
  timeUpdated: 'Updated',
  timeCreated: 'Submitted',
};

export const ZH_STRINGS: Readonly<WidgetStrings> = {
  launcherAriaLabel: '反馈',
  launcherMark: '标注',
  launcherMarkTip: '框选标注当前页',
  launcherReq: '写想法',
  launcherReqTip: '写新功能或还没想全的事，可以慢慢补充',
  launcherHistory: '我的反馈',
  launcherDrafts: '待发送',
  launcherSheetTip: '查看我的反馈与处理进度',
  dockAriaLabel: '反馈工具条',
  dockModeAriaLabel: '浏览或标注模式',
  dockBrowse: '浏览',
  dockBrowseTip: '切回页面正常点击与切页',
  dockMark: '标注',
  dockMarkTip: '定格画面，悬停单击控件或拖拽画框',
  dockDelay: '3s',
  dockDelayTip: '3 秒后定格画面（抓悬停卡片或右键菜单，也可按 Alt+Shift+F）',
  dockUndo: '撤销',
  dockUndoTip: '撤销 (⌘Z)',
  dockRedo: '重做',
  dockRedoTip: '重做 (⌘⇧Z)',
  dockTargetReq: '想法配图',
  dockTargetFollowupPrefix: '补图',
  dockFinishReq: '完成配图',
  dockFinishFollowup: '完成补图',
  dockFeedback: '待发送',
  dockSheetTip: '查看并发送本次已标注的问题',
  dockClose: '取消',
  countdownHint: '请打开要截的菜单或悬停卡片',

  stagePopHint: '⌘⏎ 再标一处',
  stagePopPlaceholder: '哪里不对，或想改成什么样…',
  stagePopDelete: '删除',
  stagePopSave: '再标一处',
  stagePopSendNow: '立即发送',
  stagePopSaveTarget: '保存补图',
  stageBoxAddNote: '点击添加说明',
  stageBoxDeleteAria: '删除标注',
  stageHoverClickHint: '单击选中',

  sheetAriaLabel: '反馈中心',
  sheetCloseTip: '关闭面板',
  sheetCloseAria: '关闭',
  sheetGuideTip: '使用指南',
  sheetGuideAria: '使用指南',
  lightboxAlt: '反馈截图预览',
  tabCart: '待发送',
  tabReq: '新想法',
  tabHistory: '反馈记录',

  actionMarkPage: '标注当前页',
  actionAttachFile: '传附件',
  actionAddText: '纯文字',
  actionSend: '发送',
  actionSending: '发送中…',
  audienceGroup: '本组负责人可见',
  audienceAdmins: '仅管理员可见',
  audienceTipToAdmins: '点一下改为仅你和管理员可见',
  audienceTipToGroup: '点一下改回本组负责人也可见',
  actionRemove: '移除',
  actionRetry: '重试',
  currentPageFallback: '当前页面',
  uploadedImageLabel: '上传图片',
  attachmentLabel: '附件',
  attachmentPrefix: '附件',
  screenshotPrefix: '截图',
  textIdeaLabel: '纯文字想法',
  imagePreviewAlt: '图片预览',
  viewFullImageTip: '点击查看大图',

  cartEmptyTitle: '暂无待发送反馈',
  cartOverallPlaceholder: '补充整体说明（各条未填说明时必填，支持拖入文件或 ⌘V 贴图）',
  cartTextPlaceholder: '请写下具体问题或想法…',
  cartItemPlaceholder: '请补充说明这里的问题（或填下方整体说明）…',
  cartSendAll: '发送全部',

  reqBanner: '新功能，或资料还没备齐的事，写在这里。写到一半会留着，提交后也能一直补充，不会马上开工',
  reqNewHeading: '写一个新想法',
  reqTitlePlaceholder: '起个名字（可选）',
  reqBodyPlaceholder: '想要什么，给谁用，现在是怎么做的。可以拖入文件或 ⌘V 贴图',
  reqMarkPage: '顺手标注当前页',
  reqSubmit: '提交想法',
  reqSubmitting: '提交中…',
  reqExistingHeading: '接着补充之前的想法',
  reqLoading: '正在读取…',
  reqEmpty: '还没有想法，在上方写下第一条',
  reqContributors: '{count}人',
  reqMessageCountOne: '{count}条',
  reqMessageCountMany: '{count}条',

  historyScopeAria: '反馈范围',
  historyScopeSelf: '我的',
  historyScopeGroup: '本组',
  historyScopeTeam: '全员',
  historyGroupFilterAria: '按分组筛选',
  historyAllGroups: '全部分组',
  historySourceFilterAria: '按来源筛选',
  historySourceFilterTip: '按来源筛选',
  historyAllSources: '全部来源',
  historyKindAria: '类型筛选',
  historyStatusAria: '状态筛选',
  filterAll: '全部',
  filterActive: '进行中',
  filterNeedsInfo: '待回复',
  filterClosed: '已结束',
  kindFeedback: '反馈',
  kindRequirement: '想法',
  historySortTip: '切换按更新时间 / 按提交时间排序',
  historySortUpdated: '按更新',
  historySortCreated: '按提交',
  historyUnreadAria: '未读更新',
  historyUnreadCount: '{count} 条未读',
  historyMarkAllRead: '全部已读',
  reqBadgeShort: '想法',
  historyContributors: '{count}人参与',
  historyLoadingSelf: '正在加载反馈记录…',
  historyLoadingTeam: '正在加载团队反馈…',
  historyLoadErrorTitle: '无法获取反馈记录',
  historyEmptyGroupTitle: '本组暂无反馈记录',
  historyEmptyTeamTitle: '团队暂无反馈记录',
  historyEmptyTeamDesc: '同事提交反馈后，这里会统一汇总进展并支持参与补充。',
  historyEmptySelfTitle: '还没有反馈记录',
  historyEmptySelfDesc: '点下方「标注当前页」框选问题，发送后会在这里持续同步进展。',
  historyEmptyFilteredAll: '暂无「{kind}」记录',
  historyEmptyFiltered: '暂无「{filter}」的{kind}',
  historyKindNounFeedback: '反馈',
  historyKindNounRequirement: '想法',
  historyResetFilter: '查看全部',

  statusNeedsInfo: '待你回复',
  statusNeedsInfoTeam: '待回复',
  statusInProgress: '处理中',
  statusOpen: '已收到',
  confirmResolution: '已解决',
  requestPublic: '希望改成公共功能',
  statusResolved: '已解决',
  statusWontfix: '暂不调整',
  reqStatusOpen: '已收录',
  reqStatusInProgress: '推进中',
  reqStatusNeedsInfo: '待补充',
  reqStatusResolved: '已落地',
  reqStatusWontfix: '暂缓',

  loadingTitle: '加载中…',
  detailLoading: '正在读取反馈详情…',
  detailBackAria: '返回列表',
  reqBadgeDetail: '想法',
  detailViewInRequirements: '查看全部想法',
  detailFollowupMark: '去页面补图',
  detailReplyPlaceholder: '回复或继续补充情况…',
  detailReplyReqPlaceholder: '接着补充，可以拖入附件或 ⌘V 贴图…',
  detailReplyTeamPlaceholder: '补充说明或协助确认（将标明你的姓名）…',
  detailResolvedReqLabel: '已落地说明',
  detailResolvedLabel: '处理结果',
  detailWontfixLabel: '处理说明',
  detailInProgressLabel: '当前进展',
  detailReceived: '反馈已保存。你可以在这里补充情况、查看回复和处理进度。',
  detailReleaseNoteLabel: '对应更新说明',
  detailReleaseNoteFallback: '查看本次更新说明',
  authorSelf: '我',
  authorTeammate: '团队成员',
  deliveryAudienceShop: '建议后续共享给本店同事',
  deliveryAudienceManagers: '建议后续共享给本店管理层',
  deliveryAudienceBrand: '建议后续全公司共享',
  deliveryAudienceBrandManagers: '建议后续共享给全公司管理层',
  deliveryOffered: '沿用你的数据权限 · 先仅自己可见',
  deliveryPin: '建议固定到个人侧栏',
  deliveryRunning: '正在创建',
  deliveryCreated: '已创建',
  deliveryFailed: '未完成，已返回核查',
  deliveryCreate: '帮我创建',
  deliveryEdit: '调整方案',
  deliveryOpen: '打开工作台',

  notifBadgeNeedsInfo: '待你回复',
  notifBadgeResolved: '反馈已解决',
  notifBadgeWontfix: '处理说明',
  notifBadgeInProgress: '处理中',
  notifBadgeReply: '反馈新回复',
  notifSummaryNeedsInfo: '需要你补充一点信息，点击快速回复',
  notifSummaryResolved: '你提交的问题已处理，点击查看说明',
  notifSummaryWontfix: '已有新的处理说明，点击查看',
  notifSummaryInProgress: '已开始跟进处理，点击查看进度',
  notifSummaryReply: '收到一条新回复，点击查看详情',
  notifCloseAria: '关闭通知',
  notifFooter: '点击查看详情 →',
  notifDefaultTitle: '问题反馈',
  notifExtraUpdates: '另有 {count} 条更新',

  toastCapturing: '正在定格画面…',
  toastCaptureFallback: '当前页面截屏未能定格；可继续框选说明，或点「标注」重试',
  toastMarkHint: '点一下有问题的地方，也可以拖出一个框',
  toastFrozenHotkey: '已原位定格画面',
  toastFrozenDelay: '已定格当前画面，直接拖拽框选',
  toastRemovedUndoable: '已移除（⌘Z 可撤销）',
  toastRemoved: '已移除',
  toastFileAdded: '已添加 1 个附件',
  toastFilesAdded: '已添加 {count} 个附件',
  toastUndone: '已撤销',
  toastRedone: '已重做',
  toastFeedbackSent: '已发送，有回复或处理结果时会提醒你',
  toastReqSent: '已记下，随时可以回来补充',
  toastFollowupMarkHint: '切页后点底部「标注」或「3s」补图',
  toastConfirmed: '已确认解决',
  toastChanged: '对话有更新，请查看最新回复',
  toastFollowupSent: '已发送补充说明',
  warnUnsupportedFile: '不支持 .{ext} 文件',
  warnFileTooLarge: '{name} 超过 {limit} 限制',
  validationEmptyCart: '待发送清单为空',
  validationEmptyText: '请先写下具体问题或想法再发送',
  validationMissingNote: '请至少补充一句说明，方便快速定位问题',
  validationReqMissingWithFiles: '请补一句说明或名字',
  validationReqEmpty: '请先写一句想法',
  validationFollowupEmpty: '请写下补充说明后再发送',
  defaultFeedbackTitle: '{page}反馈',

  apiErrRateLimited: '操作太频繁了，请稍后再试',
  apiErrTooLarge: '文件超过 5 MB 限制',
  apiErrUnsupportedFile: '文件格式不支持或内容无效',
  apiErrAuth: '身份校验失败，请刷新页面后重试',
  apiErrNetwork: '网络连接失败，请检查网络后重试',
  apiErrGeneric: '请求失败，请稍后重试',

  timeJustNow: '刚刚',
  timeMinutesAgo: '{n}分钟前',
  timeToday: '今天',
  timeYesterday: '昨天',
  timeUpdated: '更新',
  timeCreated: '提交',
};

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function interpolate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) =>
    key in vars ? String(vars[key]) : `{${key}}`,
  );
}

export function resolveWidgetLocale(opt?: WidgetLocaleOption): WidgetLocale {
  if (opt === 'en' || opt === 'zh') return opt;
  const docEl = typeof document !== 'undefined' ? document.documentElement : undefined;
  const docLang = (
    (typeof docEl?.lang === 'string' ? docEl.lang : '')
    || (typeof docEl?.getAttribute === 'function' ? (docEl.getAttribute('lang') ?? '') : '')
  ).trim();
  const navLang =
    typeof navigator !== 'undefined' && typeof navigator.language === 'string'
      ? navigator.language.trim()
      : '';
  const raw = docLang || navLang;
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

const EN_SOURCE_LABELS: typeof sourceLabels = {
  user: 'User feedback',
  delegated: 'Reported by assistant',
  agent: 'Found by assistant',
  external: 'External assistant',
  audit: 'Automated audit',
  error: 'System error',
};

export interface WidgetI18n {
  readonly locale: WidgetLocale;
  readonly strings: Readonly<WidgetStrings>;
  /** Undefined for a source without a label. */
  formatSource(source: string | null | undefined): string | undefined;
  formatRelativeTime(iso: string): string;
  formatRelativeActionTime(iso: string, action: 'updated' | 'created'): string;
  formatCartSend(count: number): string;
  formatFilesAdded(count: number): string;
  formatUnsupportedFile(ext: string): string;
  formatFileTooLarge(name: string, limit: string): string;
  formatFeedbackTitle(pageTitle: string): string;
  formatContributors(count: number): string;
  formatReqContributors(count: number): string;
  formatMessageCount(count: number): string;
  formatUnreadCount(count: number): string;
  formatNotifExtra(count: number): string;
  formatHistoryEmptyFiltered(filter: I18nHistoryFilter, kind: I18nHistoryKindFilter): string;
}

export function createWidgetI18n(
  opt?: WidgetLocaleOption,
  overrides?: Partial<WidgetStrings>,
): WidgetI18n {
  const locale = resolveWidgetLocale(opt);
  const base = locale === 'zh' ? ZH_STRINGS : EN_STRINGS;
  const strings: WidgetStrings = { ...base };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (typeof v === 'string') {
        (strings as unknown as Record<string, string>)[k] = v;
      }
    }
  }

  const formatRelativeTime = (iso: string): string => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return strings.timeJustNow;
    if (diffSec < 3600) return interpolate(strings.timeMinutesAgo, { n: Math.floor(diffSec / 60) });
    const d = new Date(ms);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return `${strings.timeToday} ${hh}:${mm}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `${strings.timeYesterday} ${hh}:${mm}`;
    if (locale === 'zh') {
      return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
    }
    return `${EN_MONTHS[d.getMonth()]} ${d.getDate()} ${hh}:${mm}`;
  };

  const formatRelativeActionTime = (iso: string, action: 'updated' | 'created'): string => {
    const baseTime = formatRelativeTime(iso);
    if (!baseTime) return '';
    const verb = action === 'created' ? strings.timeCreated : strings.timeUpdated;
    if (locale === 'zh') {
      if (baseTime === strings.timeJustNow || baseTime.endsWith('前')) return `${baseTime}${verb}`;
      return `${baseTime} ${verb}`;
    }
    const lowerPrefix =
      baseTime === strings.timeJustNow
      || baseTime.endsWith('ago')
      || baseTime.startsWith(`${strings.timeToday} `)
      || baseTime.startsWith(`${strings.timeYesterday} `);
    const displayTime = lowerPrefix ? baseTime.charAt(0).toLowerCase() + baseTime.slice(1) : baseTime;
    return `${verb} ${displayTime}`;
  };

  const filterLabels: Record<I18nHistoryFilter, string> = {
    all: strings.filterAll,
    active: strings.filterActive,
    needs_info: strings.filterNeedsInfo,
    closed: strings.filterClosed,
  };

  return {
    locale,
    strings,
    formatSource: source => (locale === 'zh' ? sourceLabels : EN_SOURCE_LABELS)[source ?? ''],
    formatRelativeTime,
    formatRelativeActionTime,
    formatCartSend: (count: number) => `${strings.cartSendAll} (${count})`,
    formatFilesAdded: (count: number) =>
      interpolate(count === 1 ? strings.toastFileAdded : strings.toastFilesAdded, { count }),
    formatUnsupportedFile: (ext: string) =>
      interpolate(strings.warnUnsupportedFile, { ext: ext || 'unknown' }),
    formatFileTooLarge: (name: string, limit: string) =>
      interpolate(strings.warnFileTooLarge, { name, limit }),
    formatFeedbackTitle: (pageTitle: string) =>
      interpolate(strings.defaultFeedbackTitle, { page: pageTitle }),
    formatContributors: (count: number) =>
      interpolate(strings.historyContributors, { count }),
    formatReqContributors: (count: number) =>
      interpolate(strings.reqContributors, { count }),
    formatMessageCount: (count: number) =>
      interpolate(count === 1 ? strings.reqMessageCountOne : strings.reqMessageCountMany, { count }),
    formatUnreadCount: (count: number) =>
      interpolate(strings.historyUnreadCount, { count }),
    formatNotifExtra: (count: number) =>
      interpolate(strings.notifExtraUpdates, { count }),
    formatHistoryEmptyFiltered: (filter: I18nHistoryFilter, kind: I18nHistoryKindFilter) => {
      const kindNoun = kind === 'requirement' ? strings.historyKindNounRequirement : strings.historyKindNounFeedback;
      if (filter === 'all') {
        return interpolate(strings.historyEmptyFilteredAll, { kind: kindNoun });
      }
      return interpolate(strings.historyEmptyFiltered, { filter: filterLabels[filter], kind: kindNoun });
    },
  };
}

export const DEFAULT_WIDGET_I18N: WidgetI18n = createWidgetI18n('en');
