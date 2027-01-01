import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { localBinding, readCustomer, type CustomerBinding } from './customer-binding';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { Git, sanitizeWorktreeBranch, sanitizeWorktreeSeg, withRepoWorktreeLock } from './worktree-git';

export interface ReviewedPair {
  readonly workspace: string;
  readonly base: string;
  readonly revision: string;
  readonly product: string;
}

export const orderCustomerPath = (homeDir: string, appId: string, id: string) =>
  path.resolve(homeDir, '.local/state/shipbox/customer-worktrees', sanitizeWorktreeSeg(appId), sanitizeWorktreeSeg(id));

const entry = (file: string) => lstatSync(file, { throwIfNoEntry: false });
const mismatch = () => new Error('客户工作树与本工单、客户仓或分支不一致，已保留现场。');

function repository(cwd: string) {
  const result = Bun.spawnSync([
    'git', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', '--symbolic-full-name', 'HEAD',
  ], { cwd, stdin: 'ignore', stderr: 'ignore', timeout: 3000 });
  const [root, common, dir, ref] = result.stdout.toString().trimEnd().split('\n');
  if (result.exitCode || !root || !common || !dir || !ref || realpathSync(root) !== realpathSync(cwd)) throw mismatch();
  return { common: realpathSync(common), dir: realpathSync(dir), ref };
}

function registration(workspace: string, id: string) {
  const gitFile = path.join(workspace, '.git');
  if (!entry(workspace)?.isDirectory() || !entry(gitFile)?.isFile()) throw mismatch();
  const { common, dir, ref } = repository(workspace);
  if (ref !== 'refs/heads/' + sanitizeWorktreeBranch(id) || path.dirname(dir) !== path.join(common, 'worktrees')
    || realpathSync(readFileSync(path.join(dir, 'gitdir'), 'utf8').trim()) !== realpathSync(gitFile)) throw mismatch();
  return { common, metadata: path.join(dir, 'shipbox-customer.json') };
}

function readBase(file: string, appId: string, id: string) {
  if (!entry(file)?.isFile()) throw mismatch();
  try {
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (record?.appId === appId && record.id === id && typeof record.base === 'string'
      && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.base)) return record;
  } catch { /* Never include file contents in diagnostics. */ }
  throw mismatch();
}

/** The customer's starting point belongs to this checkout, even when main moves between attempts. */
export function orderCustomerBase(homeDir: string, appId: string, id: string): string {
  const { metadata } = registration(orderCustomerPath(homeDir, appId, id), id);
  return readBase(metadata, appId, id).base;
}

function sourceRepository(repoRoot: string, source: CustomerBinding) {
  const { common } = repository(source.workspace);
  if (common === repository(repoRoot).common) throw mismatch();
  return common;
}

function checkedPair(workspace: string, source: CustomerBinding, id: string, repoRoot: string) {
  const { common, metadata } = registration(workspace, id);
  const record = readBase(metadata, source.appId, id);
  if (record.source !== source.workspace || record.productRoot !== realpathSync(repoRoot)
    || record.customer !== source.id || record.product !== source.product
    || common !== sourceRepository(repoRoot, source)) throw mismatch();
  return readCustomer(workspace, source.appId, { customer: source.id, product: source.product });
}

function present(workspace: string) {
  for (const parent of [path.dirname(path.dirname(workspace)), path.dirname(workspace)]) {
    const directory = entry(parent);
    if (directory && !directory.isDirectory()) throw mismatch();
  }
  return Boolean(entry(workspace));
}

export function boundOrderCustomer(homeDir: string, appId: string, id: string, repoRoot: string): CustomerBinding | null {
  const workspace = orderCustomerPath(homeDir, appId, id);
  if (!present(workspace)) return null;
  const { bound } = localBinding(homeDir, appId, repoRoot);
  if (!bound) throw mismatch();
  return checkedPair(workspace, bound, id, repoRoot);
}

/** Only a committed customer mainline can seed a new checkout. Never reset a resumed worker's branch. */
export async function prepareOrderCustomer(
  homeDir: string, appId: string, id: string, repoRoot: string, execCmd: ExecCmdFn = defaultExecCmd,
): Promise<CustomerBinding | null> {
  const { bound } = localBinding(homeDir, appId, repoRoot);
  const workspace = orderCustomerPath(homeDir, appId, id);
  if (!bound) {
    if (present(workspace)) throw mismatch();
    return null;
  }
  return withRepoWorktreeLock(bound.workspace, async () => {
    if (!present(workspace)) {
      const common = sourceRepository(repoRoot, bound);
      const repo = new Git(bound.workspace, execCmd);
      const remote = await repo.origin();
      if (remote && (await repo.fetch('main')).exitCode) throw new Error('未能取得客户仓最新主分支，已暂停开工。');
      const base = await repo.rev(remote ? 'refs/remotes/origin/main' : 'refs/heads/main');
      if (!base) throw new Error('客户仓缺少已提交的 main 分支。');
      readCustomer(bound.workspace, appId, { customer: bound.id, product: bound.product }, await repo.output('show', base + ':customer.json'));
      mkdirSync(path.dirname(workspace), { recursive: true, mode: 0o700 });
      const branch = sanitizeWorktreeBranch(id);
      const added = await repo.run('worktree', 'add', '-b', branch, workspace, base);
      if (added.exitCode) throw new Error('无法创建本工单的客户工作树，请检查已有目录和分支。');
      const registered = registration(workspace, id);
      if (registered.common !== common) throw mismatch();
      writeFileSync(registered.metadata, JSON.stringify({
        appId, id, base, source: bound.workspace, customer: bound.id, product: bound.product, productRoot: realpathSync(repoRoot),
      }), { flag: 'wx', mode: 0o600 });
    }
    return checkedPair(workspace, bound, id, repoRoot);
  });
}

const keep = (reason: 'kept_dirty' | 'kept_error' | 'kept_unmerged', dirtyStatus?: string) =>
  ({ cleaned: false, reason, mergedIntoHead: false, dirtyStatus });

/** Release a paired checkout only when the product is also disposable. Any uncertainty keeps both. */
export async function cleanupOrderCustomer(
  homeDir: string, appId: string, id: string, repoRoot: string, execCmd: ExecCmdFn, assertOwner?: () => void,
) {
  const workspace = orderCustomerPath(homeDir, appId, id);
  let source;
  try {
    if (!present(workspace)) return;
    source = localBinding(homeDir, appId, repoRoot).bound;
    if (!source || source.workspace === path.resolve(repoRoot)) return keep('kept_error');
  } catch { return keep('kept_error'); }
  return withRepoWorktreeLock(source.workspace, async () => {
    try { checkedPair(workspace, source, id, repoRoot); }
    catch { return keep('kept_error'); }
    const repo = new Git(source.workspace, execCmd);
    const wt = new Git(workspace, execCmd);
    const branch = sanitizeWorktreeBranch(id);
    const head = await wt.cleanHead(branch);
    if (!head) {
      const status = await wt.status();
      return status ? keep('kept_dirty', 'Customer workspace:\n' + status) : keep('kept_error');
    }
    // An ignored local customer file could be the only copy. Git worktree remove would discard it.
    const ignored = await wt.output('ls-files', '--others', '--ignored', '--exclude-standard', '--directory');
    if (ignored !== '') return keep(ignored ? 'kept_dirty' : 'kept_error');
    const main = await repo.origin() ? 'refs/remotes/origin/main' : 'refs/heads/main';
    if (!await repo.contains(head, main)) return keep('kept_unmerged');
    assertOwner?.();
    if ((await repo.run('worktree', 'remove', workspace)).exitCode) return keep('kept_error');
    // Git compares the expected old tip atomically. A branch advanced elsewhere must survive.
    assertOwner?.();
    if ((await repo.run('update-ref', '-d', 'refs/heads/' + branch, head)).exitCode) return keep('kept_error');
    try { rmdirSync(path.dirname(workspace)); } catch { /* Other orders remain. */ }
  });
}
