import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { RunnerPromptInput } from './agent-runner';
import { buildSanitizedChildEnv } from './env';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export class MissingRunnerSession extends Error {
  constructor(readonly runner: RunnerPromptInput['runner'], readonly sessionId: string) {
    super(`Runner '${runner}' could not find session ${sessionId}`);
    this.name = 'MissingRunnerSession';
  }
}

export function resumeId({ runner, resumeSessionId: id }: RunnerPromptInput) {
  if (id == null) return;
  // Codex can start a new thread for a name. Pi treats a path as a writable
  // file, silently creating a new session there if it doesn't exist.
  if ((runner === 'codex' && !uuid.test(id)) ||
    ((runner === 'pi' || runner === 'claude') && (!/^[\w][\w.-]*$/.test(id) || /\.jsonl$/i.test(id)))) {
    throw new Error(`Invalid ${runner} session ID`);
  }
  return id.trim();
}

// Both Pi and Claude can report "not found" for an unreadable record.
// Check only names in the current project, never other projects or file contents.
function fileAbsent(input: RunnerPromptInput, id: string) {
  const env = buildSanitizedChildEnv(input.env);
  if (!env.HOME) return false;
  const expand = (s: string) => path.resolve(input.cwd, s.replace(/^~(?=$|\/)/, env.HOME!));
  const cwd = realpathSync(input.cwd);
  const claude = input.runner === 'claude';
  const dir = claude
    ? path.join(expand(env.CLAUDE_CONFIG_DIR || '~/.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'))
    : env.PI_CODING_AGENT_SESSION_DIR ? expand(env.PI_CODING_AGENT_SESSION_DIR)
      : path.join(expand(env.PI_CODING_AGENT_DIR || '~/.pi/agent'), 'sessions', `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
  try {
    return !readdirSync(dir).some(name => claude ? name === `${id}.jsonl` : name.endsWith(`_${id}.jsonl`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

export interface StartupResult {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  startup_failure_reason?: string;
  num_turns?: number;
  total_cost_usd?: number;
  errors?: string[];
}

/** Only startup diagnostics for this exact ID, never a tool's output or a
 * truncated stderr tail. Amp combines "not found" and "access denied". */
export function checkResumeFailure(input: RunnerPromptInput, exit: number, stderr: string, lines: number, result?: StartupResult) {
  const { resumeSessionId: id, runner } = input;
  if (exit !== 1 || !id || !uuid.test(id) || input.signal?.aborted || stderr.length >= 400) return;
  const message = stderr.trim();
  if (runner === 'pi' && !lines && message === `No session found matching '${id}'` && fileAbsent(input, id)) {
    throw new MissingRunnerSession(runner, id);
  }
  if (runner === 'codex' && !lines &&
    message === `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`) {
    throw new MissingRunnerSession(runner, id);
  }
  const missing = `No conversation found with session ID: ${id}`;
  if (runner === 'claude' && lines === 1 && result?.type === 'result' && result.subtype === 'error_during_execution'
    && result.is_error && result.session_id === id && result.startup_failure_reason === 'resume_target_not_found'
    && result.num_turns === 0 && result.total_cost_usd === 0 && result.errors?.length === 1 && result.errors[0] === missing
    && message === missing && fileAbsent(input, id)) throw new MissingRunnerSession(runner, id);
}
