import { resolveLatestMainTarget, type Git } from './worktree';

export interface MainMerge {
  /** Files somebody still has to resolve. The merge stays open for them. */
  readonly conflictFiles: readonly string[];
  /** The merge was undone. */
  readonly error?: string;
}

const list = (output: string | null) => output?.split('\0').filter(Boolean) ?? [];

/** Projects already mark build output with `linguist-generated` in .gitattributes, so there is no second list to maintain. */
async function generatedOf(git: Git, files: readonly string[]) {
  if (!files.length) return [];
  const fields = list(await git.output('check-attr', '-z', 'linguist-generated', '--', ...files));
  return files.filter((_, i) => ['set', 'true'].includes(fields[i * 3 + 2] ?? ''));
}

/** Whether running the command settles every one of these conflicts. */
export const onlyGenerated = async (git: Git, files: readonly string[]) => (await generatedOf(git, files)).length === files.length;

/** A file that this side deleted has no version there. */
export async function takeSide(git: Git, files: readonly string[], side: string) {
  for (const file of files) {
    if ((await git.run('checkout', side, '--', file)).exitCode) await git.run('rm', '-f', '--quiet', '--', file);
  }
}

/** Writes build output again and stages it. The checkout holds nothing else that is not staged. */
export async function regenerate(
  git: Git, conflictFiles: readonly string[], side: string, command: string,
): Promise<{ readonly written: boolean; readonly error?: string }> {
  // Any side will do until the command has run.
  await takeSide(git, conflictFiles, side);
  const built = await git.exec('sh', ['-lc', command], { cwd: git.cwd })
    .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
  if (built.exitCode) {
    return { written: false, error: `重新生成失败（退出码 ${built.exitCode}）\n${[built.stdout, built.stderr].join('\n').trim().slice(-600)}` };
  }
  const written = [
    ...list(await git.output('diff', '--name-only', '-z')),
    ...list(await git.output('ls-files', '--others', '--exclude-standard', '-z')),
  ];
  const generated = await generatedOf(git, written);
  const other = written.filter(file => !generated.includes(file));
  if (other.length) return { written: false, error: `生成命令改动了没有标记 linguist-generated 的文件：${other.slice(0, 5).join(', ')}` };
  if (written.length) await git.run('add', '-A', '--', ...written);
  return { written: written.length > 0 };
}

/**
 * Merges main into the order branch. With a command, build output is written again from the merged source,
 * because neither side of a conflict in it is right, and a clean merge can leave it stale.
 */
export async function mergeMain(
  git: Git, branchName: string, target: { ref: string; sha: string }, generateCommand?: string | null,
): Promise<MainMerge> {
  const before = await git.rev();
  const message = `merge(shipbox): sync ${target.ref} into ${branchName}`;
  const undo = async (error: string): Promise<MainMerge> => {
    if (await git.rev('MERGE_HEAD')) await git.run('merge', '--abort');
    if (before) await git.run('reset', '--hard', before);
    await git.run('clean', '-fd');
    return { conflictFiles: [], error };
  };
  const synced = await git.run('merge', '--no-edit', '-m', message, target.sha);
  const conflictFiles = synced.exitCode ? await git.conflicts() : [];
  if (synced.exitCode && !conflictFiles.length) return undo(`合并 ${target.ref} 失败：${(synced.stderr || synced.stdout).slice(-200)}`);
  const command = generateCommand?.trim();
  if (!command) return { conflictFiles };
  if (!await onlyGenerated(git, conflictFiles)) return { conflictFiles };

  const { written, error } = await regenerate(git, conflictFiles, target.sha, command);
  if (error) return undo(error);
  const open = await git.rev('MERGE_HEAD');
  if (open || written) {
    const saved = await git.run('commit', ...(open ? [] : ['--amend']), '-m', message);
    if (saved.exitCode) return undo(`提交同步结果失败：${(saved.stderr || saved.stdout).slice(-200)}`);
  }
  return { conflictFiles: [] };
}

/**
 * Before the checks run, so they see what will be merged. Returns the main commit the branch now builds on.
 * Conflicts in source stay with the publish step, which already hands them to the agent.
 */
export async function syncBeforeChecks(
  git: Git, branchName: string, main: string, generateCommand: string,
): Promise<{ base?: string; error?: string }> {
  if (!await git.cleanHead(branchName)) return {};
  const target = await resolveLatestMainTarget(git, main);
  if (!target || await git.contains(target.sha)) return {};
  const { conflictFiles, error } = await mergeMain(git, branchName, target, generateCommand);
  if (error) return { error };
  if (conflictFiles.length) {
    await git.run('merge', '--abort');
    return {};
  }
  return { base: target.sha };
}
