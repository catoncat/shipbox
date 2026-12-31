import { statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { errMsg, isPlainObject, resolveHomeDir } from './env';
import type { ExecutionResolverFn } from './execution';
import type { HandoffState } from './handoff-window';
import type {
  DaemonEvent, DaemonLogger, DaemonPlugin, DaemonPolicyHooks, ResolvedDaemonPolicy, WorkOrderRecord,
} from './types';

type MaybePromise<T> = T | Promise<T>;

type HookContext = { readonly policy: ResolvedDaemonPolicy; readonly dryRun: boolean };
export type HookFeedbackContext = HookContext & { readonly event: DaemonEvent; readonly repoRoot: string | null };
export type HookShippedContext = HookContext & { readonly workOrder: WorkOrderRecord };

export interface HookHandoffContext {
  readonly workOrder: WorkOrderRecord;
  readonly repoRoot: string;
  readonly worktreePath: string | null;
  readonly prompt?: string;
  readonly forceNew?: boolean;
  readonly autoContinue?: boolean;
  readonly policy: ResolvedDaemonPolicy;
}

export interface HookHandoffResult {
  readonly handled: boolean;
  readonly targetRef?: string | null;
  readonly message?: string;
}

export interface ShipboxDaemonHooks extends DaemonPolicyHooks {
  readonly projectResearch?: (ctx: import('./project-research').ResearchQuery) => MaybePromise<string | null>;
  readonly suggestResearch?: (ctx: import('./project-research').ResearchQuery & { question: string }) => MaybePromise<void>;
  readonly verifyFeedback?: (ctx: {
    appId: string; subject: string; feedback: import('./triage-prompt').FeedbackDetail;
    query: NonNullable<import('./types').IntakeIntent['query']>;
  }) => Promise<import('./intake-followup').CheckResult | null>;
  readonly onFeedbackReceived?: (ctx: HookFeedbackContext) => MaybePromise<void>;
  readonly resolveExecution?: ExecutionResolverFn;
  readonly onHandoff?: (ctx: HookHandoffContext) => MaybePromise<HookHandoffResult | null | void>;
  readonly onHandoffStatus?: (ctx: Pick<HookHandoffContext, 'workOrder' | 'repoRoot' | 'policy'> & {
    readonly targetRef: string;
  }) => MaybePromise<HandoffState | null | void>;
  readonly onShipped?: (ctx: HookShippedContext) => MaybePromise<void>;
}

export type { PolicyTriageContext, TriageRoute, WorkOrderTrack, AcpTriageVerdict } from './types';

const HOOK_NAMES = [
  'projectResearch', 'suggestResearch', 'verifyFeedback', 'onFeedbackReceived', 'beforeTriage', 'afterTriage', 'selectSkills', 'resolveExecution', 'onHandoff', 'onHandoffStatus', 'onShipped',
] as const;

export async function loadDaemonHooks(modulePath: string | null | undefined, baseDir?: string): Promise<ShipboxDaemonHooks | null> {
  const trimmed = modulePath?.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(`Hooks module must be a local file path, got URL '${trimmed}'`);
  }
  const resolved = trimmed.startsWith('~/')
    ? path.join(resolveHomeDir(), trimmed.slice(2))
    : path.resolve(baseDir ?? process.cwd(), trimmed);
  if (!/\.m?[jt]s$/i.test(resolved)) {
    throw new Error(`Unsupported hooks module extension for ${resolved}; expected .ts, .mts, .js, or .mjs`);
  }
  const stat = statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`Hooks module not accessible at ${resolved}`);
  const mod = await import(`${pathToFileURL(resolved).href}?mtime=${stat.mtimeMs}`);
  if (mod.default !== undefined && !isPlainObject(mod.default)) {
    throw new Error(`Invalid hooks module ${resolved}: default export must be a plain object`);
  }
  const source = mod.default ?? mod;
  const hooks: Record<string, unknown> = {};
  for (const hookName of HOOK_NAMES) {
    const fn = source[hookName];
    if (fn === undefined) continue;
    if (typeof fn !== 'function') {
      throw new Error(`Invalid hooks module ${resolved}: hook '${hookName}' must be a function`);
    }
    hooks[hookName] = fn;
  }
  return hooks as ShipboxDaemonHooks;
}

export function createDaemonHooksPlugin(opts: {
  readonly resolvePolicy: (appId?: string) => ResolvedDaemonPolicy;
  readonly resolveRepoRoot: (appId: string) => string | null;
  readonly logger: DaemonLogger;
}): DaemonPlugin {
  async function hooksFor(appId: string) {
    const policy = opts.resolvePolicy(appId);
    const hooks = await loadDaemonHooks(policy.hooksModule).catch(error => {
      opts.logger.warn('Failed to load daemon hooks', { appId, error: errMsg(error) });
      return null;
    });
    return { policy, hooks };
  }
  return {
    name: 'user-hooks',
    async onFeedbackReceived(event, ctx) {
      const { policy, hooks } = await hooksFor(event.appId);
      await hooks?.onFeedbackReceived?.({ event, policy, repoRoot: opts.resolveRepoRoot(event.appId), dryRun: ctx.dryRun });
    },
    async onShipped(workOrder, ctx) {
      const { policy, hooks } = await hooksFor(workOrder.appId);
      await hooks?.onShipped?.({ workOrder, policy, dryRun: ctx.dryRun });
    },
  };
}
