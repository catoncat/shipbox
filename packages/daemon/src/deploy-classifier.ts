import { NETWORK_ERR_RE } from './execution';
import type { ShipWorkOrderCode } from './ship';

export type DeployFailureKind =
  | 'transient_env'
  | 'lock_contention'
  | 'missing_release_note'
  | 'git_conflict'
  | 'code_gate'
  | 'worker_crash'
  | 'shipbox_bug';

export type DeployRecovery = 'retry_environment' | 'wait_for_lock' | 'repair_deploy_gate' | 'resolve_conflict' | 'none';

export interface DeployFailureInput {
  readonly source?: 'deploy' | 'worker' | 'shipbox';
  readonly code?: ShipWorkOrderCode;
  readonly message: string;
  readonly outputTail?: string | null;
}

const DEPLOY_LOCK_CONTENTION_RE =
  /another\s+\S+\s+is\s+already\s+running|another\s+\S+\s+acquired\s+\S+\s+concurrently|(?:deploy|sync|release)[\s_-]*lock\b[^\n]*(?:already|held|busy|running|in use|failed to acquire|cannot acquire|unable to acquire)|\b(?:lock|flock)\b[^\n]*(?:already\s+(?:held|locked|running|acquired)|held\s+by\s+pid|in\s+use\s+by\s+pid|concurrently)|already\s+running\s*\([^)]*(?:lock|pid)\s*[:=]/i;

export function detectDeployLockContention(text: string | null) {
  if (!text || !DEPLOY_LOCK_CONTENTION_RE.test(text)) return null;
  const pid = Number(text.match(/\b(?:pid\s*[:=#]|held\s+by\s+(?:pid\s+)?)\s*(\d+)\b/i)?.[1]);
  const lock = text.match(/\block\s*[:=]\s*([^\s,)'"]+)/i) ?? text.match(/\bacquired\s+([^\s,)'"]+)\s+concurrently\b/i);
  return { holderPid: pid > 0 ? pid : null, lockPath: lock?.[1] ?? null };
}

const NOISE_LINE = /^\s*(?:PASS:|[$>]\s|[^|\n]*\|\|\s*shipbox\s+release\s+check\)\s*&&|\[\d+(?:\.\d+)?\/\d+\]\s+(?:Checking|Auditing|Running|Verifying|Fetching|Syncing)\b)/i;
const GIT_CONFLICT = /merge conflict|conflict \([\w/ -]+\):|automatic merge failed|合并冲突/i;
export const dirtyTree = /working tree is dirty|uncommitted changes|主目录存在未提交改动/i;
export const isNonFastForwardOutput = (tail: string | null) =>
  /non-fast-forward|fetch first|does not contain origin\/|refusing to overwrite newer remote commits/i.test(tail ?? '');
const TRANSIENT_ENV = /\b(?:econnreset|etimedout|econnrefused|epipe|ehostunreach|enetunreach)\b|connection (?:timed out|reset|refused)|operation timed out|broken pipe|could not resolve host|temporary failure|tls handshake timeout|unexpected eof|ssh:|rsync error|502 bad gateway|503 service unavailable|504 gateway timeout/i;
const BLOCKED_ENV = /permission denied|authentication failed|command not found|disk quota exceeded|no space left on device|railway.*(?:unauthorized|token|project not found)|cannot connect to the docker daemon/i;
const MISSING_NOTE = /缺少发布说明|invalid release notes|missing release note|without a release note|without adding or updating a release note|uncovered commits:|(?:run|请运行)\s*["\x60]?shipbox release write/i;
const COST_OVERLAP = /发布说明成本窗口重叠|overlapping release note cost|cost overlaps?|claimed by both|(?:run|请运行)\s*["\x60]?shipbox release audit/i;
const FAILED_TEST = /\b[1-9]\d*\s+tests?\s+failed\b|failed!\s*-\s*failed:\s*[1-9]\d*|失败!\s*-\s*失败:\s*[1-9]\d*|\b[1-9]\d*\s+fail\b[\s\S]{0,120}\bexpect\(\)|(?:^|\n)\s*\(fail\)\s+.+\[\d+(?:\.\d+)?m?s\]/i;
const CODE_GATE = /error TS\d+|SyntaxError|failed to compile|error:\s+script\s+"(?:check(?::strict)?|typecheck|lint|test)"\s+exited|\b(?:tsc|typecheck|eslint|oxlint|biome|check:strict|check-repo|verify-dist|next build)\b[^\n]*(?:\berror\b|\bfailed\b)/i;

const failureLines = (text: string) => text.split(/\r?\n/).filter(line => !NOISE_LINE.test(line)).join('\n');

export function releaseGateIssue(text: string): 'missing' | 'overlap' | 'both' | null {
  const signal = failureLines(text);
  const missing = MISSING_NOTE.test(signal);
  if (COST_OVERLAP.test(signal)) return missing ? 'both' : 'overlap';
  return missing ? 'missing' : null;
}

const CHECK_TIMEOUT = /\[timeout\]|exceeded \d+s\b|timed out/i;

/** Only retry transport failures, flaky tests, or check timeouts, once, before asking for edits. */
export function isRetryableDeployFailure(outputTail: string | null): boolean {
  if (!outputTail) return false;
  const { recovery, kind } = classifyDeployFailure({ message: outputTail });
  if (recovery === 'retry_environment') return true;
  const signal = failureLines(outputTail);
  return kind === 'code_gate' && (FAILED_TEST.test(signal) || CHECK_TIMEOUT.test(signal)) && !/error TS\d+|SyntaxError/i.test(outputTail);
}

/** Classify evidence before suggesting a bounded recovery. Unknown output stays in review. */
export function classifyDeployFailure(input: DeployFailureInput) {
  const result = (kind: DeployFailureKind | null, recovery: DeployRecovery = 'none') => ({ kind, recovery });
  if (input.source === 'shipbox') return result('shipbox_bug');
  if (input.source === 'worker') return result('worker_crash');
  if (input.code === 'merge_conflict') return result('git_conflict', 'resolve_conflict');
  if (input.code === 'origin_unreachable') return result('transient_env', 'retry_environment');
  if (input.code === 'already_shipping') return result('lock_contention', 'wait_for_lock');
  if (input.code === 'repo_dirty' || input.code === 'worktree_dirty') return result('git_conflict');
  if (input.code !== undefined && input.code !== 'deploy_failed') return result(null);

  const signal = failureLines([input.message, input.outputTail].join('\n'));
  if (detectDeployLockContention(signal) || /并发部署锁占用/.test(signal)) return result('lock_contention', 'wait_for_lock');
  if (dirtyTree.test(signal) || isNonFastForwardOutput(signal)) return result('git_conflict');
  if (GIT_CONFLICT.test(signal)) return result('git_conflict', 'resolve_conflict');
  if (BLOCKED_ENV.test(signal)) return result('transient_env');
  if (releaseGateIssue(signal)) return result('missing_release_note', 'repair_deploy_gate');
  if (TRANSIENT_ENV.test(signal)) return result('transient_env', 'retry_environment');
  if (CODE_GATE.test(signal) || FAILED_TEST.test(signal)) return result('code_gate', 'repair_deploy_gate');
  // Last, because the output of a failed test can quote a network error.
  if (NETWORK_ERR_RE.test(signal)) return result('transient_env', 'retry_environment');
  return result(null);
}
