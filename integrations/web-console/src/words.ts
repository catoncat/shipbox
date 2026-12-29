// 守护进程的每个代码在界面上叫什么。用词规则见 ../GLOSSARY.md，`bun run lint` 会检查。
import type {
  AgentRunnerKind, PipelineFault, ResolutionKind, SetupProject, SplitProposalItem, WorkerLivePhase, WorkOrderAction, WorkOrderIssueCode, WorkOrderRecoveryStop, WorkOrderRound, WorkOrderRoundOutcome,
  WorkOrderRoundTrigger, WorkOrderStage,
} from '@shipbox/daemon/client';
import type { Gate, Source, State } from './types';
import { fromDaemon, tr } from './lang';

export const agents: Record<AgentRunnerKind, string> = { claude: 'Claude Code', codex: 'Codex', 'agy-acp': 'agy', command: tr`自定义命令`, 'amp-orb': 'Amp', pi: 'pi' };

/** 项目接入后又不能用的原因。 */
export const setupProblems: Record<NonNullable<SetupProject['problem']>, string> = {
  folder_missing: tr`找不到此文件夹`, not_git: tr`文件夹不是 Git 仓库`, empty_repo: tr`仓库还没有提交`, not_registered: tr`项目未在收件箱登记`,
};

export const stageAt: Record<WorkOrderStage, number> = { intake: 0, verify: 1, triage: 2, work: 3, check: 4, merge: 5, deploy: 6 };
export const stages = [tr`接收`, tr`核实`, tr`分诊`, tr`开发`, tr`检查`, tr`合并`, tr`上线`];

export const sourceIcon: Record<Source, string> = {
  反馈: 'message',
  报错: 'bug',
  线索: 'bulb',
  拆分: 'split',
  需求: 'layers',
};

export const views: { id: string; name: string; has: State[] }[] = [
  { id: 'all', name: tr`全部`, has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held', 'reply', 'later', 'done'] },
  { id: 'going', name: tr`进行中`, has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held'] },
  { id: 'broken', name: tr`异常`, has: ['heal', 'stuck'] },
  { id: 'held', name: tr`待处理`, has: ['held'] },
  { id: 'reply', name: tr`待补充`, has: ['reply'] },
  { id: 'later', name: tr`已搁置`, has: ['later'] },
  { id: 'done', name: tr`已完成`, has: ['done'] },
];

/** 按钮名，和做完以后的提示。 */
export const verbs: Record<WorkOrderAction, { name: string; icon: string; said: string }> = {
  run: { name: tr`继续处理`, icon: 'play', said: tr`已加入队列` },
  handback: { name: tr`交还 AI`, icon: 'play', said: tr`已交还 AI` },
  ship: { name: tr`上线`, icon: 'up', said: tr`已上线` },
  develop: { name: tr`开始开发`, icon: 'play', said: tr`已加入队列` },
  triage: { name: tr`重新分诊`, icon: 'bulb', said: tr`分诊完成` },
  check: { name: tr`核实`, icon: 'search', said: tr`核实完成` },
  digest: { name: tr`重新整理`, icon: 'redo', said: tr`整理完成` },
  research: { name: tr`方案调研`, icon: 'search', said: tr`调研完成` },
  note: { name: tr`补充说明`, icon: 'message', said: tr`已发送给 AI` },
  discuss: { name: tr`问 AI`, icon: 'bulb', said: tr`AI 已回复` },
  reply: { name: tr`回复`, icon: 'message', said: tr`已回复` },
  takeover: { name: tr`人工接管`, icon: 'user', said: tr`已转为人工处理` },
  follow_up: { name: tr`打开对话`, icon: 'user', said: tr`对话已就绪` },
  to_requirement: { name: tr`移至需求池`, icon: 'layers', said: tr`已移至需求池` },
  to_feedback: { name: tr`移至工单`, icon: 'inbox', said: tr`已移至工单` },
  wake: { name: tr`取消搁置`, icon: 'redo', said: tr`已取消搁置` },
  close: { name: tr`标为已结单`, icon: 'check', said: tr`已标为已结单` },
  defer: { name: tr`搁置`, icon: 'pause', said: tr`已搁置` },
  cancel: { name: tr`中止`, icon: 'x', said: tr`已中止` },
  split: { name: tr`按方案拆分`, icon: 'split', said: tr`已拆分` },
  unsplit: { name: tr`撤销拆分`, icon: 'redo', said: tr`已撤销拆分` },
  drop: { name: tr`关闭工单`, icon: 'ban', said: tr`已关闭` },
};

/** 按钮名，也是发给 AI 的原话。 */
export const accept = tr`按推荐处理`;
export const askToSplit = tr`拆分成多个子工单，先查看代码，不做修改，只给出拆分方案`;

export const partKinds: Record<SplitProposalItem['action'], string> = { spawn_ticket: tr`子工单`, route_to_backlog: tr`移至需求池`, link_existing: tr`关联已有工单`, drop: tr`已关闭` };

export const phases: Record<Exclude<WorkerLivePhase, 'queued'>, string> = {
  worktree: tr`准备中`, resolving_account: tr`准备中`, starting_acp: tr`准备中`, running: tr`开发中`, resolving_conflict: tr`解决冲突`, shipping: tr`检查中`,
};

/** 停在哪个没有打开自动的阶段。 */
export const gates: Record<Gate, { label: string; note: string }> = {
  owner: { label: tr`待确认`, note: tr`需要负责人决定` },
  judge: { label: tr`待分诊`, note: tr`未自动分诊` },
  check: { label: tr`待核实`, note: tr`未自动核实` },
  fix: { label: tr`待开始`, note: tr`未自动开发` },
  merge: { label: tr`待上线`, note: tr`需手动上线` },
};

export const causes: Record<WorkOrderIssueCode, [title: string, short: string]> = {
  quota: [tr`模型额度不足`, tr`额度不足`], provider: [tr`模型服务异常`, tr`服务异常`], interrupted: [tr`模型响应中断`, tr`响应中断`], network: [tr`网络连接失败`, tr`网络异常`],
  timeout: [tr`执行超时`, tr`执行超时`], daemon_restarted: [tr`Shipbox 重启，执行中断`, tr`执行中断`], takeover_closed: [tr`接管窗口已关闭`, tr`接管中断`],
  install_failed: [tr`依赖安装失败`, tr`安装失败`], merge_conflict: [tr`代码合并冲突`, tr`合并冲突`], main_broken: [tr`主分支检查未通过`, tr`主分支异常`],
  review_blocked: [tr`AI 复查未通过`, tr`复查未通过`], review_incomplete: [tr`AI 复查未完成`, tr`复查未完成`], deploy_failed: [tr`部署失败`, tr`部署失败`],
  deploy_unknown: [tr`上线结果未确认`, tr`上线未确认`], reverted: [tr`改动已回退`, tr`已回退`], failed: [tr`执行失败`, tr`执行失败`],
};

export const gaveUp: Record<WorkOrderRecoveryStop, string> = {
  attempts: tr`自动恢复已达次数上限`, budget: tr`自动恢复已达费用上限`, stale: tr`停止时间过长，未自动恢复`, environment: tr`本机缺少权限、空间或命令`,
  unverifiable: tr`未配置版本查询命令，无法确认是否已上线`, edited: tr`停止后代码有改动，未自动恢复`, reverted: tr`改动已回退，未自动上线`,
};
export const recovering: Record<Exclude<PipelineFault['state'], 'stopped'>, string> = { trying: tr`正在重试`, resuming: tr`等待执行`, waiting: tr`将自动重试` };

const resolutions: Record<ResolutionKind, string> = { deployed: tr`已上线`, merged_only: tr`已合并`, answered_no_code: tr`已回复`, cloud_resolved: tr`已结单`, manual_closed: tr`已结单` };
export const resolutionOf = (kind: ResolutionKind | null | undefined) => (kind && resolutions[kind]) || tr`已结单`;

export const triggers: Record<WorkOrderRoundTrigger, string> = {
  initial: tr`首次处理`, rework: tr`返工`, followup: tr`补充反馈`, retry: tr`重试`, rex: tr`人工接管#这一轮`, manual: tr`手动开始`, research: tr`方案调研`, recover: tr`自动恢复`, rebuild: tr`自动重做`, check: tr`核实通过`,
};
export const outcomes: Record<Exclude<WorkOrderRoundOutcome, 'shipped'>, string> = {
  running: tr`进行中#这一轮`, queued: tr`排队中`, needs_info: tr`待补充`, ready_review: tr`待上线`, failed: tr`执行失败`, cancelled: tr`已中止`, dropped: tr`已关闭`, open: tr`未完成`, researched: tr`已完成`, deferred: tr`已搁置`,
};

type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
export function deliveryOf(d: RoundDelivery): string {
  if (d.deployed) return tr`已上线`;
  if (d.status === 'deploying') return tr`部署中`;
  if (d.status === 'deployment_unknown' || d.pushed) return tr`上线未确认`;
  if (d.merged) return d.status === 'succeeded' ? tr`已合并` : tr`合并未推送`;
  return ({ checking: tr`检查中`, blocked: tr`检查未通过`, merging: tr`合并中`, cancelled: tr`已中止` } as Partial<Record<RoundDelivery['status'], string>>)[d.status] ?? tr`未完成`;
}

/** 操作被拒绝的原因。不在表里的代码原样显示守护进程的说明，不猜。 */
const refusals: Record<string, string> = {
  manual_control: tr`工单由人工接管，请关闭接管窗口后交还 AI`, daemon_draining: tr`Shipbox 即将重启，暂不接受新任务`,
  work_order_active: tr`工单处理中，请先中止`, worker_active: tr`工单处理中，请先中止`, work_order_closed: tr`工单已结束`, work_order_changed: tr`工单已更新，请重试`,
  check_unavailable: tr`该需求不支持自动核实`, not_taken_over: tr`工单未被接管`, not_applicable: tr`当前状态不支持此操作`, no_linked_thread: tr`工单没有关联反馈`,
  discussion_active: tr`正在等待 AI 回复，请稍候`, discuss_unavailable: tr`当前版本不支持问 AI`, invalid_discuss_body: tr`请输入问题`, discuss_failed: tr`AI 回复失败，请重试`,
  child_order: tr`请在父工单中操作`, split_parent: tr`已拆分的工单不支持此操作`, open_children: tr`子工单尚未全部完成`, parent_closed: tr`父工单已结束`,
  dependency_not_shipped: tr`前置子工单尚未完成`, child_concurrency: tr`前一个子工单尚未完成`,
  active_run: tr`工单处理中，请先中止`, already_split: tr`工单已拆分`, plan_changed: tr`拆分方案已更新，请重试`, plan_hash_mismatch: tr`拆分方案已更新，请重试`,
  duplicate_split_title: tr`已有同名工单，请先处理`, duplicate_split_item: tr`已有相同的工单，请先处理`, invalid_link_target: tr`方案关联的工单已结束`, rollback_blocked: tr`子工单已开始处理，无法撤销`,
  rex_session_open: tr`对话窗口已打开，请在窗口中继续`, rex_session_unknown: tr`无法确认窗口状态，请稍后重试`, requirement_in_progress: tr`需求已在处理中`,
  not_pending: tr`线索已处理`, unknown_app: tr`项目未在收件箱登记`, placeholder_message: tr`请写明具体内容`, unsupported_file_type: tr`不支持此文件类型`, asset_size_invalid: tr`附件不能超过 5 MB`, payload_too_large: tr`附件不能超过 5 MB`, invalid_asset_magic: tr`附件内容与文件类型不符`, too_many_items: tr`附件不能超过 20 个`, body_too_long: tr`内容不能超过 4000 字`, cloud_create_failed: tr`提交失败，请重试`, cloud_unavailable: tr`收件箱未连接`, cloud_reply_failed: tr`回复发送失败，请重试`, feedback_changed: tr`反馈有新消息，请查看后重试`,
  folder_missing: setupProblems.folder_missing, not_git: setupProblems.not_git, empty_repo: setupProblems.empty_repo, app_taken: tr`项目名已用于另一个文件夹`, invalid_site: tr`网址格式不正确`, invalid_app_id: tr`项目名格式不正确`,
  inbox_missing: tr`收件箱未连接`, inbox_configured: tr`收件箱已连接`, inbox_unreachable: tr`无法连接收件箱`, inbox_refused: tr`管理密钥不正确`,
  local_only_setting: tr`命令和路径仅支持在本机修改`, forbidden_user: tr`当前账号无访问权限`, forbidden_device: tr`当前设备无访问权限`, no_active_self_heal: tr`自检已结束`,
  merge_conflict: tr`代码合并冲突`, deploy_failed: tr`部署失败`, deployment_unknown: tr`上线结果未确认`,
  unverifiable: gaveUp.unverifiable, reverted: tr`改动已回退，请单独处理`, edited: tr`停止后代码有改动，请单独处理`, checking: tr`正在确认上线结果`, no_repository: tr`项目未配置代码仓库`,
  already_shipping: tr`工单正在上线`, nothing_to_ship: tr`没有可上线的改动`, no_commits: tr`没有可上线的改动`, repo_dirty: tr`项目目录有未提交的改动`, worktree_dirty: tr`代码目录有未提交的改动`,
  wrong_branch: tr`项目目录不在目标分支`, origin_unreachable: tr`无法连接代码仓库`,
  merge_terminal_order: tr`已结束的工单不能合并`, merge_requirement_order: tr`需求池条目不支持合并`, merge_split_order: tr`已拆分或子工单不支持合并`,
  merge_active_order: tr`处理中的工单不能被合并`, merge_different_apps: tr`只能合并同一项目的工单`, merge_invalid_sources: tr`至少选择两个工单`,
};
export const refusalOf = ({ code, message }: { readonly code?: string; readonly message: string }) => (code && refusals[code]) || fromDaemon(message);
