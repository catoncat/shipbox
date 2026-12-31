import { harnesses } from './runner-models';
import type { AgentRunnerKind } from './types';

export type ModelFamily = 'claude' | 'gemini' | 'openai' | 'other';

/** Null means the cost is unknown. It must not turn into zero. */
export const sumCostCny = (prev: number | null | undefined, delta: number | null): number | null =>
  delta !== null ? Math.round(((prev ?? 0) + delta) * 10_000) / 10_000 : (prev ?? null);

export interface ResolvedExecution {
  readonly model: string;
  readonly fallbackFromModel: string | null;
  readonly bin: string | null;
  readonly launcherPath: string | null;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly slot: number | null;
  readonly source: 'override' | 'hook' | 'default' | 'exhausted';
  readonly exhausted?: boolean;
  readonly exhaustedReason?: string;
}

export interface ExecutionResolveContext {
  readonly purpose: 'triage' | 'worker' | 'review' | 'handoff' | 'self_heal';
  readonly model: string;
  readonly appId?: string | null;
  readonly workOrderId?: string | null;
  readonly homeDir: string;
  readonly binOverride?: string;
  readonly fallbackModel?: string | null;
  readonly bypassCache?: boolean;
  readonly activeSlotCounts?: ReadonlyMap<number, number>;
  /** Test eligibility as the hook enumerates its own pool. */
  readonly excludeSlots?: Pick<ReadonlySet<number>, 'has'>;
  /** A session is bound to its original account. Null means the unslotted default. */
  readonly requiredSlot?: number | null;
}

export type ExecutionOverride = Partial<Omit<ResolvedExecution, 'source'>>;
type Selection = ExecutionOverride | ResolvedExecution | null | void;
export type ExecutionResolverFn = (ctx: ExecutionResolveContext) => Selection | Promise<Selection>;

export const QUOTA_ERR_RE = /配额均已耗尽|quota\s+(?:reached|exceeded|exhausted|limit)|third[- ]party quota reached|insufficient quota|rate[- ]?limit exceeded|too many requests|please switch to gemini models|upgrade your subscription|resource[_ ](?:has been )?exhausted|exhausted your (?:capacity|quota)|usage limit (?:reached|exceeded)|(?:hit|reached|exceeded) your (?:[\w-]+ ){0,3}(?:quota|limit)|credit balance is too low/i;

export const NETWORK_ERR_RE = /\b(?:econnreset|etimedout|econnrefused|enetunreach|ehostunreach|enotfound|eai_again)\b|fetch failed|socket hang up|could not resolve host|connection (?:reset|refused)/i;

export class QuotaExhaustedError extends Error {
  constructor(readonly requestedModel: string, readonly fallbackModel: string | null, reason?: string) {
    const models = fallbackModel ? `${requestedModel} (fallback: ${fallbackModel})` : requestedModel;
    super(reason || `Quota exhausted for ${models}; paused automatic execution until quota resets.`);
    this.name = 'QuotaExhaustedError';
  }
}

export class AgentResponseFailureError extends Error {
  readonly responsePreview: string;
  readonly sessionId: string | null;
  readonly stopReason?: string;
  readonly costCny: number | null;

  constructor(
    readonly kind: 'soft_failure' | 'malformed_response',
    reason: string,
    readonly model: string,
    readonly accountSlot: number | null,
    reply?: { text: string; sessionId: string | null; stopReason?: string; costCny: number | null },
  ) {
    const label = kind === 'malformed_response' ? 'Malformed agent response' : 'Agent provider error';
    super(`${label}${model ? ` (${model})` : ''}: ${reason}`);
    this.name = 'AgentResponseFailureError';
    this.responsePreview = (reply?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 480);
    this.sessionId = reply?.sessionId ?? null;
    this.stopReason = reply?.stopReason;
    this.costCny = reply?.costCny ?? null;
  }
}

const EXPLICIT_ERROR_PREFIX_RE = /^(?:⚠\uFE0F?\s*|(?:error|warning|fatal|failed|notice|request failed)[:,-]\s*)/i;
const UI_FIX_PROSE_RE = /\b(?:toast|banner|modal|dialog|component|handler|button|page|check|tests?|redirects?|displays?|renders?|fixed|patched|updated|added|verified|inverted)\b/i;
const LEADING_WARNING_RE = /^(?:⚠\uFE0F?|❌|🚫)\s*([^\n]*(?:quota|rate[- ]?limit|limit (?:reached|exceeded)|subscription|authentication|session expired|unauthorized|credits? exhausted|service has been disabled|account (?:has been )?(?:disabled|suspended|banned|terminated|locked)|violation of terms of service|submit an appeal|permission[_ ]denied|access denied|forbidden|user location is not supported)[^\n]*)/i;
const LEADING_PROVIDER_ALERT_RE = /^(?:(?:⚠\uFE0F?\s*)?(?:(?:error|warning|notice|fatal|failed|request failed)[:,-]?\s*)?)((?:third[- ]party quota reached|please switch to gemini models|upgrade your subscription to continue|this service has been disabled in this account|user location is not supported for the api use)[^\n]*)/i;
const LEADING_SHORT_FAILURE_RE = /^(?:(?:error|warning|fatal|failed|notice|sorry|unable to[^.!?\n]*|request failed)[:,-]?\s*)?(?:your\s+|account\s+|api\s+|model\s+|third[- ]party\s+)?((?:quota (?:reached|exceeded|exhausted|limit)|insufficient quota|rate[- ]?limit exceeded|too many requests|authentication required|session expired|please switch to gemini models|upgrade your subscription|you(?:'ve| have) (?:reached|exceeded) your (?:[\w-]+\s+){0,3}(?:quota|rate[- ]?limit|limit)|this service has been disabled in this account|violation of terms of service|user location is not supported for the api use)[^\n]*)/i;

export function classifyModelFamily(modelId: string): ModelFamily {
  const model = modelId.trim();
  if (/^claude-/i.test(model)) return 'claude';
  if (/^gemini-/i.test(model)) return 'gemini';
  if (/^(?:gpt-|o1|o3|o4|codex)/i.test(model)) return 'openai';
  return 'other';
}

// AGY can end a successful ACP response with a transport failure after the progress text.
export function terminalAcpError(text: string) {
  return /(?:^|\n)(⚠\uFE0F? [A-Z_]+ \(code (\d{3})\): [^\n]+)$/.exec(text.trimEnd());
}

export function detectAcpSoftFailure(text: string): string | null {
  const body = text.trim();
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines.slice(-3).reverse()) {
    const alert = LEADING_PROVIDER_ALERT_RE.exec(line) ?? (!UI_FIX_PROSE_RE.test(line) && LEADING_WARNING_RE.exec(line));
    if (alert) return alert[1].trim().slice(0, 240);
  }
  if (body.length > 420) return null;
  const warning = (!UI_FIX_PROSE_RE.test(body) && LEADING_WARNING_RE.exec(body)) || LEADING_PROVIDER_ALERT_RE.exec(body);
  if (warning) return warning[1].trim().slice(0, 240);
  if (body.length > 360 || (!EXPLICIT_ERROR_PREFIX_RE.test(body) && UI_FIX_PROSE_RE.test(body))) return null;
  return LEADING_SHORT_FAILURE_RE.exec(body)?.[1].trim().slice(0, 240) ?? null;
}

export function defaultExecution(model: string, bin: string | null = null): ResolvedExecution {
  return { model, bin, fallbackFromModel: null, launcherPath: null, env: undefined, slot: null, source: bin ? 'override' : 'default' };
}

/** A slot hook can replace HOME and even the executable. Only its own adapters can use it. */
export function resolveHarnessExecution(runner: AgentRunnerKind, ctx: ExecutionResolveContext, resolver?: ExecutionResolverFn | null) {
  if (harnesses[runner].account === 'native') return Promise.resolve(defaultExecution(ctx.model));
  return resolveExecution(ctx, resolver ?? undefined);
}

export async function resolveExecution(
  ctx: ExecutionResolveContext,
  hookResolver?: ExecutionResolverFn | null,
): Promise<ResolvedExecution> {
  const bin = ctx.binOverride?.trim() || process.env.SHIPBOX_AGENT_BIN?.trim() || process.env.SHIPBOX_AGY_BIN?.trim();
  if (bin) return defaultExecution(ctx.model, bin);
  // Hooks predating requiredSlot already filter their pool with excludeSlots.has().
  const chosen = await hookResolver?.(ctx.requiredSlot == null ? ctx : {
    ...ctx, excludeSlots: { has: slot => slot !== ctx.requiredSlot || !!ctx.excludeSlots?.has(slot) },
  });
  if (!chosen) return defaultExecution(ctx.model);
  return {
    model: chosen.model ?? ctx.model,
    fallbackFromModel: chosen.fallbackFromModel ?? null,
    bin: chosen.bin ?? null,
    launcherPath: chosen.launcherPath ?? null,
    env: chosen.env,
    slot: chosen.slot ?? null,
    source: chosen.exhausted ? 'exhausted' : 'hook',
    ...(chosen.exhausted && { exhausted: true, exhaustedReason: chosen.exhaustedReason }),
  };
}
