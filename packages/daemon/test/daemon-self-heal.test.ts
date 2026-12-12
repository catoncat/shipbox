import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { AcpRpcClient, type AcpProcessLike, type AcpSpawnFn } from '../src/acp-client';
import { QuotaExhaustedError } from '../src/execution';
import { createDaemonLogger, PluginBus } from '../src/index';
import { runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { AcpWorkerManager, buildWorkerPrompt } from '../src/plugin-acp-worker';
import { type ExecCmdFn } from '../src/plugin-rex';
import { DEFAULT_SELF_HEAL_POLICY, DEFAULT_TRIAGE_POLICY, mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../src/policy';
import { DaemonReconciler } from '../src/reconciler';
import { buildIncidentFingerprint, resolveShipboxRepoRoot, ShipboxSelfHealer, shouldSkipSelfHealIncident } from '../src/self-heal';
import { focusSelfHealSession, readSelfHealStatus } from '../src/self-heal-status';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, SelfHealIncident, SelfHealPolicyConfig } from '../src/types';
import { hasTerminalWorkerDirective, inspectAgyOrphanedTaskCompletion, probeAgySessionActivity } from '../src/worker-activity';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const silentLogger = createDaemonLogger(() => {});
const enc = new TextEncoder();

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeFakeShipboxRepo(dir: string): string {
  mkdirSync(path.join(dir, 'packages', 'daemon'), { recursive: true });
  writeFileSync(path.join(dir, 'packages', 'daemon', 'package.json'), '{"name":"@shipbox/daemon"}\n', 'utf8');
  return dir;
}

function createMockAcp(
  onPrompt: (ctx: {
    sessionId: string;
    cwd?: string;
    emitUpdate: (sid: string, text: string) => void;
  }) => Promise<{ text?: string }>,
  fixedSessionId = 'parent-sess-0001',
) {
  let seq = 0;
  const spawnImpl: AcpSpawnFn = (_cmd, opts) => {
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { outCtrl = c; } });
    const emit = (obj: Record<string, unknown>) => { try { outCtrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch {} };
    const closeProc = () => { try { outCtrl.close(); } catch {} resolveExit(0); };
    let buf = '';
    const proc: AcpProcessLike = {
      stdout, exited, kill: closeProc,
      stdin: {
        end: closeProc,
        write(chunk) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            const { id, method, params = {} } = frame;
            if (method === 'initialize') emit({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
            else if (method === 'session/new') emit({ jsonrpc: '2.0', id, result: { sessionId: seq++ === 0 ? fixedSessionId : `${fixedSessionId}-${seq}` } });
            else if (method === 'session/set_model' || method === 'session/close') emit({ jsonrpc: '2.0', id, result: {} });
            else if (method === 'session/prompt') {
              const sid = String(params.sessionId ?? '');
              void onPrompt({
                sessionId: sid, cwd: opts.cwd,
                emitUpdate: (targetSid, text) => emit({
                  jsonrpc: '2.0', method: 'session/update',
                  params: { sessionId: targetSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
                }),
              }).then(res => emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', text: res.text ?? '' } }))
                .catch(err => emit({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }));
            }
          }
        },
      },
    };
    return proc;
  };
  return { spawnImpl };
}

function writeTranscript(slotHome: string, convId: string, content: string, mtimeSec: number): string {
  const filePath = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  utimesSync(filePath, mtimeSec, mtimeSec);
  return filePath;
}

describe('worker external activity probe & idle watchdog', () => {
  test('probeAgySessionActivity traverses nested subagents & task logs while ignoring unrelated sessions', async () => {
    const slotHome = harness.makeTempDir('probe-home');
    const nowSec = Math.floor(Date.now() / 1000);
    const parentId = 'parent-1111-2222';
    const childId = 'child-3333-4444';
    const grandId = 'grand-5555-6666';
    const unrelatedId = 'other-9999-8888';

    writeTranscript(
      slotHome,
      parentId,
      JSON.stringify({ content: `file://${slotHome}/.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript.jsonl` }) + '\n',
      nowSec - 500,
    );
    writeTranscript(
      slotHome,
      childId,
      `{"log":"file:\\/\\/${slotHome.replaceAll('/', '\\/')}\\/.gemini\\/antigravity-cli\\/brain\\/${grandId}\\/.system_generated\\/logs\\/transcript.jsonl"}\n`,
      nowSec - 120,
    );
    writeTranscript(slotHome, grandId, '{"step":1}\n', nowSec - 15);
    // Unrelated concurrent worker session updated RIGHT NOW — must NOT be picked up!
    writeTranscript(slotHome, unrelatedId, '{"step":99}\n', nowSec);

    const r1 = await probeAgySessionActivity({ slotHome, sessionId: parentId });
    expect(r1).not.toBeNull();
    expect(Math.round(r1!.lastActivityMs / 1000)).toBe(nowSec - 15);
    expect(r1!.activity).toContain('grand-55');

    // Background task log inside subagent advances mtime further
    const taskLog = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'tasks', 'task-7.log');
    mkdirSync(path.dirname(taskLog), { recursive: true });
    writeFileSync(taskLog, 'running tests...\n', 'utf8');
    utimesSync(taskLog, nowSec - 3, nowSec - 3);
    const r2 = await probeAgySessionActivity({ slotHome, sessionId: parentId });
    expect(Math.round(r2!.lastActivityMs / 1000)).toBe(nowSec - 3);
    expect(r2!.activity).toContain('task-7.log');

    // Path traversal rejected
    expect(await probeAgySessionActivity({ slotHome, sessionId: '../escape' })).toBeNull();
  });

  test('AcpRpcClient extends idle timer via probeActivity & anySessionResetsIdle, then kills once truly idle', async () => {
    const activities: string[] = [];
    let probeCalls = 0;
    const extendingMock = createMockAcp(async () => {
      await Bun.sleep(115);
      return { text: 'done-after-subagent' };
    });
    const c1 = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: extendingMock.spawnImpl, logger: silentLogger });
    await c1.initialize();
    const s1 = await c1.newSession({ cwd: '/tmp' });
    const okRes = await c1.prompt(s1.sessionId, [{ type: 'text', text: 'go' }], {
      timeoutMs: 5000,
      idleTimeoutMs: 50,
      onActivity: a => activities.push(a),
      probeActivity: () => {
        probeCalls += 1;
        return { lastActivityMs: Date.now() - 5, activity: `子代理活跃 #${probeCalls}` };
      },
    });
    expect(okRes.text).toBe('done-after-subagent');
    expect(probeCalls).toBeGreaterThanOrEqual(1);
    expect(activities.some(a => a.includes('子代理活跃'))).toBe(true);
    await c1.dispose();

    // Stops advancing after 1 extension -> stalls cleanly
    const frozenAt = Date.now() + 25;
    let calls2 = 0;
    const freezeMock = createMockAcp(async () => new Promise(() => {}));
    const c2 = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: freezeMock.spawnImpl, logger: silentLogger, killGraceMs: 10 });
    await c2.initialize();
    const s2 = await c2.newSession({ cwd: '/tmp' });
    await expect(
      c2.prompt(s2.sessionId, [{ type: 'text', text: 'hang' }], {
        timeoutMs: 5000,
        idleTimeoutMs: 45,
        probeActivity: () => {
          calls2 += 1;
          return { lastActivityMs: calls2 === 1 ? Date.now() - 5 : frozenAt - 500, activity: 'subagent' };
        },
      }),
    ).rejects.toThrow(/ACP prompt stalled \(no activity for 45ms\)/i);
    expect(calls2).toBeGreaterThanOrEqual(2);

    // anySessionResetsIdle resets on child session/update; false does NOT
    const childUpdateMock = createMockAcp(async ({ emitUpdate }) => {
      for (let i = 0; i < 4; i += 1) {
        await Bun.sleep(22);
        emitUpdate('child-session-xyz', 'working');
      }
      return { text: 'survived' };
    });
    const c3 = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: childUpdateMock.spawnImpl, logger: silentLogger });
    await c3.initialize();
    const s3 = await c3.newSession({ cwd: '/tmp' });
    const r3 = await c3.prompt(s3.sessionId, [{ type: 'text', text: 'go' }], { timeoutMs: 5000, idleTimeoutMs: 50, anySessionResetsIdle: true });
    expect(r3.text).toBe('survived');
    await c3.dispose();

    const c4 = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: childUpdateMock.spawnImpl, logger: silentLogger, killGraceMs: 10 });
    await c4.initialize();
    const s4 = await c4.newSession({ cwd: '/tmp' });
    await expect(
      c4.prompt(s4.sessionId, [{ type: 'text', text: 'go' }], { timeoutMs: 5000, idleTimeoutMs: 45, anySessionResetsIdle: false }),
    ).rejects.toThrow(/ACP prompt stalled/i);
  });

  test('AcpWorkerManager survives silent parent while referenced subagent writes transcript, and emits incident on true stall', async () => {
    const homeDir = harness.makeTempDir('worker-subagent-live');
    const repoDir = path.join(homeDir, 'repo');
    initGitRepo(repoDir);
    const store = new DaemonStore(':memory:');
    try {
      const parentSid = 'parent-live-session-1';
      const childSid = 'child-live-session-2';
      let timer: ReturnType<typeof setInterval> | undefined;
      const liveMock = createMockAcp(async () => {
        const nowSec = Date.now() / 1000;
        writeTranscript(
          homeDir, parentSid,
          `{"logAbsoluteUri":"file://${homeDir}/.gemini/antigravity-cli/brain/${childSid}/.system_generated/logs/transcript.jsonl"}\n`,
          nowSec,
        );
        const childFile = writeTranscript(homeDir, childSid, '{"step":1}\n', nowSec);
        timer = setInterval(() => {
          try { writeFileSync(childFile, `{"step":${Date.now()}}\n`, 'utf8'); } catch {}
        }, 20);
        await Bun.sleep(150);
        clearInterval(timer);
        return { text: 'Completed via subagent' };
      }, parentSid);

      const incidents: SelfHealIncident[] = [];
      const mgr = new AcpWorkerManager({
        homeDir, agyBin: '/mock/agy', spawnImpl: liveMock.spawnImpl, logger: silentLogger,
        skillsCatalog: [], idleTimeoutMs: 55, killGraceMs: 10, allowAutoShip: false,
        onIncident: inc => { incidents.push(inc); },
      });
      const wo = store.upsertWorkOrder({ id: 'wo_sub_ok', appId: 'demo-hub', title: 'Subagent task', status: 'queued', track: 'B', threadIds: ['fb_1'] });
      const res = await mgr.runWorkOrder(wo, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      if (timer) clearInterval(timer);
      expect(res.outcome).toBe('completed');
      expect(incidents).toHaveLength(0);

      // Truly stalled worker -> fires worker_stalled incident
      const hangMock = createMockAcp(async () => new Promise(() => {}), 'stalled-session-9');
      const mgr2 = new AcpWorkerManager({
        homeDir, agyBin: '/mock/agy', spawnImpl: hangMock.spawnImpl, logger: silentLogger,
        skillsCatalog: [], idleTimeoutMs: 40, killGraceMs: 10, allowAutoShip: false,
        onIncident: inc => { incidents.push(inc); },
      });
      const wo2 = store.upsertWorkOrder({ id: 'wo_sub_stall', appId: 'demo-hub', title: 'Stalled task', status: 'queued', track: 'B', threadIds: ['fb_2'] });
      const res2 = await mgr2.runWorkOrder(wo2, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      expect(res2.outcome).toBe('failed');
      expect(incidents).toHaveLength(1);
      expect(incidents[0]).toMatchObject({ kind: 'worker_stalled', appId: 'demo-hub', workOrderId: 'wo_sub_stall', acpSessionId: 'stalled-session-9' });

      // Quota exhausted must NOT emit incident
      const mgr3 = new AcpWorkerManager({
        homeDir, logger: silentLogger, skillsCatalog: [],
        spawnImpl: () => { throw new Error('must not spawn'); },
        accountResolver: async () => ({
          model: 'gemini-2.5-pro', fallbackFromModel: null, bin: null, launcherPath: null,
          env: undefined, slot: null, source: 'exhausted', exhausted: true,
          exhaustedReason: new QuotaExhaustedError('gemini-2.5-pro', null).message,
        }),
        onIncident: inc => { incidents.push(inc); },
      });
      const wo3 = store.upsertWorkOrder({ id: 'wo_quota', appId: 'demo-hub', title: 'Quota', status: 'queued', track: 'A', threadIds: ['fb_3'] });
      await mgr3.runWorkOrder(wo3, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      expect(incidents).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('detects completed turn wedged by unclosed background task while rejecting active waits, fenced directives, and stale turns', () => {
    const slotHome = harness.makeTempDir('orphan-inspect');
    const sid = 'orphan-sess-1111';
    const startedAtMs = Date.now() - 2_000;
    const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const oldIso = new Date(startedAtMs - 10_000).toISOString().replace(/\.\d+Z$/, 'Z');
    const nowSec = Date.now() / 1000;

    expect(hasTerminalWorkerDirective('已完成。\n\nUSER_SUMMARY: 新增纯文字改图模式。')).toBe(true);
    expect(hasTerminalWorkerDirective('QUESTION: 请确认是否保留旧入口？')).toBe(true);
    expect(hasTerminalWorkerDirective('NO_CODE_CHANGE: true\nUSER_SUMMARY: 符合设计预期。')).toBe(true);
    expect(hasTerminalWorkerDirective('```text\nUSER_SUMMARY: 仅示例\n```\n等待后台任务中…')).toBe(false);
    expect(hasTerminalWorkerDirective('USER_SUMMARY: <placeholder>')).toBe(false);

    // 1) task-67 closed by SYSTEM_MESSAGE, task-84 still unclosed, final PLANNER_RESPONSE has USER_SUMMARY
    const lines = [
      JSON.stringify({ step_index: 67, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sid}/task-67` }),
      JSON.stringify({ step_index: 72, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso, content: `[Message] sender=${sid}/task-67 finished` }),
      JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sid}/task-84` }),
      JSON.stringify({ step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '已提交修复。\n\nUSER_SUMMARY: 支持无需参考图的纯文字改图能力。' }),
    ].join('\n') + '\n';
    const tp = writeTranscript(slotHome, sid, lines, nowSec);
    const fullTp = path.join(path.dirname(tp), 'transcript_full.jsonl');

    const hit = inspectAgyOrphanedTaskCompletion({ transcriptPath: tp, fullTranscriptPath: fullTp, promptStartedAtMs: startedAtMs });
    expect(hit).toBeDefined();
    expect(hit!.unclosedTaskIds).toEqual([`${sid}/task-84`]);
    expect(hit!.text).toContain('USER_SUMMARY: 支持无需参考图的纯文字改图能力。');

    // 2) Truncated compact transcript falls back to transcript_full.jsonl
    const truncatedLines = [
      JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sid}/task-84` }),
      JSON.stringify({ step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '截断摘要…', truncated_fields: ['content'] }),
    ].join('\n') + '\n';
    writeFileSync(tp, truncatedLines, 'utf8');
    writeFileSync(fullTp, `${JSON.stringify({ step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '完整输出\n\nUSER_SUMMARY: 已上线纯文字改图。' })}\n`, 'utf8');
    const fromFull = inspectAgyOrphanedTaskCompletion({ transcriptPath: tp, fullTranscriptPath: fullTp, promptStartedAtMs: startedAtMs });
    expect(fromFull?.text).toContain('USER_SUMMARY: 已上线纯文字改图。');

    // 3) Closed via manage_task(kill) -> no unclosed tasks -> undefined
    const killedLines = [
      JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sid}/task-84` }),
      JSON.stringify({ step_index: 85, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, tool_calls: [{ name: 'manage_task', args: { Action: '"kill"', TaskId: `"${sid}/task-84"` } }] }),
      JSON.stringify({ step_index: 86, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '完成。\n\nUSER_SUMMARY: 已修复。' }),
    ].join('\n') + '\n';
    writeFileSync(tp, killedLines, 'utf8');
    expect(inspectAgyOrphanedTaskCompletion({ transcriptPath: tp, promptStartedAtMs: startedAtMs })).toBeUndefined();

    // 4) Waiting mid-flight on background task (no terminal directive) -> undefined
    const midFlightLines = [
      JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sid}/task-84` }),
      JSON.stringify({ step_index: 85, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '已启动后台测试任务，等待完成后继续处理。' }),
    ].join('\n') + '\n';
    writeFileSync(tp, midFlightLines, 'utf8');
    expect(inspectAgyOrphanedTaskCompletion({ transcriptPath: tp, promptStartedAtMs: startedAtMs })).toBeUndefined();

    // 5) Stale previous turn created before promptStartedAtMs -> undefined
    const staleLines = [
      JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: oldIso, content: `Tool is running as a background task with task id: ${sid}/task-84` }),
      JSON.stringify({ step_index: 85, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: oldIso, content: '旧轮次。\n\nUSER_SUMMARY: 旧提交。' }),
    ].join('\n') + '\n';
    writeFileSync(tp, staleLines, 'utf8');
    expect(inspectAgyOrphanedTaskCompletion({ transcriptPath: tp, promptStartedAtMs: startedAtMs })).toBeUndefined();
  });

  test('AcpWorkerManager settles completed turn wedged by orphaned background task without stalling, while still stalling mid-flight waits', async () => {
    const homeDir = harness.makeTempDir('worker-orphan-settle');
    const repoDir = path.join(homeDir, 'repo');
    initGitRepo(repoDir);
    const store = new DaemonStore(':memory:');
    try {
      const wedgedSid = 'orphan-wedged-session-1';
      const wedgedMock = createMockAcp(async ({ sessionId, cwd, emitUpdate }) => {
        // Simulate worker committing verified code and emitting final USER_SUMMARY, while task-84 never exits.
        writeFileSync(path.join(cwd!, 'feature.ts'), 'export const textEdit = true;\n', 'utf8');
        execFileSync('git', ['add', 'feature.ts'], { cwd: cwd!, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: text edit'], { cwd: cwd!, stdio: 'ignore' });
        const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
        const finalText = '已完成开发与验收并提交。\n\nUSER_SUMMARY: 新增无需参考图的文字改图能力。';
        const transcript = [
          JSON.stringify({ step_index: 84, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sessionId}/task-84` }),
          JSON.stringify({ step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: finalText }),
        ].join('\n') + '\n';
        writeTranscript(homeDir, sessionId, transcript, Date.now() / 1000);
        emitUpdate(sessionId, finalText);
        // Never resolve session/prompt (simulates agy acp waiting forever for leaked grandchild server in task-84)
        return new Promise(() => {});
      }, wedgedSid);

      const incidents: SelfHealIncident[] = [];
      const mgr = new AcpWorkerManager({
        homeDir, agyBin: '/mock/agy', spawnImpl: wedgedMock.spawnImpl, logger: silentLogger,
        skillsCatalog: [], idleTimeoutMs: 1500, orphanedTaskSettleMs: 45, killGraceMs: 10, allowAutoShip: false,
        onIncident: inc => { incidents.push(inc); },
      });
      const wo = store.upsertWorkOrder({ id: 'wo_orphan_ok', appId: 'demo-hub', title: 'Text edit', status: 'queued', track: 'B', threadIds: ['fb_orphan_1'] });
      const started = Date.now();
      const res = await mgr.runWorkOrder(wo, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      const elapsedMs = Date.now() - started;
      expect(res.outcome).toBe('completed');
      expect(elapsedMs).toBeLessThan(1200);
      expect(incidents).toHaveLength(0);
      expect(res.workOrder.status).toBe('ready_review');
      expect(res.workOrder.workerError).toBeNull();
      expect(res.workOrder.workerSummary).toContain('USER_SUMMARY: 新增无需参考图的文字改图能力。');

      // Mid-flight background wait (NO terminal directive) must STILL stall cleanly and emit worker_stalled
      const midSid = 'orphan-midflight-session-2';
      const midMock = createMockAcp(async ({ sessionId, emitUpdate }) => {
        const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
        const msg = '已启动后台构建任务，等待执行结束。';
        const transcript = [
          JSON.stringify({ step_index: 20, type: 'GENERIC', status: 'RUNNING', created_at: nowIso, content: `Tool is running as a background task with task id: ${sessionId}/task-20` }),
          JSON.stringify({ step_index: 21, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: msg }),
        ].join('\n') + '\n';
        writeTranscript(homeDir, sessionId, transcript, Date.now() / 1000);
        emitUpdate(sessionId, msg);
        return new Promise(() => {});
      }, midSid);
      const mgr2 = new AcpWorkerManager({
        homeDir, agyBin: '/mock/agy', spawnImpl: midMock.spawnImpl, logger: silentLogger,
        skillsCatalog: [], idleTimeoutMs: 80, orphanedTaskSettleMs: 30, killGraceMs: 10, allowAutoShip: false,
        onIncident: inc => { incidents.push(inc); },
      });
      const wo2 = store.upsertWorkOrder({ id: 'wo_orphan_mid', appId: 'demo-hub', title: 'Mid wait', status: 'queued', track: 'B', threadIds: ['fb_orphan_2'] });
      const res2 = await mgr2.runWorkOrder(wo2, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      expect(res2.outcome).toBe('failed');
      expect(res2.error).toMatch(/ACP prompt stalled/i);
      expect(incidents).toHaveLength(1);
      expect(incidents[0]).toMatchObject({ kind: 'worker_stalled', workOrderId: 'wo_orphan_mid' });

      // Guardrail prompt warns workers to clean up background run_command tasks and spawned server process groups
      const prompt = buildWorkerPrompt({ workOrder: wo, worktreePath: '/tmp/wt', skillPrompt: '', feedback: null });
      expect(prompt).toContain('manage_task(kill)');
      expect(prompt).toContain('process.exit()');
    } finally {
      store.close();
    }
  });
});

describe('ShipboxSelfHealer & daemon incident wiring', () => {
  const basePolicy = (repoRoot: string, overrides: Partial<SelfHealPolicyConfig> = {}): SelfHealPolicyConfig => ({
    ...DEFAULT_SELF_HEAL_POLICY,
    enabled: true,
    shipboxRepoPath: repoRoot,
    cooldownMs: 60_000,
    reuseWindowMs: 300_000,
    maxLaunchesPerHour: 2,
    ...overrides,
  });

  test('defaults autoAppendRex and selfHeal.enabled to false, records brief when disabled, allows manual focus trigger, and exposes live status', async () => {
    expect(DEFAULT_TRIAGE_POLICY.autoAppendRex).toBe(false);
    expect(DEFAULT_SELF_HEAL_POLICY.enabled).toBe(false);

    const homeDir = harness.makeTempDir('self-heal-defaults');
    const shipboxRepo = makeFakeShipboxRepo(path.join(homeDir, 'shipbox'));
    const store = new DaemonStore(':memory:');
    const alive = new Set<string>();
    const focused: string[] = [];
    const execCmd: ExecCmdFn = async (_cmd, args) => {
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:s1', label: 'shipbox' }] }), stderr: '' };
      if (args[0] === 'block' && args[1] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ blocks: [...alive].map(id => ({ block_id: id, window_id: 'win:1' })) }), stderr: '' };
      if (args[0] === 'block' && args[1] === 'focus') { focused.push(args[2] ?? ''); return { exitCode: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'window' && args[1] === 'new') {
        expect(args).not.toContain('--focus=false');
        alive.add('block:heal-manual');
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:s1', window_id: 'win:1', block_id: 'block:heal-manual' }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    try {
      let clock = 1_700_000_000_000;
      const healer = new ShipboxSelfHealer({
        homeDir, store, logger: silentLogger, rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label',
        execCmd, nowFn: () => { clock += 1000; return clock; },
        getPolicy: () => ({ ...DEFAULT_SELF_HEAL_POLICY, shipboxRepoPath: shipboxRepo }),
      });
      const autoRes = await healer.reportIncident({ kind: 'auto_ship_failed', appId: 'demo-hub', workOrderId: 'wo_demo', error: 'deploy exited 1' });
      expect(autoRes.outcome).toBe('skipped_disabled');
      expect(autoRes.briefPath && existsSync(autoRes.briefPath)).toBe(true);

      const manualRes = await healer.reportIncident(
        { kind: 'auto_ship_failed', appId: 'demo-hub', workOrderId: 'wo_demo', error: 'deploy exited 1' },
        { manual: true, focus: true },
      );
      expect(manualRes.outcome).toBe('spawned_new');
      expect(manualRes.blockId).toBe('block:heal-manual');

      const snap = await readSelfHealStatus({ homeDir, enabled: false, rexBin: '/mock/rex', execCmd });
      expect(snap.enabled).toBe(false);
      expect(snap.activeSession).toMatchObject({ blockId: 'block:heal-manual', alive: true, workOrderIds: ['wo_demo'] });
      expect(snap.recentIncidentCount).toBeGreaterThanOrEqual(2);
      expect(snap.recentIncidents[0]?.workOrderId).toBe('wo_demo');

      const fRes = await focusSelfHealSession({ homeDir, rexBin: '/mock/rex', execCmd });
      expect(fRes.ok).toBe(true);
      expect(focused).toEqual(['block:heal-manual']);
    } finally {
      store.close();
    }
  });

  test('spawns agent --model gemini-3.1-pro in shipbox repo, serializes concurrent bursts into reuse, respects cooldown & hourly cap', async () => {
    const homeDir = harness.makeTempDir('self-heal-home');
    const shipboxRepo = makeFakeShipboxRepo(path.join(homeDir, 'shipbox'));
    const errLogDir = path.join(homeDir, '.local', 'state', 'shipbox');
    mkdirSync(errLogDir, { recursive: true });
    writeFileSync(path.join(errLogDir, 'shipboxd.err.log'), '{"msg":"boom line 1"}\n{"msg":"boom line 2"}\n', 'utf8');

    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_1', appId: 'demo-hub', title: 'Task 1', status: 'needs_human', track: 'B', acpSessionId: 'sess-aaa-1111', workerError: 'ACP prompt stalled' });

    let nowMs = 1_700_000_000_000;
    let aliveBlocks = new Set<string>();
    let blockSeq = 0;
    const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
    const execCmd: ExecCmdFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      if (args[0] === 'ls') {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:main', label: 'demo-hub' }] }), stderr: '' };
      }
      if (args[0] === 'block' && args[1] === 'ls') {
        return { exitCode: 0, stdout: JSON.stringify({ blocks: [...aliveBlocks].map(id => ({ block_id: id, window_id: `win:${id}` })) }), stderr: '' };
      }
      if (args[0] === 'window' && args[1] === 'new') {
        await Bun.sleep(10);
        const bid = `block:heal-${++blockSeq}`;
        aliveBlocks.add(bid);
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:main', window_id: `win:${bid}`, block_id: bid }), stderr: '' };
      }
      if (args[0] === 'send' || args[0] === 'send-key') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      const healer = new ShipboxSelfHealer({
        homeDir, store, logger: silentLogger, rexBin: '/mock/rex', agentBin: '/mock/agent-slot11', rexLabelBin: '/mock/rex-label',
        execCmd, nowFn: () => nowMs, getHttpPort: () => 4195, getPolicy: () => basePolicy(shipboxRepo),
      });

      // Concurrent failures serialize: 1st spawns, 2nd appends to same live block!
      const [r1, r2] = await Promise.all([
        healer.reportIncident({
          kind: 'worker_stalled', appId: 'demo-hub', workOrderId: 'wo_1', threadId: 'fb_1',
          title: 'Task 1', acpSessionId: 'sess-aaa-1111', accountSlot: 11, workerModel: 'gemini-3.1-pro',
          worktreePath: '/tmp/wt1', targetRepoRoot: '/tmp/demo-hub', error: 'ACP prompt stalled (no activity for 600000ms)',
        }),
        healer.reportIncident({
          kind: 'worker_failed', appId: 'demo-hub', workOrderId: 'wo_2', threadId: 'fb_2',
          title: 'Task 2', error: 'ACP process exited with code 137',
        }),
      ]);
      expect(r1.outcome).toBe('spawned_new');
      expect(r1.blockId).toBe('block:heal-1');
      expect(r2.outcome).toBe('appended_existing');
      expect(r2.blockId).toBe('block:heal-1');

      const spawnCall = calls.find(c => c.cmd === '/mock/rex' && c.args[0] === 'window' && c.args[1] === 'new')!;
      expect(spawnCall.cwd).toBe(shipboxRepo);
      const ddIdx = spawnCall.args.indexOf('--');
      expect(spawnCall.args[ddIdx + 1]).toBe('/mock/agent-slot11');
      expect(spawnCall.args[ddIdx + 2]).toBe('--settings');
      expect((JSON.parse(spawnCall.args[ddIdx + 3]!) as { trustedWorkspaces: string[] }).trustedWorkspaces).toContain(path.resolve(shipboxRepo));
      expect(spawnCall.args.slice(ddIdx + 4, ddIdx + 5)).toEqual(['-i']);
      expect(existsSync(r1.briefPath!)).toBe(true);
      const brief = readFileSync(r1.briefPath!, 'utf8');
      expect(brief).toContain('.agy-11/.gemini/antigravity-cli/brain/sess-aaa-1111/.system_generated/logs/transcript.jsonl');
      expect(brief).toContain('boom line 2');
      expect(brief).toContain('wo_1');

      // Same incident with different numeric duration within cooldown -> suppressed
      const dup = await healer.reportIncident({
        kind: 'worker_stalled', appId: 'demo-hub', workOrderId: 'wo_1',
        error: 'ACP prompt stalled (no activity for 610000ms)',
      });
      expect(dup.outcome).toBe('skipped_cooldown');

      // Close prior Rex block and create a NEW healer instance (simulating daemon restart) -> spawns 2nd launch, 3rd hits hourly cap (2/h)
      aliveBlocks.clear();
      nowMs += 120_000;
      const restartedHealer = new ShipboxSelfHealer({
        homeDir, store, logger: silentLogger, rexBin: '/mock/rex', agentBin: '/mock/agent-slot11', rexLabelBin: '/mock/rex-label',
        execCmd, nowFn: () => nowMs, getHttpPort: () => 4195, getPolicy: () => basePolicy(shipboxRepo),
      });
      const r3 = await restartedHealer.reportIncident({ kind: 'worker_timeout', appId: 'demo-hub', workOrderId: 'wo_3', error: 'timed out after 3600000ms' });
      expect(r3.outcome).toBe('spawned_new');
      expect(r3.blockId).toBe('block:heal-2');

      aliveBlocks.clear();
      const r4 = await restartedHealer.reportIncident({ kind: 'worker_failed', appId: 'demo-hub', workOrderId: 'wo_4', error: 'unexpected crash' });
      expect(r4.outcome).toBe('skipped_rate_limit');
    } finally {
      store.close();
    }
  });

  test('excludes cancellations, shutdowns, quota exhaustion, and non-deploy ship guards; resolves repo and policy patches', async () => {
    expect(shouldSkipSelfHealIncident({ kind: 'worker_failed', appId: 'a', error: '已手动中止运行' })).toBeTruthy();
    expect(shouldSkipSelfHealIncident({ kind: 'worker_failed', appId: 'a', error: 'ACP client disposed' })).toBeTruthy();
    expect(shouldSkipSelfHealIncident({ kind: 'worker_failed', appId: 'a', error: 'Third-party quota reached. Please switch to Gemini models.' })).toBeTruthy();
    expect(shouldSkipSelfHealIncident({ kind: 'auto_ship_failed', appId: 'a', shipCode: 'repo_dirty', error: 'dirty' })).toBeTruthy();
    expect(shouldSkipSelfHealIncident({ kind: 'auto_ship_failed', appId: 'a', shipCode: 'deploy_failed', error: 'exit 1' })).toBeNull();
    expect(shouldSkipSelfHealIncident({ kind: 'auto_ship_failed', appId: 'a', shipCode: 'merge_conflict', error: 'conflict' })).toBeNull();
    expect(buildIncidentFingerprint({ kind: 'worker_failed', appId: 'a', workOrderId: 'wo_x', error: 'commit deadbeef failed 42' }))
      .toBe(buildIncidentFingerprint({ kind: 'worker_failed', appId: 'a', workOrderId: 'wo_x', error: 'commit 1234567 failed 99' }));

    const homeDir = harness.makeTempDir('self-heal-policy');
    const shipboxRepo = makeFakeShipboxRepo(path.join(homeDir, 'custom-shipbox'));
    expect(resolveShipboxRepoRoot({ daemonRepoPaths: { shipbox: shipboxRepo }, homeDir, defaultRepoRoot: '/nonexistent' })).toBe(shipboxRepo);

    const patch = sanitizeDaemonConfigPatch({ selfHeal: { enabled: false, model: 'gemini-3.1-pro', maxLaunchesPerHour: 99, cooldownMs: 10_000 } });
    const merged = mergeDaemonConfig({ selfHeal: { shipboxRepoPath: shipboxRepo } }, patch);
    const resolved = resolvePolicyForApp(merged);
    expect(resolved.selfHeal).toMatchObject({ enabled: false, model: 'gemini-3.1-pro', shipboxRepoPath: shipboxRepo, maxLaunchesPerHour: 20, cooldownMs: 10_000 });
    // Unrelated patch preserves selfHeal
    const preserved = mergeDaemonConfig(merged, { httpPort: 4200 });
    expect(preserved.selfHeal?.enabled).toBe(false);
    expect(preserved.selfHeal?.shipboxRepoPath).toBe(shipboxRepo);

    // Exhausted executionResolver skips spawn
    const exhaustedHealer = new ShipboxSelfHealer({
      homeDir, logger: silentLogger, rexBin: '/mock/rex',
      executionResolver: async () => ({ exhausted: true, exhaustedReason: 'quota exhausted' }),
      getPolicy: () => basePolicy(shipboxRepo),
    });
    const exRes = await exhaustedHealer.reportIncident({ kind: 'worker_failed', appId: 'demo-hub', workOrderId: 'wo_e', error: 'boom' });
    expect(exRes.outcome).toBe('skipped_quota_exhausted');
  });

  test('triage, PluginBus, and DaemonReconciler emit expected SelfHealIncidents', async () => {
    const homeDir = harness.makeTempDir('self-heal-hooks');
    const store = new DaemonStore(':memory:');
    const incidents: SelfHealIncident[] = [];
    const onIncident = (inc: SelfHealIncident) => { incidents.push(inc); };
    try {
      const ev: DaemonEvent = {
        id: 10, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_t1',
        payload: { title: 'Broken view' }, createdAt: '2026-12-07T00:00:00Z',
      };
      await runSingleFeedbackTriage({
        event: ev, store, logger: silentLogger, homeDir, onIncident,
        loadGlobalConfig: () => createDefaultGlobalConfig(),
        loadDaemonConfig: () => ({ mode: 'acp-triage', triage: { engine: 'agy-acp' } }),
        triagePool: { prompt: async () => { throw new Error('ACP triage crashed'); } } as never,
      });
      expect(incidents.at(-1)).toMatchObject({ kind: 'triage_failed', workOrderId: 'wo_fb_t1', error: 'ACP triage crashed' });

      const bus = new PluginBus({
        store, logger: silentLogger, onIncident,
        plugins: [{ name: 'bad-plugin', triage: async () => { throw new Error('kaboom'); } }],
      });
      await bus.enqueue({ ...ev, id: 11, threadId: 'fb_t2' });
      await bus.drain();
      expect(incidents.at(-1)).toMatchObject({ kind: 'plugin_hook_failed', threadId: 'fb_t2' });

      store.enqueueOutbox({
        workOrderId: 'wo_fb_t1', threadId: 'fb_t1', action: 'update_status',
        payload: { status: 'resolved' }, maxAttempts: 1, nextAttemptAt: '2020-01-01T00:00:00Z',
      });
      const rec = new DaemonReconciler({
        store, homeDir, logger: silentLogger, onIncident,
        inbox: {
          getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
          replyFeedback: async () => false, updateFeedbackStatus: async () => { throw new Error('HTTP 500'); },
        },
      });
      const flushed = await rec.flushOutboxOnce();
      expect(flushed.dead).toBe(1);
      expect(incidents.at(-1)).toMatchObject({ kind: 'outbox_dead', workOrderId: 'wo_fb_t1' });
    } finally {
      store.close();
    }
  });
});
