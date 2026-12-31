import type { AgentRunnerKind } from './types';

// Adapter capabilities. Workflow stages do not infer session or account compatibility from model IDs.
export const harnesses = {
  claude:    { session: 'cli', account: 'native', workspace: 'local' },
  codex:     { session: 'cli', account: 'native', workspace: 'local' },
  'agy-acp': { session: 'acp', account: 'hook', workspace: 'local' },
  command:   { session: 'none', account: 'hook', workspace: 'custom' },
  amp:       { session: 'cli', account: 'native', workspace: 'local' },
  'amp-orb': { session: 'none', account: 'native', workspace: 'remote' },
  pi:        { session: 'cli', account: 'native', workspace: 'local' },
} as const satisfies Record<AgentRunnerKind, {
  session: 'cli' | 'acp' | 'none'; account: 'native' | 'hook'; workspace: 'local' | 'remote' | 'custom';
}>;
export const AGENT_RUNNERS = Object.keys(harnesses) as AgentRunnerKind[];
export const CONTINUING_RUNNERS = new Set(AGENT_RUNNERS.filter(r => harnesses[r].session !== 'none'));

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
  if (runner === 'pi' || runner === 'amp' || runner === 'amp-orb') return chosen.includes('/');
  if (runner === 'command') return true;
  if (chosen.includes('/')) return false;
  if (runner === 'agy-acp') return !OPENAI_MODEL_RE.test(chosen);
  if (runner === 'claude') return !/^gemini-/i.test(chosen) && !OPENAI_MODEL_RE.test(chosen);
  if (runner === 'codex') return !/^(?:gemini-|claude-)/i.test(chosen);
  return true;
}
