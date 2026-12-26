// 守护进程的每个代码在界面上叫什么。用词规则见 ../GLOSSARY.md，`bun run lint` 会检查。
import type {
  PipelineFault, ResolutionKind, SplitProposalItem, WorkerLivePhase, WorkOrderAction, WorkOrderIssueCode, WorkOrderRecoveryStop, WorkOrderRound, WorkOrderRoundOutcome,
  WorkOrderRoundTrigger, WorkOrderStage,
} from '@shipbox/daemon/client';
import type { Gate, State } from './types';

export const stageAt: Record<WorkOrderStage, number> = { intake: 0, verify: 1, triage: 2, work: 3, check: 4, merge: 5, deploy: 6 };
export const stages = ['接收', '核实', '分诊', '开发', '检查', '合并', '上线'];

export const views: { id: string; name: string; has: State[] }[] = [
  { id: 'all', name: '全部', has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held', 'reply', 'later', 'done'] },
  { id: 'going', name: '进行中', has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held'] },
  { id: 'broken', name: '异常', has: ['heal', 'stuck'] },
  { id: 'held', name: '待处理', has: ['held'] },
  { id: 'reply', name: '待补充', has: ['reply'] },
  { id: 'later', name: '已搁置', has: ['later'] },
  { id: 'done', name: '已完成', has: ['done'] },
];

/** 按钮名，和做完以后的提示。 */
export const verbs: Record<WorkOrderAction, { name: string; icon: string; said: string }> = {
  run: { name: '继续处理', icon: 'play', said: '已加入队列' },
  handback: { name: '交还 AI', icon: 'play', said: '已交还 AI' },
  ship: { name: '上线', icon: 'up', said: '已上线' },
  develop: { name: '开始开发', icon: 'play', said: '已加入队列' },
  triage: { name: '重新分诊', icon: 'bulb', said: '分诊完成' },
  check: { name: '核实', icon: 'search', said: '核实完成' },
  digest: { name: '重新整理', icon: 'redo', said: '整理完成' },
  research: { name: '方案调研', icon: 'search', said: '调研完成' },
  note: { name: '补充说明', icon: 'message', said: '已发送给 AI' },
  discuss: { name: '问 AI', icon: 'bulb', said: 'AI 已回复' },
  reply: { name: '回复', icon: 'message', said: '已回复' },
  takeover: { name: '人工接管', icon: 'user', said: '已打开接管窗口' },
  follow_up: { name: '打开对话', icon: 'user', said: '已打开对话窗口' },
  to_requirement: { name: '移至需求池', icon: 'layers', said: '已移至需求池' },
  to_feedback: { name: '移至工单', icon: 'inbox', said: '已移至工单' },
  wake: { name: '取消搁置', icon: 'redo', said: '已取消搁置' },
  close: { name: '标为已结单', icon: 'check', said: '已标为已结单' },
  defer: { name: '搁置', icon: 'pause', said: '已搁置' },
  cancel: { name: '中止', icon: 'x', said: '已中止' },
  split: { name: '按方案拆分', icon: 'split', said: '已拆分' },
  unsplit: { name: '撤销拆分', icon: 'redo', said: '已撤销拆分' },
  drop: { name: '关闭', icon: 'ban', said: '已关闭' },
};

/** 按钮名，也是发给 AI 的原话。 */
export const accept = '按推荐处理';

export const partKinds: Record<SplitProposalItem['action'], string> = { spawn_ticket: '子工单', route_to_backlog: '移至需求池', link_existing: '关联已有工单', drop: '已关闭' };

export const phases: Record<Exclude<WorkerLivePhase, 'queued'>, string> = {
  worktree: '准备中', resolving_account: '准备中', starting_acp: '准备中', running: '开发中', resolving_conflict: '解决冲突', shipping: '检查中',
};

/** 停在哪个没有打开自动的阶段。 */
export const gates: Record<Gate, { label: string; note: string }> = {
  owner: { label: '待确认', note: '需要负责人决定' },
  judge: { label: '待分诊', note: '自动分诊未开启' },
  check: { label: '待核实', note: '自动核实未开启' },
  fix: { label: '待开始', note: '自动开发未开启' },
  merge: { label: '待上线', note: '自动上线未开启' },
};

export const causes: Record<WorkOrderIssueCode, [title: string, short: string]> = {
  quota: ['模型额度不足', '额度不足'], provider: ['模型服务异常', '服务异常'], interrupted: ['模型响应中断', '响应中断'], network: ['网络连接失败', '网络异常'],
  timeout: ['执行超时', '执行超时'], daemon_restarted: ['Shipbox 重启，执行中断', '执行中断'], takeover_closed: ['接管窗口已关闭', '接管中断'],
  install_failed: ['依赖安装失败', '安装失败'], merge_conflict: ['代码合并冲突', '合并冲突'], main_broken: ['主分支检查未通过', '主分支异常'],
  review_blocked: ['AI 复查未通过', '复查未通过'], review_incomplete: ['AI 复查未完成', '复查未完成'], deploy_failed: ['部署失败', '部署失败'],
  deploy_unknown: ['上线结果未确认', '上线未确认'], reverted: ['改动已回退', '已回退'], failed: ['执行失败', '执行失败'],
};

export const gaveUp: Record<WorkOrderRecoveryStop, string> = {
  attempts: '自动恢复已达次数上限', budget: '自动恢复已达费用上限', stale: '停止时间过长，未自动恢复', environment: '本机缺少权限、空间或命令',
  unverifiable: '未配置版本查询命令，无法确认是否已上线', edited: '停止后代码有改动，未自动恢复', reverted: '改动已回退，未自动上线',
};
export const recovering: Record<Exclude<PipelineFault['state'], 'stopped'>, string> = { trying: '正在重试', resuming: '等待执行', waiting: '将自动重试' };

const resolutions: Record<ResolutionKind, string> = { deployed: '已上线', merged_only: '已合并', answered_no_code: '已回复', cloud_resolved: '已结单', manual_closed: '已结单' };
export const resolutionOf = (kind: ResolutionKind | null | undefined) => (kind && resolutions[kind]) || '已结单';

export const triggers: Record<WorkOrderRoundTrigger, string> = {
  initial: '首次处理', rework: '返工', followup: '补充反馈', retry: '重试', rex: '人工接管', manual: '手动开始', research: '方案调研', recover: '自动恢复', rebuild: '自动重做', check: '核实通过',
};
export const outcomes: Record<Exclude<WorkOrderRoundOutcome, 'shipped'>, string> = {
  running: '进行中', queued: '排队中', needs_info: '待补充', ready_review: '待上线', failed: '执行失败', cancelled: '已中止', dropped: '已关闭', open: '未完成', researched: '已完成', deferred: '已搁置',
};

type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
export function deliveryOf(d: RoundDelivery): string {
  if (d.deployed) return '已上线';
  if (d.status === 'deploying') return '部署中';
  if (d.status === 'deployment_unknown' || d.pushed) return '上线未确认';
  if (d.merged) return d.status === 'succeeded' ? '已合并' : '合并未推送';
  return ({ checking: '检查中', blocked: '检查未通过', merging: '合并中', cancelled: '已中止' } as Partial<Record<RoundDelivery['status'], string>>)[d.status] ?? '未完成';
}

/** 操作被拒绝的原因。不在表里的代码原样显示守护进程的说明，不猜。 */
const refusals: Record<string, string> = {
  manual_control: '工单由人工接管，请关闭接管窗口后交还 AI', daemon_draining: 'Shipbox 即将重启，暂不接受新任务',
  work_order_active: '工单处理中，请先中止', worker_active: '工单处理中，请先中止', work_order_closed: '工单已结束', work_order_changed: '工单已更新，请重试',
  check_unavailable: '该需求不支持自动核实', not_taken_over: '工单未被接管', not_applicable: '当前状态不支持此操作', no_linked_thread: '工单没有关联反馈',
  discussion_active: '正在等待 AI 回复，请稍候', discuss_unavailable: '当前版本不支持问 AI', invalid_discuss_body: '请输入问题', discuss_failed: 'AI 回复失败，请重试',
  child_order: '请在父工单中操作', split_parent: '已拆分的工单不支持此操作', open_children: '子工单尚未全部完成', parent_closed: '父工单已结束',
  dependency_not_shipped: '前置子工单尚未完成', child_concurrency: '前一个子工单尚未完成',
  active_run: '工单处理中，请先中止', already_split: '工单已拆分', plan_changed: '拆分方案已更新，请重试', plan_hash_mismatch: '拆分方案已更新，请重试',
  duplicate_split_title: '已有同名工单，请先处理', duplicate_split_item: '已有相同的工单，请先处理', invalid_link_target: '方案关联的工单已结束', rollback_blocked: '子工单已开始处理，无法撤销',
  rex_session_open: '对话窗口已打开，请在窗口中继续', rex_session_unknown: '无法确认窗口状态，请稍后重试', requirement_in_progress: '需求已在处理中',
  not_pending: '线索已处理', unknown_app: '项目未在收件箱登记', placeholder_message: '请写明具体内容', unsupported_file_type: '不支持此文件类型', asset_size_invalid: '附件不能超过 5 MB', payload_too_large: '附件不能超过 5 MB', invalid_asset_magic: '附件内容与文件类型不符', too_many_items: '附件不能超过 20 个', body_too_long: '内容不能超过 4000 字', cloud_create_failed: '提交失败，请重试', cloud_unavailable: '收件箱未连接', cloud_reply_failed: '回复发送失败，请重试', feedback_changed: '反馈有新消息，请查看后重试',
  local_only_setting: '命令和路径仅支持在本机修改', forbidden_user: '当前账号无访问权限', forbidden_device: '当前设备无访问权限', no_active_self_heal: '自检已结束',
  merge_conflict: '代码合并冲突', deploy_failed: '部署失败', deployment_unknown: '上线结果未确认',
  unverifiable: gaveUp.unverifiable, reverted: '改动已回退，请单独处理', edited: '停止后代码有改动，请单独处理', checking: '正在确认上线结果', no_repository: '项目未配置代码仓库',
  already_shipping: '工单正在上线', nothing_to_ship: '没有可上线的改动', no_commits: '没有可上线的改动', repo_dirty: '项目目录有未提交的改动', worktree_dirty: '代码目录有未提交的改动',
  wrong_branch: '项目目录不在目标分支', origin_unreachable: '无法连接代码仓库',
};
export const refusalOf = ({ code, message }: { readonly code?: string; readonly message: string }) => (code && refusals[code]) || message;
