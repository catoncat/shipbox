// 守护进程的每个代码在界面上叫什么。用词规则见 ../GLOSSARY.md，`bun run lint` 会检查。
import type {
  AgentRunnerKind, PipelineFault, ResolutionKind, SetupProject, SplitProposalItem, WorkerLivePhase, WorkOrderAction, WorkOrderIssueCode, WorkOrderRecoveryStop, WorkOrderRound, WorkOrderRoundOutcome,
  WorkOrderRoundTrigger, WorkOrderStage,
} from '@shipbox/daemon/client';
import type { Gate, Source, State, Tone } from './types';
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
  想法: 'spark',
};

export const states: Record<State, { name: string; tone: Tone }> = {
  you: { name: tr`等你`, tone: 'wait' }, ai: { name: tr`AI 处理中`, tone: 'run' }, customer: { name: tr`等客户`, tone: 'quiet' }, done: { name: tr`已完成`, tone: 'quiet' },
};

/** 按钮名，和做完以后的提示。只写页面上真的会点到的。 */
export const verbs = {
  run: { name: tr`开始处理`, said: tr`AI 会开始处理` },
  handback: { name: tr`交还 AI`, said: tr`已交还 AI` },
  ship: { name: tr`上线`, said: tr`已上线` },
  note: { name: tr`发给 AI`, said: tr`已发给 AI` },
  reply: { name: tr`发给客户`, said: tr`已发给客户` },
  takeover: { name: tr`我自己处理`, said: tr`交给你处理了` },
  develop: { name: tr`开始做`, said: tr`AI 会开始处理` },
  to_requirement: { name: tr`改成想法`, said: tr`已改成想法` },
  close: { name: tr`已经解决`, said: tr`已关闭` },
  drop: { name: tr`不处理`, said: tr`已关闭` },
  cancel: { name: tr`让 AI 停下`, said: tr`AI 已停下` },
  split: { name: tr`按方案拆分`, said: tr`已拆分` },
  unsplit: { name: tr`撤销拆分`, said: tr`已撤销拆分` },
} satisfies Partial<Record<WorkOrderAction, { name: string; said: string }>>;
export type Verb = keyof typeof verbs;

/** 按钮名，也是发给 AI 的原话。 */
export const accept = tr`按推荐处理`;
export const undo = { name: tr`撤回这次改动`, said: tr`撤回这次改动，恢复到改之前的样子` };

export const partKinds: Record<SplitProposalItem['action'], string> = { spawn_ticket: tr`现在做`, route_to_backlog: tr`先记成想法`, link_existing: tr`已有工单在做`, drop: tr`不处理` };

export const phases: Record<Exclude<WorkerLivePhase, 'queued'>, string> = {
  worktree: tr`正在准备`, resolving_account: tr`正在准备`, starting_acp: tr`正在准备`, running: tr`正在开发`, resolving_conflict: tr`正在解决合并冲突`, shipping: tr`正在检查`,
};

/** 为什么等你。除了要你拿主意，都是那一环没打开自动。 */
export const gates: Record<Gate, string> = {
  owner: tr`要你拿主意`, judge: tr`没开自动分诊，等你开始`, check: tr`没开自动核实，等你开始`, fix: tr`没开自动开发，等你开始`, merge: tr`改好了，等你上线`,
};

export const causes: Record<WorkOrderIssueCode, string> = {
  quota: tr`模型额度不足`, provider: tr`模型服务异常`, interrupted: tr`模型响应中断`, network: tr`网络连接失败`, timeout: tr`执行超时`, daemon_restarted: tr`Shipbox 重启，执行中断`, takeover_closed: tr`你处理的窗口已关闭`,
  install_failed: tr`依赖安装失败`, merge_conflict: tr`代码合并冲突`, main_broken: tr`主分支检查没通过`, review_blocked: tr`AI 复查没通过`, review_incomplete: tr`AI 复查没完成`, deploy_failed: tr`部署失败`,
  deploy_unknown: tr`不确定有没有上线`, reverted: tr`改动已被撤回`, failed: tr`执行失败`,
};

export const gaveUp: Record<WorkOrderRecoveryStop, string> = {
  attempts: tr`自动恢复已达次数上限`, budget: tr`自动恢复已达费用上限`, daily: tr`自动处理已达每日总上限，有余量时自动继续`, stale: tr`停了太久，没有自动恢复`, environment: tr`本机缺少权限、空间或命令`,
  unverifiable: tr`没设版本查询命令，查不到线上版本`, edited: tr`停下后代码有改动，没有自动恢复`, reverted: tr`没有再次自动上线`,
};
/** 还没开工就停下，是因为没有核实成。 */
export const uncheckedBy = (stop: WorkOrderRecoveryStop) => stop === 'attempts' ? tr`自动核实没有成功` : stop === 'stale' ? tr`等了太久，没有自动核实` : gaveUp[stop];
export const recovering: Record<Exclude<PipelineFault['state'], 'stopped'>, string> = { trying: tr`正在重试`, resuming: tr`正在重试`, waiting: tr`稍后自动重试` };

const resolutions: Record<ResolutionKind, string> = { deployed: tr`已上线`, merged_only: tr`已合并`, answered_no_code: tr`已回复`, cloud_resolved: tr`已解决`, manual_closed: tr`已解决` };
export const resolutionOf = (kind: ResolutionKind | null | undefined) => (kind && resolutions[kind]) || tr`已解决`;

export const triggers: Record<WorkOrderRoundTrigger, string> = {
  initial: tr`首次处理`, rework: tr`返工`, followup: tr`补充反馈`, retry: tr`重试`, rex: tr`你来处理#这一轮`, manual: tr`手动开始`, research: tr`方案调研`, recover: tr`自动恢复`, rebuild: tr`自动重做`, check: tr`核实通过`,
};
export const outcomes: Record<Exclude<WorkOrderRoundOutcome, 'shipped'>, string> = {
  running: tr`进行中`, queued: tr`排队中`, needs_info: tr`问了客户`, ready_review: tr`改好了`, failed: tr`执行失败`, cancelled: tr`已停下`, dropped: tr`不处理`, open: tr`结束`, researched: tr`已完成`,
};

type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
export function deliveryOf(d: RoundDelivery): string {
  if (d.deployed) return tr`已上线`;
  if (d.status === 'deploying') return tr`正在上线`;
  if (d.status === 'deployment_unknown' || d.pushed) return causes.deploy_unknown;
  if (d.merged) return d.status === 'succeeded' ? tr`已合并` : tr`合并未推送`;
  return ({ checking: tr`正在检查`, blocked: tr`检查没通过`, merging: tr`正在合并`, cancelled: tr`已停下` } as Partial<Record<RoundDelivery['status'], string>>)[d.status] ?? tr`未完成`;
}

/** 操作被拒绝的原因。不在表里的代码原样显示守护进程的说明，不猜。 */
const refusals: Record<string, string> = {
  manual_control: tr`你正在处理这个工单，关闭窗口后再交还 AI`, daemon_draining: tr`Shipbox 即将重启，暂不接受新任务`,
  work_order_active: tr`AI 正在处理，先让它停下`, worker_active: tr`AI 正在处理，先让它停下`, work_order_closed: tr`工单已结束`, work_order_changed: tr`工单已更新，请重试`,
  not_taken_over: tr`这个工单不在你手上`, not_applicable: tr`当前状态不支持此操作`, no_linked_thread: tr`工单没有关联反馈`,
  discussion_active: tr`正在等待 AI 回复，请稍候`, discuss_unavailable: tr`当前设置不能和 AI 聊想法`, discuss_failed: tr`AI 回复失败，请重试`,
  child_order: tr`请在父工单中操作`, split_parent: tr`已拆分的工单不支持此操作`, open_children: tr`子工单尚未全部完成`, parent_closed: tr`父工单已结束`,
  dependency_not_shipped: tr`前置子工单尚未完成`, child_concurrency: tr`前一个子工单尚未完成`,
  active_run: tr`AI 正在处理，先让它停下`, already_split: tr`工单已拆分`, plan_changed: tr`拆分方案已更新，请重试`, plan_hash_mismatch: tr`拆分方案已更新，请重试`,
  duplicate_split_title: tr`已有同名工单，请先处理`, duplicate_split_item: tr`已有相同的工单，请先处理`, invalid_link_target: tr`方案关联的工单已结束`, rollback_blocked: tr`子工单已开始处理，无法撤销`,
  not_pending: tr`线索已处理`, unknown_app: tr`项目未在收件箱登记`, placeholder_message: tr`请写明具体内容`, unsupported_file_type: tr`不支持此文件类型`, asset_size_invalid: tr`附件不能超过 5 MB`, payload_too_large: tr`附件不能超过 5 MB`, invalid_asset_magic: tr`附件内容与文件类型不符`, too_many_items: tr`附件不能超过 20 个`, body_too_long: tr`内容不能超过 4000 字`, cloud_create_failed: tr`提交失败，请重试`, cloud_unavailable: tr`收件箱未连接`, cloud_reply_failed: tr`回复发送失败，请重试`, feedback_changed: tr`反馈有新消息，请查看后重试`,
  folder_missing: setupProblems.folder_missing, not_git: setupProblems.not_git, empty_repo: setupProblems.empty_repo, app_taken: tr`项目名已用于另一个文件夹`, invalid_site: tr`网址格式不正确`, invalid_app_id: tr`项目名格式不正确`,
  inbox_missing: tr`收件箱未连接`, inbox_configured: tr`收件箱已连接`, inbox_unreachable: tr`无法连接收件箱`, inbox_refused: tr`管理密钥不正确`,
  local_only_setting: tr`命令和路径仅支持在本机修改`, forbidden_user: tr`当前账号无访问权限`, forbidden_device: tr`当前设备无访问权限`, no_active_self_heal: tr`自检已结束`,
  merge_conflict: causes.merge_conflict, deploy_failed: causes.deploy_failed, deployment_unknown: causes.deploy_unknown,
  unverifiable: gaveUp.unverifiable, reverted: tr`改动已被撤回，请单独处理`, edited: tr`停下后代码有改动，请单独处理`, checking: tr`正在确认上线结果`, no_repository: tr`项目未配置代码仓库`,
  already_shipping: tr`工单正在上线`, nothing_to_ship: tr`没有可上线的改动`, no_commits: tr`没有可上线的改动`, repo_dirty: tr`项目目录有未提交的改动`, worktree_dirty: tr`代码目录有未提交的改动`,
  wrong_branch: tr`项目目录不在目标分支`, origin_unreachable: tr`无法连接代码仓库`,
  merge_split_order: tr`拆分过的工单不能合起来`, merge_active_order: tr`AI 正在处理其中几个，稍后再合`, merge_different_apps: tr`不同项目的不能合起来`,
};
export const refusalOf = ({ code, message }: { readonly code?: string; readonly message: string }) => (code && refusals[code]) || fromDaemon(message);
