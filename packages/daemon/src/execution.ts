export type ModelFamily = 'claude' | 'gemini' | 'openai' | 'other';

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
  readonly excludeSlots?: ReadonlySet<number>;
}

export interface ExecutionOverride {
  readonly model?: string;
  readonly fallbackFromModel?: string | null;
  readonly bin?: string | null;
  readonly launcherPath?: string | null;
  readonly env?: Readonly<Record<string, string>>;
  readonly slot?: number | null;
  readonly exhausted?: boolean;
  readonly exhaustedReason?: string;
}

export type ExecutionResolverFn = (
  ctx: ExecutionResolveContext,
) => Promise<ExecutionOverride | ResolvedExecution | null | void> | ExecutionOverride | ResolvedExecution | null | void;

export class QuotaExhaustedError extends Error {
  readonly requestedModel: string;
  readonly fallbackModel: string | null;
  constructor(requestedModel: string, fallbackModel: string | null, reason?: string) {
    const models = fallbackModel ? `${requestedModel} (fallback: ${fallbackModel})` : requestedModel;
    super(reason || `Quota exhausted for ${models}; paused automatic execution until quota resets.`);
    this.name = 'QuotaExhaustedError';
    this.requestedModel = requestedModel;
    this.fallbackModel = fallbackModel;
  }
}

export type AgentResponseFailureKind = 'soft_failure' | 'malformed_response';

const responsePreview = (text: string, maxLen = 480): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, maxLen);

export class AgentResponseFailureError extends Error {
  readonly kind: AgentResponseFailureKind;
  readonly reason: string;
  readonly responsePreview: string;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly sessionId: string | null;
  readonly stopReason: string | null;
  readonly costCny: number | null;

  constructor(
    kind: AgentResponseFailureKind,
    reason: string,
    details: {
      readonly responseText?: string;
      readonly model?: string | null;
      readonly accountSlot?: number | null;
      readonly sessionId?: string | null;
      readonly stopReason?: string | null;
      readonly costCny?: number | null;
    } = {},
  ) {
    const label = kind === 'malformed_response' ? 'Malformed agent response' : 'Agent provider error';
    const model = details.model?.trim() || null;
    super(`${label}${model ? ` (${model})` : ''}: ${reason}`);
    this.name = 'AgentResponseFailureError';
    this.kind = kind;
    this.reason = reason;
    this.responsePreview = responsePreview(details.responseText ?? '');
    this.model = model;
    this.accountSlot = typeof details.accountSlot === 'number' && Number.isInteger(details.accountSlot) && details.accountSlot >= 1 ? details.accountSlot : null;
    this.sessionId = details.sessionId?.trim() || null;
    this.stopReason = details.stopReason?.trim() || null;
    this.costCny = typeof details.costCny === 'number' && Number.isFinite(details.costCny) ? details.costCny : null;
  }
}

/** @deprecated Use QuotaExhaustedError. */
export { QuotaExhaustedError as AgyQuotaExhaustedError };

const MAX_SOFT_FAILURE_LEN = 420;
const CLAUDE_FAMILY_RE = /^claude-/i;
const GEMINI_FAMILY_RE = /^gemini-/i;
const OPENAI_FAMILY_RE = /^(?:gpt-|o1|o3|o4|codex)/i;
const EXPLICIT_ERROR_PREFIX_RE = /^(?:⚠\uFE0F?\s*|(?:error|warning|fatal|failed|notice|request failed)[:,-]\s*)/i;
const UI_FIX_PROSE_RE = /\b(?:toast|banner|modal|dialog|component|handler|button|page|check|tests?|redirects?|displays?|renders?|fixed|patched|updated|added|verified|inverted)\b/i;
const LEADING_WARNING_RE = /^(?:⚠\uFE0F?|❌|🚫)\s*([^\n]*(?:quota|rate[- ]?limit|limit (?:reached|exceeded)|subscription|authentication|session expired|unauthorized|credits? exhausted)[^\n]*)/i;
const LEADING_PROVIDER_ALERT_RE = /^(?:(?:⚠\uFE0F?\s*)?(?:(?:error|warning|notice|fatal|failed|request failed)[:,-]?\s*)?)((?:third[- ]party quota reached|please switch to gemini models|upgrade your subscription to continue)[^\n]*)/i;
const LEADING_SHORT_FAILURE_RE = /^(?:(?:error|warning|fatal|failed|notice|sorry|unable to[^.!?\n]*|request failed)[:,-]?\s*)?(?:your\s+|account\s+|api\s+|model\s+|third[- ]party\s+)?((?:quota (?:reached|exceeded|exhausted|limit)|insufficient quota|rate[- ]?limit exceeded|too many requests|authentication required|session expired|please switch to gemini models|upgrade your subscription|you(?:'ve| have) (?:reached|exceeded) your (?:[\w-]+\s+){0,3}(?:quota|rate[- ]?limit|limit))[^\n]*)/i;

export function classifyModelFamily(modelId: string): ModelFamily {
  const lower = modelId.trim().toLowerCase();
  if (CLAUDE_FAMILY_RE.test(lower)) return 'claude';
  if (GEMINI_FAMILY_RE.test(lower)) return 'gemini';
  if (OPENAI_FAMILY_RE.test(lower)) return 'openai';
  return 'other';
}

export function detectSoftFailure(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? '';
  if (lastLine) {
    const tailExact = LEADING_PROVIDER_ALERT_RE.exec(lastLine);
    if (tailExact) return tailExact[1]!.trim().slice(0, 240);
    const tailWarn = LEADING_WARNING_RE.exec(lastLine);
    if (tailWarn && !UI_FIX_PROSE_RE.test(lastLine)) return tailWarn[1]!.trim().slice(0, 240);
  }
  if (trimmed.length > MAX_SOFT_FAILURE_LEN) return null;
  const warnMatch = LEADING_WARNING_RE.exec(trimmed);
  if (warnMatch) return warnMatch[1]!.trim().slice(0, 240);
  const exactMatch = LEADING_PROVIDER_ALERT_RE.exec(trimmed);
  if (exactMatch) return exactMatch[1]!.trim().slice(0, 240);
  if (trimmed.length <= 360) {
    const shortMatch = LEADING_SHORT_FAILURE_RE.exec(trimmed);
    if (shortMatch) {
      const hasExplicitPrefix = EXPLICIT_ERROR_PREFIX_RE.test(trimmed);
      if (!hasExplicitPrefix && UI_FIX_PROSE_RE.test(trimmed)) return null;
      return shortMatch[1]!.trim().slice(0, 240);
    }
  }
  return null;
}

export { detectSoftFailure as detectAcpSoftFailure };

export async function resolveExecution(
  ctx: ExecutionResolveContext,
  hookResolver?: ExecutionResolverFn | null,
): Promise<ResolvedExecution> {
  const pinnedBin = ctx.binOverride?.trim() || process.env.SHIPBOX_AGENT_BIN?.trim() || process.env.SHIPBOX_AGY_BIN?.trim() || '';
  if (pinnedBin) {
    return {
      model: ctx.model,
      fallbackFromModel: null,
      bin: pinnedBin,
      launcherPath: null,
      env: undefined,
      slot: null,
      source: 'override',
    };
  }
  if (hookResolver) {
    const res = await hookResolver(ctx);
    if (res) {
      if (res.exhausted) {
        return {
          model: res.model ?? ctx.model,
          fallbackFromModel: res.fallbackFromModel ?? null,
          bin: res.bin ?? null,
          launcherPath: res.launcherPath ?? null,
          env: res.env,
          slot: res.slot ?? null,
          source: 'exhausted',
          exhausted: true,
          exhaustedReason: res.exhaustedReason,
        };
      }
      return {
        model: res.model ?? ctx.model,
        fallbackFromModel: res.fallbackFromModel ?? null,
        bin: res.bin ?? null,
        launcherPath: res.launcherPath ?? null,
        env: res.env,
        slot: res.slot ?? null,
        source: 'hook',
      };
    }
  }
  return {
    model: ctx.model,
    fallbackFromModel: null,
    bin: null,
    launcherPath: null,
    env: undefined,
    slot: null,
    source: 'default',
  };
}
