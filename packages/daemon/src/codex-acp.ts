import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AcpContentBlock } from './acp-client';

export interface CodexReply {
  sessionId?: string;
  state?: string;
  accounts?: { active?: boolean; email?: string; organization?: string }[];
  agentCapabilities?: { sessionCapabilities?: { resume?: object }; _meta?: { lody?: { steering?: { version?: number } } } };
  configOptions?: { id: string; currentValue: unknown }[];
  outcome?: string;
}
type Request = (method: string, params: Record<string, unknown>, timeout?: number) => Promise<CodexReply>;

export function codexAcpCommand(adapter: string) {
  // Both the standalone executable and the bundled JS entry point use CODEX_PATH.
  const codex = process.env.SHIPBOX_CODEX_BIN?.trim() || 'codex';
  const bin = Bun.which(codex);
  if (!bin) throw new Error('Codex executable not found');
  return { args: /\.[cm]?js$/i.test(adapter) ? ['node', adapter] : [adapter], bin };
}

export interface CodexSession {
  sessionId: string;
  model: string;
  accountRef: string | null;
  mode: string;
  continuity: 'new' | 'resumed' | 'rebuilt';
}

async function accountReference(request: Request, cwd: string) {
  // A cold adapter initially reports unknown. No credentials or account names go to the order.
  for (let attempt = 0; attempt < 12; attempt++) {
    const status = await request('auth/status', {}, 10_000);
    if (status.state === 'unauthenticated') throw new Error('Codex authentication required. Sign in with Codex.');
    if (status.state === 'authenticated') {
      const active = status.accounts?.find(a => a.active);
      if (!active?.email) return null;
      return createHash('sha256').update(JSON.stringify([
        active.email, active.organization, process.env.CODEX_HOME || process.env.HOME, cwd,
      ])).digest('hex');
    }
    if (status.state !== 'unknown') break;
    await delay(150);
  }
  return null;
}

export async function requireCodexAccount(request: Request, cwd: string, expected: string | null) {
  if (expected) {
    await request('session/options', { cwd });
    if (await accountReference(request, cwd) === expected) return expected;
  }
  throw new Error('无法确认原 Codex 账号和工作目录。请核对登录后继续，或明确选择新会话。');
}

export function missingCodexThread(error: unknown, id: string) {
  if (!(error instanceof Error)) return false;
  const message = error.message.replace(/^ACP RPC error: /, '');
  return [`no rollout found for thread id ${id}`, `thread not found: ${id}`].includes(message);
}

export interface CodexResume { sessionId: string; accountRef: string | null; rebuild?: boolean }

export async function openCodexSession(request: Request, capabilities: CodexReply['agentCapabilities'], opts: {
  cwd: string; model: string; writable?: boolean; resume?: CodexResume; customerWorkspace?: string;
}): Promise<CodexSession> {
  const { cwd, model, resume } = opts;
  // Only the verified, per-order checkout may accompany a writer. ACP v1
  // preserves extension metadata even when it strips unknown top-level fields.
  const roots = opts.writable && opts.customerWorkspace ? [path.resolve(opts.customerWorkspace)] : undefined;
  const params = { cwd: path.resolve(cwd), mcpServers: [], ...(roots && { _meta: { additionalRoots: roots } }) };
  // Wake the native app server before asking who is signed in. Never open an unverified thread.
  let opened: CodexReply | undefined;
  if (!resume) opened = await request('session/new', params);
  const accountRef = resume
    ? await requireCodexAccount(request, params.cwd, resume.accountRef)
    : await accountReference(request, params.cwd);
  if (resume && !resume.rebuild && capabilities?.sessionCapabilities?.resume) {
    try {
      opened = await request('session/resume', { ...params, sessionId: resume.sessionId });
      if (opened.sessionId && opened.sessionId !== resume.sessionId) throw new Error('Codex resumed another session');
    } catch (error) {
      // A lost rollout is recoverable from the order. Never mask a lock, permission or network failure.
      if (!missingCodexThread(error, resume.sessionId)) throw error;
    }
  }
  const resumed = Boolean(resume && opened);
  opened ??= await request('session/new', params);
  const sessionId = resumed ? resume!.sessionId : opened.sessionId;
  if (!sessionId?.trim()) throw new Error('Missing Codex session ID');
  let config = opened.configOptions;
  const current = (id: string) => config?.find(o => o.id === id)?.currentValue;
  const select = async (id: string, value: string) => {
    if (current(id) === value) return;
    const reply = await request('session/set_config_option', { sessionId, configId: id, value }).catch(error => {
      if (String(error).includes('Invalid params')) throw new Error(`Codex does not offer ${id} ${value}`);
      throw error;
    });
    config = reply.configOptions;
    if (current(id) !== value) throw new Error(`Codex did not select ${id} ${value}`);
  };
  if (model) await select('model', model);
  // A host can pin a named native profile, e.g. when the worker is already sandboxed.
  // Neither the work order nor a repository can opt in. Review is always read-only.
  const profile = process.env.SHIPBOX_CODEX_PERMISSION_PROFILE?.trim();
  const mode = !opts.writable ? 'read-only' : profile ? 'permission-profile:' + profile : 'agent';
  await select('mode', mode);
  const selected = current('model');
  if (typeof selected !== 'string' || !selected || (model && selected !== model)) throw new Error('Codex model unavailable');
  return { sessionId, accountRef, model: selected, mode, continuity: resumed ? 'resumed' : resume ? 'rebuilt' : 'new' };
}

/** At most one steer in flight. The applied notification may precede the RPC response. */
export class CodexSteering {
  private pending?: { sessionId: string; steerId: string; applied: () => void; cancel: () => void };
  cancel() { this.pending?.cancel(); }
  acknowledge(sessionId?: string, steerId?: string) {
    const p = this.pending;
    if (p && p.sessionId === sessionId && p.steerId === steerId) p.applied();
  }

  async send(request: Request, sessionId: string, prompt: readonly AcpContentBlock[]) {
    if (this.pending) return false;
    const steerId = randomUUID();
    const receipt = Promise.withResolvers<boolean>();
    const cancel = () => receipt.reject(new Error('Codex 插话送达未确认，请核对后继续。'));
    const timer = setTimeout(cancel, 15_000);
    let injected = false;
    let landed = false;
    this.pending = { sessionId, steerId, applied: () => {
      landed = true;
      if (injected) receipt.resolve(true);
    }, cancel };
    try {
      void request('_lody/session/steer', { sessionId, prompt, steerId }, 15_000).then(reply => {
        if (reply.outcome === 'injected') {
          injected = true;
          if (landed) receipt.resolve(true);
        } else if (!landed && reply.outcome === 'promptRequired') receipt.resolve(false);
        else cancel();
      }, error => {
        if (!landed && /no active Codex turn|method not found|invalid params/i.test(String(error))) receipt.resolve(false);
        else cancel();
      });
      return await receipt.promise;
    } finally {
      clearTimeout(timer);
      this.pending = undefined;
    }
  }
}
