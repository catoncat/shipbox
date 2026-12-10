import { statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHomeDir } from './env';
import type { ExecutionOverride, ExecutionResolveContext, ResolvedExecution } from './execution';
import type {
  AcpTriageVerdict,
  DaemonEvent,
  DaemonLogger,
  DaemonPlugin,
  DaemonPolicyHooks,
  PolicyTriageContext,
  ResolvedDaemonPolicy,
  TriageRoute,
  WorkOrderRecord,
  WorkOrderTrack,
} from './types';

type MaybePromise<T> = T | Promise<T>;

export interface HookFeedbackContext {
  readonly event: DaemonEvent;
  readonly policy: ResolvedDaemonPolicy;
  readonly repoRoot: string | null;
  readonly dryRun: boolean;
}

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

export interface HookShippedContext {
  readonly workOrder: WorkOrderRecord;
  readonly policy: ResolvedDaemonPolicy;
  readonly dryRun: boolean;
}

export interface ShipboxDaemonHooks extends DaemonPolicyHooks {
  readonly onFeedbackReceived?: (ctx: HookFeedbackContext) => MaybePromise<void>;
  readonly resolveExecution?: (ctx: ExecutionResolveContext) => MaybePromise<ExecutionOverride | ResolvedExecution | null | void>;
  readonly onHandoff?: (ctx: HookHandoffContext) => MaybePromise<HookHandoffResult | null | void>;
  readonly onShipped?: (ctx: HookShippedContext) => MaybePromise<void>;
}

export type { PolicyTriageContext, TriageRoute, WorkOrderTrack, AcpTriageVerdict };

const HOOK_MODULE_EXTS = new Set<string>(['.ts', '.mts', '.js', '.mjs']);
const HOOK_NAMES = [
  'onFeedbackReceived',
  'beforeTriage',
  'afterTriage',
  'selectSkills',
  'resolveExecution',
  'onHandoff',
  'onShipped',
] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export async function loadDaemonHooks(modulePath: string | null | undefined, baseDir?: string): Promise<ShipboxDaemonHooks | null> {
  const trimmed = modulePath?.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(`Hooks module must be a local file path, got URL '${trimmed}'`);
  }
  const expanded = trimmed.startsWith('~/') ? path.join(resolveHomeDir(), trimmed.slice(2)) : trimmed;
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir ?? process.cwd(), expanded);
  const ext = path.extname(resolved).toLowerCase();
  if (!HOOK_MODULE_EXTS.has(ext)) {
    throw new Error(`Unsupported hooks module extension '${ext || '(none)'}' for ${resolved}; expected .ts, .mts, .js, or .mjs`);
  }

  let mtimeMs = 0;
  try {
    const st = statSync(resolved);
    if (!st.isFile()) throw new Error('not a regular file');
    mtimeMs = Math.trunc(st.mtimeMs);
  } catch (err) {
    throw new Error(`Hooks module not accessible at ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let mod: Record<string, unknown>;
  try {
    mod = (await import(`${pathToFileURL(resolved).href}?mtime=${mtimeMs}`)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Failed to import hooks module ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const hasDefault = 'default' in mod && mod.default !== undefined;
  if (hasDefault && !isPlainObject(mod.default)) {
    throw new Error(`Invalid hooks module ${resolved}: default export must be a plain object`);
  }
  const source = (hasDefault ? mod.default : mod) as Record<string, unknown>;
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
  return {
    name: 'user-hooks',
    async onFeedbackReceived(ev, ctx) {
      const policy = opts.resolvePolicy(ev.appId);
      const hooks = await loadDaemonHooks(policy.hooksModule ?? policy.policyModule).catch(err => {
        opts.logger.warn('Failed to load daemon hooks for onFeedbackReceived', {
          appId: ev.appId, error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
      if (!hooks?.onFeedbackReceived) return;
      await hooks.onFeedbackReceived({
        event: ev,
        policy,
        repoRoot: opts.resolveRepoRoot(ev.appId),
        dryRun: ctx.dryRun,
      });
    },
    async onShipped(wo, ctx) {
      const policy = opts.resolvePolicy(wo.appId);
      const hooks = await loadDaemonHooks(policy.hooksModule ?? policy.policyModule).catch(err => {
        opts.logger.warn('Failed to load daemon hooks for onShipped', {
          appId: wo.appId, error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
      if (!hooks?.onShipped) return;
      await hooks.onShipped({ workOrder: wo, policy, dryRun: ctx.dryRun });
    },
  };
}
