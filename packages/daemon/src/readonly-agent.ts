import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import { loadDaemonGlobalConfig } from './env';
import {
  AgentResponseFailureError, detectAcpSoftFailure, QuotaExhaustedError, resolveHarnessExecution, type ExecutionResolverFn,
} from './execution';
import { normalizeRunnerModel } from './policy';
import { projectIndex } from './project-evidence';
import { startReadOnlyRepoMcp } from './repo-readonly-mcp';
import type { AgentRunnerKind, DaemonLogger } from './types';

const DEFAULT_CHECK_MCP_CALLS = 24;
const DEFAULT_CHECK_MCP_BYTES = 12_288;
const READONLY_MCP_GUIDE = [
  '只读检索方式：当前工作目录为空只读目录。请仅通过 `repo_ro` MCP 服务器上的 3 个只读工具查看仓库：repo_find({ pattern })、repo_grep({ query, pathGlob? })、repo_read({ path, start?, end? })。',
  `工具预算：最多 ${DEFAULT_CHECK_MCP_CALLS} 次 MCP 调用；先用 repo_grep / repo_find 定位，再用 repo_read 读关键行段。`,
  '严禁调用 run_command / write_file / edit_file / invoke_subagent（会被拒绝或中止核查）。',
].join('\n');

export interface ReadOnlyAgentUsage {
  readonly costCny: number | null;
  readonly model: string;
  readonly accountSlot: number | null;
  readonly sessionId: string | null;
}

export interface ReadOnlyAgentInput {
  readonly runner: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly model: string;
  readonly appId: string;
  readonly cwd: string;
  readonly homeDir: string;
  readonly blocks: readonly AcpContentBlock[];
  readonly systemPrompt: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly agyBin?: string;
  readonly spawnImpl?: CliRunnerSpawnFn;
  readonly maxMcpCalls?: number;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onPartialUsage?: (usage: ReadOnlyAgentUsage) => void;
  readonly logger?: DaemonLogger;
}

export interface ReadOnlyAgentReply extends ReadOnlyAgentUsage {
  readonly text: string;
}

/** One agent run that may read the working directory and nothing else. `command` and `amp-orb` cannot enforce that. */
export async function runReadOnlyAgent(input: ReadOnlyAgentInput): Promise<ReadOnlyAgentReply> {
  const { runner, cwd, homeDir, blocks, systemPrompt, timeoutMs, idleTimeoutMs, signal, logger, onPartialUsage } = input;
  signal?.throwIfAborted();
  const requested = normalizeRunnerModel(runner, input.model);
  const account = await resolveHarnessExecution(runner, { purpose: 'triage', model: requested, appId: input.appId, homeDir }, input.executionResolver ?? undefined);
  signal?.throwIfAborted();
  if (account.exhausted || account.source === 'exhausted') throw new QuotaExhaustedError(requested, null, account.exhaustedReason);
  const model = account.model || requested;
  let reply: { text: string; costCny: number | null; sessionId: string | null; stopReason?: string };
  let sessionId: string | null = null;
  let costCny: number | null = null;
  if (runner === 'agy-acp') {
    const index = await projectIndex(cwd);
    signal?.throwIfAborted();
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'shipbox-ro-check-'));
    chmodSync(emptyDir, 0o500);
    const mcp = startReadOnlyRepoMcp(index, {
      maxCalls: input.maxMcpCalls ?? DEFAULT_CHECK_MCP_CALLS,
      maxResponseBytes: DEFAULT_CHECK_MCP_BYTES,
    });
    const env: Record<string, string | undefined> = { ...account.env, REX_BLOCK: undefined, REX_SERVER: undefined };
    const client = new AcpRpcClient({
      writable: false,
      agyBin: input.agyBin ?? account.bin ?? undefined,
      env,
      homeDir,
      mcpServers: [{ type: 'http', name: mcp.serverName, url: mcp.url, headers: mcp.headers }],
      allowedMcpServers: [mcp.serverName],
      logger,
      spawnImpl: input.spawnImpl,
    });
    const abort = () => void client.dispose('Read-only run aborted');
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      sessionId = await client.openSession({ cwd: emptyDir, model, systemPromptAppend: `${systemPrompt}\n\n${READONLY_MCP_GUIDE}` });
      reply = await client.prompt(blocks, { timeoutMs, idleTimeoutMs, onUsage: cny => { costCny = cny; } });
    } catch (error) {
      if (sessionId !== null || costCny !== null) onPartialUsage?.({ model, accountSlot: account.slot, sessionId, costCny });
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      await client.dispose().catch(() => {});
      mcp.stop();
      try { chmodSync(emptyDir, 0o700); rmSync(emptyDir, { recursive: true, force: true }); } catch {}
    }
  } else {
    const pricing = loadDaemonGlobalConfig(false, homeDir);
    try {
      reply = await runCliAgentPrompt({
        runner, runnerCommand: input.runnerCommand, cwd, blocks, systemPrompt, model: model || null, bin: account.bin, env: account.env,
        tools: 'readonly', allowWrite: false, usdToCny: pricing.usdToCny, pricing, homeDir, timeoutMs, idleTimeoutMs, signal, logger,
        onSessionId: id => { sessionId = id; },
        onUsage: (_turns, cny) => { costCny = cny; },
        spawnImpl: input.spawnImpl,
      });
    } catch (error) {
      if (sessionId !== null || costCny !== null) onPartialUsage?.({ model, accountSlot: account.slot, sessionId, costCny });
      throw error;
    }
  }
  const soft = detectAcpSoftFailure(reply.text);
  if (soft) throw new AgentResponseFailureError('soft_failure', soft, model, account.slot, reply);
  if (!reply.text.trim()) {
    const reason = reply.stopReason === 'cancelled' ? 'turn cancelled (empty reply)' : 'empty reply';
    throw new AgentResponseFailureError('malformed_response', reason, model, account.slot, reply);
  }
  return { text: reply.text, costCny: reply.costCny, sessionId: reply.sessionId, model, accountSlot: account.slot };
}
