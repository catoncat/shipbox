import { existsSync } from 'node:fs';
import { adoptedOrder } from './customer-adopted';
import { usesCustomer } from './customer-binding';
import { observeDeployment } from './deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { liveRevisionMatch } from './ship-execute';
import type { ResolutionKind, WorkOrderRecord } from './types';
import { Git } from './worktree';

export interface VerifyExternalCommitOptions {
  readonly repoRoot: string | null;
  readonly order?: WorkOrderRecord;
  readonly appId?: string;
  readonly resolvedCommit?: string | null;
  readonly acceptance?: string;
  readonly deploymentCheckCommand?: string | null;
  readonly homeDir: string;
  readonly execCmd?: ExecCmdFn;
  readonly fallback: 'cloud_resolved' | 'manual_closed';
  /** Per-cycle cache keyed by application and probe. */
  readonly observedShaCache?: Map<string, string | null>;
  /** Set false during periodic background re-checks when offline/local check suffices first. */
  readonly allowFetch?: boolean;
}

export interface VerifyExternalCommitResult {
  readonly resolutionKind: ResolutionKind;
  readonly commitSha: string | null;
  readonly observedSha: string | null;
}

async function resolveCommitSha(
  repo: Git,
  rawRef: string,
  main: string,
  hasOrigin: boolean,
  allowFetch: boolean,
): Promise<string | null> {
  const target = `${rawRef}^{commit}`;
  const local = await repo.rev(target);
  if (local) return local;
  if (!hasOrigin || !allowFetch) return null;
  await repo.fetch(main, []);
  return repo.rev(target);
}

async function probeObservedSha(
  exec: ExecCmdFn,
  probe: string,
  homeDir: string,
  repoRoot: string,
  appId?: string,
  cache?: Map<string, string | null>,
): Promise<string | null> {
  const key = appId ? JSON.stringify([appId, probe]) : probe;
  if (cache?.has(key)) return cache.get(key) ?? null;
  const observed = await observeDeployment(exec, probe, homeDir, repoRoot, appId);
  cache?.set(key, observed);
  return observed;
}

/**
 * Verifies a claimed external/manual closure commit without fabricating runs or deliveries.
 * Returns `deployed` when `deploymentCheckCommand` confirms the commit is in the live
 * revision and was not reverted (normal subsequent edits touching the same lines count
 * as `overwritten` and remain `deployed`), `merged_only` when on mainline, and `fallback` otherwise.
 */
export async function verifyExternalCommitResolution(
  opts: VerifyExternalCommitOptions,
): Promise<VerifyExternalCommitResult> {
  const rawCommit = opts.resolvedCommit?.trim();
  const repoRoot = opts.repoRoot?.trim();
  if (!rawCommit || !repoRoot || !existsSync(repoRoot)) {
    return { resolutionKind: opts.fallback, commitSha: null, observedSha: null };
  }

  const exec = opts.execCmd ?? defaultExecCmd;
  const repo = new Git(repoRoot, exec);
  if (usesCustomer(opts.homeDir, opts.appId, repoRoot)) {
    const wo = opts.order;
    if (opts.fallback === 'manual_closed' && wo && wo.appId === opts.appId && opts.deploymentCheckCommand &&
        await adoptedOrder(opts.homeDir, repo, wo, opts.deploymentCheckCommand, rawCommit, opts.acceptance).catch(() => false)) {
      return { resolutionKind: 'deployed', commitSha: rawCommit, observedSha: rawCommit };
    }
    return { resolutionKind: opts.fallback, commitSha: null, observedSha: null };
  }
  const allowFetch = opts.allowFetch !== false;
  const currentBranch = (await repo.branch()) ?? '';
  const main = await repo.main(currentBranch);
  const hasOrigin = Boolean(await repo.origin());

  const commitSha = await resolveCommitSha(repo, rawCommit, main, hasOrigin, allowFetch);
  if (!commitSha) {
    return { resolutionKind: opts.fallback, commitSha: null, observedSha: null };
  }

  const probe = opts.deploymentCheckCommand?.trim();
  let observedSha: string | null = null;
  if (probe) {
    observedSha = await probeObservedSha(exec, probe, opts.homeDir, repoRoot, opts.appId, opts.observedShaCache);
    if (observedSha) {
      let match = await liveRevisionMatch(repo, commitSha, observedSha);
      if (!match && hasOrigin && allowFetch && !(await repo.rev(`${observedSha}^{commit}`))) {
        await repo.fetch(main, []);
        match = await liveRevisionMatch(repo, commitSha, observedSha);
      }
      if (match === 'exact' || match === 'descendant' || match === 'overwritten') {
        return { resolutionKind: 'deployed', commitSha, observedSha };
      }
    }
  }

  const targetRef = hasOrigin ? `refs/remotes/origin/${main}` : `refs/heads/${main}`;
  let merged = (await repo.rev(targetRef)) ? await repo.contains(commitSha, targetRef) : false;
  if (!merged && hasOrigin && allowFetch) {
    await repo.fetch(main, []);
    merged = (await repo.rev(targetRef)) ? await repo.contains(commitSha, targetRef) : false;
  }
  if (merged) {
    return { resolutionKind: 'merged_only', commitSha, observedSha };
  }
  return { resolutionKind: opts.fallback, commitSha, observedSha };
}
