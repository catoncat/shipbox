import type { AgentRunnerKind } from './types';

export const AGENT_RUNNERS = ['claude', 'codex', 'agy-acp', 'command', 'amp-orb', 'pi'] as const satisfies readonly AgentRunnerKind[];

/** These runners take another message in the session of the worker. */
export const CONTINUING_RUNNERS: ReadonlySet<AgentRunnerKind> = new Set(['agy-acp', 'claude', 'pi']);

const OPENAI_MODEL_RE = /^(?:gpt-|o1(?:[-.\s]|$)|o3(?:[-.\s]|$)|o4(?:[-.\s]|$)|codex\b)/i;

export const isAgentRunnerKind = (v: string): v is AgentRunnerKind =>
  (AGENT_RUNNERS as readonly string[]).includes(v);

export function isPiModel(model: string | null | undefined): boolean {
  return Boolean(model?.trim().includes('/'));
}

export function isOpenAiModel(model: string | null | undefined): boolean {
  return OPENAI_MODEL_RE.test(model?.trim() ?? '');
}

export function isModelCompatibleWithRunner(runner: AgentRunnerKind, model: string | null | undefined): boolean {
  const chosen = model?.trim() ?? '';
  if (!chosen || isAgentRunnerKind(chosen)) return false;
  if (runner === 'pi' || runner === 'amp-orb') return chosen.includes('/');
  if (runner === 'command') return true;
  if (chosen.includes('/')) return false;
  if (runner === 'agy-acp') return !OPENAI_MODEL_RE.test(chosen);
  if (runner === 'claude') return !/^gemini-/i.test(chosen) && !OPENAI_MODEL_RE.test(chosen);
  if (runner === 'codex') return !/^(?:gemini-|claude-)/i.test(chosen);
  return true;
}
