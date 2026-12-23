import type { ActiveWorkOrderStatus, BucketKey, DaemonCounts } from './types';

export const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4195';
export const WINDOW_W = 1120;
export const WINDOW_H = 740;
export const FLYOUT_W = 460;
export const FLYOUT_H = 620;
export const SPLIT_THRESHOLD = 720;
export const FETCH_TIMEOUT_MS = 10000;
export const SEEN_STORAGE_KEY = 'shipbox_inbox_seen_v1';
export const APP_FILTER_STORAGE_KEY = 'shipbox_inbox_app_v1';
export const MAX_SEEN_KEYS = 300;

export const SPIN = {
  duration: 900,
  repeat: -1,
  ease: 'linear',
  frames: [
    { at: 0, rotate: 0 },
    { at: 1, rotate: 360 },
  ],
} as const;

export const BUCKETS: ReadonlyArray<{ readonly value: BucketKey; readonly label: string; readonly short: string }> = [
  { value: 'actionable', label: '待办', short: '待办' },
  { value: 'active', label: '进行中', short: '进行' },
  { value: 'waiting', label: '等补充', short: '等回' },
  { value: 'requirements', label: '需求池', short: '需求' },
  { value: 'deferred', label: '已搁置', short: '搁置' },
  { value: 'archived', label: '已归档', short: '归档' },
  { value: 'all', label: '全部', short: '全部' },
];

export const ROUTE_META: Readonly<Record<string, { readonly label: string; readonly tone: string }>> = {
  needs_human: { label: '需人工处理', tone: 'warning' },
  auto_acp: { label: '自动修', tone: 'accent' },
  append_rex: { label: '追加会话', tone: 'success' },
  escalate_rex: { label: '升级 Rex', tone: 'warning' },
  reply_user: { label: '追问中', tone: 'accent' },
  ignore: { label: '噪音', tone: 'muted' },
  merge: { label: '已聚合', tone: 'accent' },
};

export const RUNNER_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'pi', label: 'pi（DeepSeek）' },
  { value: 'agy-acp', label: 'agy（账号池）' },
];

export const MODE_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'acp-triage', label: 'AI 分诊 (acp-triage)' },
  { value: 'notify', label: '仅入库通知 (notify)' },
  { value: 'direct-rex', label: '直达 Rex 窗口 (direct-rex)' },
];

export const REPLY_STATUS_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '', label: '状态：保持不变' },
  { value: 'needs_info', label: '状态：待补充信息' },
  { value: 'in_progress', label: '状态：处理中' },
  { value: 'resolved', label: '状态：已结单' },
];

export const EMPTY_COUNTS: Readonly<DaemonCounts> = {
  triaging: 0,
  needsHuman: 0,
  decisions: 0,
  checking: 0,
  technical: 0,
  readyReview: 0,
  inProgress: 0,
  needsInfo: 0,
  queued: 0,
  collected: 0,
  deferred: 0,
  dropped: 0,
  shipped: 0,
  totalOpen: 0,
};

export const LIVE_PHASE_LABELS: Readonly<Record<string, string>> = {
  queued: '排队中',
  worktree: '创建 worktree',
  resolving_account: '匹配账号配额',
  starting_acp: '启动 ACP',
  running: 'AI 修复中',
  resolving_conflict: '自动解冲突',
  shipping: '队列合入部署',
};

export const QUOTA_ERROR_RE = /third[- ]party\s+quota|quota\s+reached|insufficient[_ ]?quota|rate[_ ]?limit/i;
export const TIMEOUT_ERROR_RE = /timed?\s*out(?:\s+after\s+\d+\s*ms)?|prompt\s+stalled/i;
export const SHUTDOWN_ERROR_RE = /Interrupted by previous daemon shutdown/i;
export const REX_CLOSED_RE = /Rex 接管窗口已关闭/;
export const REVIEW_BLOCK_RE = /高风险语义审查拦截|待人工复核/;
export const MERGE_CONFLICT_RE = /合并冲突|存在文件冲突|merge_conflict|拉取合并\s+origin\/.+存在冲突/i;
export const DEPLOY_FAILED_RE = /自动部署失败|部署命令.*执行失败|部署门禁拦截|推送被远端拒绝|deploy_failed/i;

export const CLOUD_STATUS_LABELS: Readonly<Record<string, string>> = {
  open: '云端：已收到',
  needs_info: '云端：待补充',
  in_progress: '云端：处理中',
  resolved: '云端已结单',
  wontfix: '云端：已忽略',
};

export const REQUIREMENT_CLOUD_STATUS_LABELS: Readonly<Record<string, string>> = {
  open: '云端：已收录',
  needs_info: '云端：待补充',
  in_progress: '云端：推进中',
  wontfix: '云端：暂缓',
};

export const REQUIREMENT_PRIORITY_META: Readonly<
  Record<string, { readonly label: string; readonly short: string; readonly tone: 'warning' | 'accent' | 'neutral' }>
> = {
  high: { label: '高优先级', short: '高', tone: 'warning' },
  medium: { label: '中优先级', short: '中', tone: 'accent' },
  low: { label: '低优先级', short: '低', tone: 'neutral' },
};

export const EXPECTED_CLOUD_BY_LOCAL: Readonly<Record<string, string>> = {
  triaging: 'open',
  needs_human: 'open',
  collected: 'open',
  deferred: 'open',
  queued: 'in_progress',
  in_progress: 'in_progress',
  coordinating: 'open',
  verifying: 'in_progress',
  ready_review: 'in_progress',
  needs_info: 'needs_info',
  shipped: 'resolved',
  dropped: 'wontfix',
};

export const ACTIVE_STATUS_RANK: Readonly<Record<ActiveWorkOrderStatus, number>> = {
  in_progress: 0,
  verifying: 1,
  triaging: 2,
  queued: 3,
  coordinating: 4,
};

export const RUNNING_STATUSES: ReadonlySet<string> = new Set(['in_progress', 'verifying', 'triaging']);
export const RUNNING_ACTIVITY_TTL_MS = 2 * 60 * 60 * 1000;
export const RUNNING_ACTIVITY_RENEW_MS = 15 * 60 * 1000;
