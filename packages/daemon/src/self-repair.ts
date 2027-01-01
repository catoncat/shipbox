import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { errMsg } from './env';
import type { ExecCmdFn } from './exec';
import { acquireProcessLock } from './process-lock';
import { sourcePrefix, withSourceSwitch } from './release-install';
import { healStateDir, readHealState, saveHealState, type SelfRepair } from './self-heal-state';
import { Git } from './worktree';

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
/** Running orders finish before the restart, so this has to cover the longest one. */
const DRAIN_LIMIT_MS = 4 * HOUR;
const DOWN_LIMIT_MS = 120 * SECOND;
const STABLE_CHECKS = 5;
const GATES = ['typecheck', 'test', 'verify:state'];

/** A repair must pass the existing checks, so it may not touch them, its own guards or the recovery limits. */
const PROTECTED = [
  /^(?:\.github|\.agents|scripts)\//, /(?:^|\/)(?:package\.json|bun\.lockb?|bunfig\.toml|tsconfig[^/]*\.json|\.oxlintrc\.json|AGENTS\.md)$/,
  /^packages\/daemon\/src\/(?:self-repair|self-heal[^/]*|recovery-plan|intake-check-plan)\.ts$/, /(?:^|\/)\.env/,
];
const TEST_FILE = /(?:^|\/)tests?\/|\.test\.[jt]sx?$/;
const SCHEMA = /^[+-].*(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|TRIGGER)|^[+-].*\bPRAGMA\b/im;

/** Create an isolated copy of the code that is running now, not of the latest main branch. */
export async function prepareRepairWorktree(repoRoot: string, homeDir: string, now: number, exec: ExecCmdFn) {
  const repo = new Git(repoRoot, exec);
  const base = await repo.rev();
  if (!base || await repo.status() !== '') throw new Error('Shipbox 目录有未提交改动或无法读取，不能自动修复');
  const branch = `shipbox-repair/${now}`;
  const worktreePath = path.join(healStateDir(homeDir), 'repairs', String(now));
  mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  const added = await repo.run('worktree', 'add', '-b', branch, worktreePath, base);
  if (added.exitCode) throw new Error(`无法创建修复工作区：${added.stderr.trim()}`);
  // A linked node_modules would resolve workspace packages to the running checkout, and the checks would test that.
  const installed = await exec(process.execPath, ['install', '--frozen-lockfile'], { cwd: worktreePath });
  if (installed.exitCode) throw new Error(`修复工作区安装依赖失败：${installed.stderr.trim().slice(-300)}`);
  return { base, branch, worktreePath };
}

/** Git refuses to drop uncommitted or unmerged work, so an unfinished repair stays on disk. */
export async function dropRepairWorktree(repoRoot: string, repair: SelfRepair, exec: ExecCmdFn) {
  const repo = new Git(repoRoot, exec);
  if ((await repo.run('worktree', 'remove', repair.worktreePath)).exitCode === 0) await repo.run('branch', '-d', repair.branch);
}

/** Why a finished repair may not reach the running daemon, or null. */
export async function repairViolation(git: Git, base: string, head: string): Promise<string | null> {
  const changed = (await git.output('diff', '--name-status', '--no-renames', '-z', base, head))?.split('\0').filter(Boolean) ?? [];
  if (!changed.length) return '修复分支没有改动';
  const count = async (sha: string, file: string, pattern: RegExp) => ((await git.output('show', `${sha}:${file}`)) ?? '').match(pattern)?.length ?? 0;
  for (let i = 0; i < changed.length; i += 2) {
    const [status, file] = [changed[i]!, changed[i + 1]!];
    if (PROTECTED.some(pattern => pattern.test(file))) return `不允许修改 ${file}`;
    if (!TEST_FILE.test(file) || status === 'A') continue;
    if (status === 'D') return `不允许删除测试 ${file}`;
    for (const pattern of [/\bexpect\(/g, /\btest(?:\.each\([^)]*\))?\(/g]) {
      if (await count(head, file, pattern) < await count(base, file, pattern)) return `${file} 里的检查变少了`;
    }
    if (await count(head, file, /\.(?:skip|only|todo|skipIf)\(/g) > await count(base, file, /\.(?:skip|only|todo|skipIf)\(/g)) return `${file} 跳过了测试`;
  }
  const source = await git.output('diff', '--unified=0', base, head, '--', '.', ':(exclude)*/test/*');
  return SCHEMA.test(source ?? '') ? '不允许修改数据库结构，否则无法退回' : null;
}

export interface DaemonControl {
  readonly health: () => Promise<{ readonly uptimeSec: number; readonly sseConnected: boolean; readonly draining: boolean } | null>;
  /** True if a service manager starts the daemon again after it exits. */
  readonly managed: () => Promise<boolean>;
  readonly drain: (cancel?: boolean) => Promise<boolean>;
  readonly kick: () => Promise<void>;
  readonly nowFn?: () => number;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

interface AdoptOptions {
  readonly repoRoot: string; readonly homeDir: string; readonly branch: string; readonly exec: ExecCmdFn;
  readonly control: DaemonControl; readonly log: (message: string) => void;
}

async function updateRepair(homeDir: string, branch: string, change: Partial<SelfRepair>) {
  const release = await acquireProcessLock(path.join(healStateDir(homeDir), 'locks/self-heal.lock'), true);
  try {
    const state = readHealState(homeDir);
    state.repairs = state.repairs.map(repair => repair.branch === branch ? { ...repair, ...change } : repair);
    saveHealState(homeDir, state);
  } finally { release?.(); }
}

/** Null unless a repair for this fault reached the running daemon. */
export function repairedAt(homeDir: string, fault: string): number | null {
  return readHealState(homeDir).repairs.findLast(repair => repair.fault === fault && repair.outcome === 'adopted')?.endedAtMs ?? null;
}

export const findRepair = (homeDir: string, branch: string) => readHealState(homeDir).repairs.find(repair => repair.branch === branch);

async function assertMovable({ repoRoot, homeDir, branch, exec, control }: AdoptOptions) {
  const repair = findRepair(homeDir, branch);
  if (repair?.outcome !== 'running') throw new Error(`没有进行中的修复 ${branch}`);
  const repo = new Git(repoRoot, exec);
  if (await repo.cleanHead(await repo.branch() ?? '') !== repair.base) throw new Error('运行中的代码在修复期间已变化或有未提交改动，已停止切换');
  const worktree = new Git(repair.worktreePath, exec);
  const head = await worktree.cleanHead(branch);
  if (!head) throw new Error('修复工作区有未提交改动，或不在修复分支上');
  if (head === repair.base || !await worktree.contains(repair.base, head)) throw new Error('修复分支没有基于运行中代码的新提交');
  if (!await control.managed()) throw new Error('守护进程没有由系统服务托管，重启后无法自动启动，已停止切换');
  if (!await control.health()) throw new Error('守护进程当前没有响应，无法比较切换前后的状态，已停止切换');
  return { repair, repo, worktree, head };
}

/** Run every check in the repair worktree. The running checkout does not change here. */
export async function checkRepair(opts: AdoptOptions) {
  const { worktree, repair, head } = await assertMovable(opts);
  const violation = await repairViolation(worktree, repair.base, head);
  if (violation) throw new Error(`修复不符合规则：${violation}`);
  for (const gate of GATES) {
    opts.log(`正在运行 ${gate}`);
    const result = await opts.exec(process.execPath, ['run', gate], {
      cwd: repair.worktreePath, env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}` },
    });
    if (result.exitCode) throw new Error(`${gate} 未通过，运行中的代码没有改动：\n${(result.stdout + result.stderr).trim().slice(-2000)}`);
  }
  if (await worktree.cleanHead(repair.branch) !== head) throw new Error('检查期间修复分支发生变化，请重新运行');
  await updateRepair(opts.homeDir, repair.branch, { checkedCommit: head });
}

/** Move the running checkout, restart, and go back if the daemon does not recover. */
export async function switchToRepair(opts: AdoptOptions): Promise<'adopted' | 'rolled_back'> {
  return withSourceSwitch(opts.homeDir, () => activateRepair(opts));
}

async function activateRepair(opts: AdoptOptions): Promise<'adopted' | 'rolled_back'> {
  const installed = path.join(sourcePrefix(opts.homeDir), 'current');
  if (existsSync(installed) && realpathSync(installed) !== realpathSync(opts.repoRoot)) {
    throw new Error('修复期间运行目录已切换，保留原修复分支。');
  }
  const { control, log, homeDir, branch } = opts;
  const now = control.nowFn ?? Date.now;
  const sleep = control.sleep ?? Bun.sleep;
  const { repair, repo, head } = await assertMovable(opts);
  if (repair.checkedCommit !== head) throw new Error('这个提交没有通过检查，已停止切换');
  const before = await control.health();
  const startedAfter = (health: { uptimeSec: number }, time: number) => now() - health.uptimeSec * SECOND > time;

  /** Null once a new process answers steadily, otherwise why it did not. */
  const settle = async (since: number, waitForDrain: boolean): Promise<string | null> => {
    let downSince = 0;
    let steady = 0;
    const deadline = now() + (waitForDrain ? DRAIN_LIMIT_MS : 2 * DOWN_LIMIT_MS);
    while (now() < deadline) {
      await sleep(2 * SECOND);
      const health = await control.health();
      if (!health) {
        steady = 0;
        downSince ||= now();
        if (now() - downSince > DOWN_LIMIT_MS) return '重启后没有响应';
        continue;
      }
      downSince = 0;
      if (!startedAfter(health, since)) {
        if (waitForDrain && !health.draining) return '排空重启被取消';
      } else if (health.sseConnected || !before?.sseConnected) {
        if (++steady >= STABLE_CHECKS) return null;
      } else if (health.uptimeSec * SECOND > DOWN_LIMIT_MS) return '重启后没有连上事件流';
    }
    return '等待重启超时';
  };

  const moved = await repo.run('merge', '--ff-only', head);
  if (moved.exitCode) throw new Error(`无法切换到修复提交：${moved.stderr.trim()}`);
  const since = now();
  log('代码已切换，等待运行中的工单结束后重启');
  const failure = await control.drain().catch(() => false) ? await settle(since, true) : '无法请求重启';
  if (!failure) {
    await updateRepair(homeDir, branch, { outcome: 'adopted', commit: head, endedAtMs: now() });
    return 'adopted';
  }
  log(`${failure}，正在退回之前的代码`);
  const reset = await repo.run('reset', '--keep', repair.base);
  const current = await control.health();
  // The old process never stopped, so it still runs the old code. Only withdraw the restart request.
  const untouched = current && !startedAfter(current, since);
  if (untouched) await control.drain(true).catch(() => false);
  else await control.kick().catch(error => log(`重启失败：${errMsg(error)}`));
  const recovered = untouched || await settle(since, false) === null;
  const note = [failure, reset.exitCode && `退回代码失败：${reset.stderr.trim()}`, !recovered && '退回后守护进程仍未恢复'].filter(Boolean).join('；');
  await updateRepair(homeDir, branch, { outcome: 'rolled_back', commit: head, endedAtMs: now(), note });
  log(note);
  return 'rolled_back';
}

/** The switch outlives the agent session that asked for it, so a closed window cannot skip the health check. */
export function detachSwitch(homeDir: string, entry: string, branch: string): Promise<number> {
  const log = openSync(path.join(healStateDir(homeDir), 'self-repair.log'), 'a', 0o600);
  const child = spawn(process.execPath, [entry, 'daemon', 'adopt-repair', branch, '--switch'], { detached: true, stdio: ['ignore', log, log] });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}
