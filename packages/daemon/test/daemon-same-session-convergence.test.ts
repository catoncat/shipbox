import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AcpProcessLike, AcpSpawnFn } from '../src/acp-client';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { defaultExecCmd } from '../src/plugin-rex';
import { DaemonStore } from '../src/store';
import type { DaemonLogger } from '../src/types';
import { finalizeWorkerRun } from '../src/worker-prompt';
import { ensureWorktree, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };

function mkTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await defaultExecCmd('git', args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initRepo(dir: string, files: Record<string, string> = { 'shared.ts': 'export const v = 0;\n' }): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@shipbox.local');
  await git(dir, 'config', 'user.name', 'Shipbox Test');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'init');
}

interface FakeAcpTelemetry {
  spawnCount: number;
  newSessionCount: number;
  promptSessions: string[];
  prompts: string[];
}

function makeTrackedFakeAcpSpawn(
  onPrompt: (ctx: { readonly cwd: string; readonly sessionId: string; readonly turn: number; readonly promptText: string }) => Promise<string>,
): { readonly spawnImpl: AcpSpawnFn; readonly telemetry: FakeAcpTelemetry } {
  const telemetry: FakeAcpTelemetry = { spawnCount: 0, newSessionCount: 0, promptSessions: [], prompts: [] };
  const spawnImpl: AcpSpawnFn = (_cmd, opts): AcpProcessLike => {
    telemetry.spawnCount += 1;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const enc = new TextEncoder();
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    const send = (obj: unknown) => controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
    let buf = '';
    let localSessionId = '';
    return {
      stdin: {
        write(chunk: string | Uint8Array) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (req.method === 'initialize') {
              send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
            } else if (req.method === 'session/new') {
              telemetry.newSessionCount += 1;
              localSessionId = `sess-hot-${telemetry.newSessionCount}`;
              send({ jsonrpc: '2.0', id: req.id, result: { sessionId: localSessionId, models: { currentModelId: 'gemini-2.5-pro', availableModels: [] } } });
            } else if (req.method === 'session/set_model' || req.method === 'session/close') {
              send({ jsonrpc: '2.0', id: req.id, result: {} });
            } else if (req.method === 'session/prompt') {
              const sid = String(req.params?.sessionId ?? localSessionId);
              const blocks = (req.params?.prompt as Array<{ text?: string }>) ?? [];
              const text = blocks.map(b => b.text ?? '').join('\n');
              telemetry.promptSessions.push(sid);
              telemetry.prompts.push(text);
              const turn = telemetry.prompts.length;
              void onPrompt({ cwd: opts.cwd ?? process.cwd(), sessionId: sid, turn, promptText: text }).then(reply => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
                send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } } });
              });
            }
          }
        },
        end() { try { controller.close(); } catch {} resolveExit(0); },
      },
      stdout,
      exited,
      kill() { try { controller.close(); } catch {} resolveExit(0); },
    };
  };
  return { spawnImpl, telemetry };
}

const fakeAccountResolver = async (model: string) => ({
  slot: 1, model, bin: 'agy', launcherPath: 'agy', env: { AGY_ACCOUNT_SLOT: '1' },
  fallbackFromModel: null, source: 'hook' as const,
});

describe('Same-session delivery convergence (root-cause regressions)', () => {
  test('resolves >8 conflicting files (10-file codemod collision) in the same hot ACP session and ships', async () => {
    const root = mkTmpDir('conv-10files-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    const initialFiles: Record<string, string> = {};
    for (let i = 1; i <= 10; i += 1) initialFiles[`src/f${i}.ts`] = `export const f${i} = 'base';\n`;
    await initRepo(repoRoot, initialFiles);

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_conv_10', appId: 'demo-hub', title: '10-file codemod conflict', status: 'queued', track: 'A',
        primaryThreadId: 'fb_conv_10', threadIds: ['fb_conv_10'], triageRoute: 'auto_acp',
      });
      const { spawnImpl, telemetry } = makeTrackedFakeAcpSpawn(async ({ cwd, turn }) => {
        if (turn === 1) {
          for (let i = 1; i <= 10; i += 1) writeFileSync(path.join(cwd, `src/f${i}.ts`), `export const f${i} = 'worker-${i}';\n`, 'utf8');
          await git(cwd, 'add', '.');
          await git(cwd, 'commit', '-m', 'feat: worker edits across 10 files');
          for (let i = 1; i <= 10; i += 1) writeFileSync(path.join(repoRoot, `src/f${i}.ts`), `export const f${i} = 'codemod-${i}';\n`, 'utf8');
          await git(repoRoot, 'add', '.');
          await git(repoRoot, 'commit', '-m', 'refactor: 10-file codemod on main');
          return 'Done.\nUSER_SUMMARY: 修复 10 个页面组件问题。';
        }
        for (let i = 1; i <= 10; i += 1) {
          const raw = readFileSync(path.join(cwd, `src/f${i}.ts`), 'utf8');
          expect(raw).toContain('<<<<<<<');
          writeFileSync(path.join(cwd, `src/f${i}.ts`), `export const f${i} = 'codemod+worker-${i}';\n`, 'utf8');
        }
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '--no-edit');
        return 'Resolved all 10 files cleanly.';
      });

      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl,
        accountResolver: fakeAccountResolver, shipCommand: 'echo deployed-10', highRiskReview: false,
      });
      const res = await mgr.runWorkOrder(wo, { repoRoot, store, logger: silentLogger, allowAutoShip: true });

      expect(res.workOrder.status).toBe('shipped');
      expect(res.workOrder.workerError).toBeNull();
      expect(telemetry.spawnCount).toBe(1);
      expect(telemetry.newSessionCount).toBe(1);
      expect(telemetry.promptSessions).toEqual(['sess-hot-1', 'sess-hot-1']);
      expect(readFileSync(path.join(repoRoot, 'src/f10.ts'), 'utf8')).toContain('codemod+worker-10');
    } finally {
      store.close();
    }
  });

  test('survives concurrent main advance during conflict resolution (disjoint and second-conflict waves) in one hot session', async () => {
    const root = mkTmpDir('conv-race-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initRepo(repoRoot, { 'finance.ts': 'export const fin = 0;\n', 'other.ts': 'export const other = 0;\n' });

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_conv_race', appId: 'demo-hub', title: 'Concurrent main wave during resolve', status: 'queued', track: 'A',
        primaryThreadId: 'fb_conv_race', threadIds: ['fb_conv_race'], triageRoute: 'auto_acp',
      });
      const { spawnImpl, telemetry } = makeTrackedFakeAcpSpawn(async ({ cwd, turn }) => {
        if (turn === 1) {
          writeFileSync(path.join(cwd, 'finance.ts'), 'export const fin = 1;\n', 'utf8');
          await git(cwd, 'add', 'finance.ts');
          await git(cwd, 'commit', '-m', 'perf: finance optimization');
          writeFileSync(path.join(repoRoot, 'finance.ts'), 'export const fin = 2;\n', 'utf8');
          await git(repoRoot, 'add', 'finance.ts');
          await git(repoRoot, 'commit', '-m', 'feat: sibling M1 on main');
          return 'Done.\nUSER_SUMMARY: 优化财务页性能。';
        }
        if (turn === 2) {
          writeFileSync(path.join(cwd, 'finance.ts'), 'export const fin = 12;\n', 'utf8');
          await git(cwd, 'add', 'finance.ts');
          await git(cwd, 'commit', '--no-edit');
          writeFileSync(path.join(repoRoot, 'other.ts'), 'export const other = 99;\n', 'utf8');
          writeFileSync(path.join(repoRoot, 'finance.ts'), 'export const fin = 3;\n', 'utf8');
          await git(repoRoot, 'add', '.');
          await git(repoRoot, 'commit', '-m', 'feat: sibling M2 on main during resolve');
          return 'Resolved round 1.';
        }
        writeFileSync(path.join(cwd, 'finance.ts'), 'export const fin = 123;\n', 'utf8');
        await git(cwd, 'add', 'finance.ts');
        await git(cwd, 'commit', '--no-edit');
        return 'Resolved round 2.';
      });

      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl,
        accountResolver: fakeAccountResolver, shipCommand: 'echo deployed-race', highRiskReview: false,
      });
      const res = await mgr.runWorkOrder(wo, { repoRoot, store, logger: silentLogger, allowAutoShip: true });

      expect(res.workOrder.status).toBe('shipped');
      expect(res.workOrder.workerError).toBeNull();
      expect(telemetry.spawnCount).toBe(1);
      expect(telemetry.newSessionCount).toBe(1);
      expect(telemetry.promptSessions).toEqual(['sess-hot-1', 'sess-hot-1', 'sess-hot-1']);
      expect(readFileSync(path.join(repoRoot, 'finance.ts'), 'utf8')).toContain('fin = 123');
      expect(readFileSync(path.join(repoRoot, 'other.ts'), 'utf8')).toContain('other = 99');
    } finally {
      store.close();
    }
  });

  test('keeps the same hot ACP session alive across conflict resolution AND subsequent deploy-gate repair', async () => {
    const root = mkTmpDir('conv-conflict-then-gate-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initRepo(repoRoot, { 'app.ts': 'export const app = 0;\n' });

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_conv_gate', appId: 'demo-hub', title: 'Conflict then deploy gate', status: 'queued', track: 'A',
        primaryThreadId: 'fb_conv_gate', threadIds: ['fb_conv_gate'], triageRoute: 'auto_acp',
      });
      const { spawnImpl, telemetry } = makeTrackedFakeAcpSpawn(async ({ cwd, turn }) => {
        if (turn === 1) {
          writeFileSync(path.join(cwd, 'app.ts'), 'export const app = 10;\n', 'utf8');
          await git(cwd, 'add', 'app.ts');
          await git(cwd, 'commit', '-m', 'feat: worker change without release note');
          writeFileSync(path.join(repoRoot, 'app.ts'), 'export const app = 20;\n', 'utf8');
          await git(repoRoot, 'add', 'app.ts');
          await git(repoRoot, 'commit', '-m', 'feat: main change');
          return 'Done.\nUSER_SUMMARY: 更新应用逻辑。';
        }
        if (turn === 2) {
          writeFileSync(path.join(cwd, 'app.ts'), 'export const app = 30;\n', 'utf8');
          await git(cwd, 'add', 'app.ts');
          await git(cwd, 'commit', '--no-edit');
          return 'Resolved conflict in app.ts.';
        }
        writeFileSync(path.join(cwd, 'release-note.ok'), 'ok\n', 'utf8');
        await git(cwd, 'add', 'release-note.ok');
        await git(cwd, 'commit', '-m', 'chore(release): add release note');
        return 'Added missing release note.';
      });

      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl,
        accountResolver: fakeAccountResolver, highRiskReview: false,
        shipCommand: 'test -f release-note.ok || { echo "FAIL: without a release note"; exit 1; }',
      });
      const res = await mgr.runWorkOrder(wo, { repoRoot, store, logger: silentLogger, allowAutoShip: true });

      expect(res.workOrder.status).toBe('shipped');
      expect(res.workOrder.workerError).toBeNull();
      expect(telemetry.spawnCount).toBe(1);
      expect(telemetry.newSessionCount).toBe(1);
      expect(telemetry.promptSessions).toEqual(['sess-hot-1', 'sess-hot-1', 'sess-hot-1']);
      expect(readFileSync(path.join(repoRoot, 'app.ts'), 'utf8')).toContain('app = 30');
      expect(existsSync(path.join(repoRoot, 'release-note.ok'))).toBe(true);
    } finally {
      store.close();
    }
  });

  test('deploy-gate repair resolves a conflict encountered while syncing latest main into worktree', async () => {
    const root = mkTmpDir('conv-gate-sync-conflict-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initRepo(repoRoot, { 'a.ts': 'export const a = 0;\n' });

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_gate_conflict', appId: 'demo-hub', title: 'Gate sync conflict', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_gate_conflict', threadIds: ['fb_gate_conflict'], triageRoute: 'auto_acp',
      });
      const branch = sanitizeWorktreeBranch(wo.id);
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, branch, defaultExecCmd);
      const baseMainHead = await readGitHead(repoRoot, defaultExecCmd);

      writeFileSync(path.join(wt, 'a.ts'), 'export const a = 1;\n', 'utf8');
      await git(wt, 'add', 'a.ts');
      await git(wt, 'commit', '-m', 'feat: edit a without note');

      let shipRuns = 0;
      const execWithRace: typeof defaultExecCmd = async (cmd, args, opts) => {
        if (cmd === 'sh' && args[1]?.includes('gate-marker')) {
          shipRuns += 1;
          if (shipRuns === 1) {
            return { exitCode: 1, stdout: '', stderr: 'FAIL: without a release note' };
          }
          const ok = existsSync(path.join(opts?.cwd ?? repoRoot, 'gate-marker.txt'));
          return ok
            ? { exitCode: 0, stdout: 'deployed', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'FAIL: without a release note' };
        }
        return defaultExecCmd(cmd, args, opts);
      };

      let repairCalls = 0;
      const res = await finalizeWorkerRun({
        wo, repoRoot, homeDir, worktreePath: wt, branchName: branch, baseMainHead,
        acpSessionId: 'sess-gate-c', activeAccountSlot: 1, activeModel: 'gemini-2.5-pro',
        modelText: 'Done.\nUSER_SUMMARY: 修复模块。', costCny: 1.0,
        allowAutoShip: true, canAutoShipNow: true, shipCommand: 'check gate-marker',
        primaryThreadId: 'fb_gate_conflict', store, inbox: null,
        execCmd: async (cmd, args, opts) => {
          const out = await execWithRace(cmd, args, opts);
          if (cmd === 'git' && args[0] === 'reset' && args[1] === '--hard' && opts?.cwd === repoRoot) {
            writeFileSync(path.join(repoRoot, 'a.ts'), 'export const a = 99;\n', 'utf8');
            await git(repoRoot, 'add', 'a.ts');
            await git(repoRoot, 'commit', '-m', 'feat: concurrent main edit on a.ts');
          }
          return out;
        },
        repairDeployGate: async input => {
          repairCalls += 1;
          expect(input.promptText).toContain('a.ts');
          expect(readFileSync(path.join(wt, 'a.ts'), 'utf8')).toContain('<<<<<<<');
          writeFileSync(path.join(wt, 'a.ts'), 'export const a = 199;\n', 'utf8');
          writeFileSync(path.join(wt, 'gate-marker.txt'), 'ok\n', 'utf8');
          await git(wt, 'add', '.');
          await git(wt, 'commit', '--no-edit');
          return { text: 'Resolved sync conflict and added gate marker.', costCny: 0.3 };
        },
      });

      expect(repairCalls).toBe(1);
      expect(res.workOrder.status).toBe('shipped');
      expect(readFileSync(path.join(repoRoot, 'a.ts'), 'utf8')).toContain('a = 199');
      expect(existsSync(path.join(repoRoot, 'gate-marker.txt'))).toBe(true);
    } finally {
      store.close();
    }
  });

  test('dirty repoRoot isolated ship resolves conflict against origin/main when local main is behind', async () => {
    const root = mkTmpDir('conv-isolated-origin-');
    const homeDir = path.join(root, 'home');
    const originDir = path.join(root, 'origin.git');
    const repoRoot = path.join(root, 'repo');
    const peerDir = path.join(root, 'peer');

    await git(root, 'init', '--bare', '-b', 'main', originDir);
    await initRepo(repoRoot, { 'shared.ts': 'export const shared = 0;\n' });
    await git(repoRoot, 'remote', 'add', 'origin', originDir);
    await git(repoRoot, 'push', '-u', 'origin', 'main');

    writeFileSync(path.join(repoRoot, 'human-wip.txt'), 'do not touch\n', 'utf8');

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_iso_origin', appId: 'demo-hub', title: 'Isolated origin conflict', status: 'queued', track: 'A',
        primaryThreadId: 'fb_iso_origin', threadIds: ['fb_iso_origin'], triageRoute: 'auto_acp',
      });
      const { spawnImpl, telemetry } = makeTrackedFakeAcpSpawn(async ({ cwd, turn }) => {
        if (turn === 1) {
          writeFileSync(path.join(cwd, 'shared.ts'), 'export const shared = 1;\n', 'utf8');
          await git(cwd, 'add', 'shared.ts');
          await git(cwd, 'commit', '-m', 'feat: worker edit');
          await git(root, 'clone', originDir, peerDir);
          await git(peerDir, 'config', 'user.email', 'peer@shipbox.local');
          await git(peerDir, 'config', 'user.name', 'Peer');
          writeFileSync(path.join(peerDir, 'shared.ts'), 'export const shared = 2;\n', 'utf8');
          await git(peerDir, 'add', 'shared.ts');
          await git(peerDir, 'commit', '-m', 'feat: peer push on origin/main');
          await git(peerDir, 'push', 'origin', 'main');
          return 'Done.\nUSER_SUMMARY: 修复共享逻辑。';
        }
        expect(readFileSync(path.join(cwd, 'shared.ts'), 'utf8')).toContain('<<<<<<<');
        writeFileSync(path.join(cwd, 'shared.ts'), 'export const shared = 12;\n', 'utf8');
        await git(cwd, 'add', 'shared.ts');
        await git(cwd, 'commit', '--no-edit');
        return 'Resolved conflict with origin/main.';
      });

      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl,
        accountResolver: fakeAccountResolver, shipCommand: 'git push origin main', highRiskReview: false,
      });
      const res = await mgr.runWorkOrder(wo, { repoRoot, store, logger: silentLogger, allowAutoShip: true });

      expect(res.workOrder.status).toBe('shipped');
      expect(telemetry.spawnCount).toBe(1);
      expect(telemetry.newSessionCount).toBe(1);
      expect(readFileSync(path.join(repoRoot, 'human-wip.txt'), 'utf8')).toBe('do not touch\n');
      const originContent = await git(originDir, 'show', 'main:shared.ts');
      expect(originContent).toContain('shared = 12');
    } finally {
      store.close();
    }
  });
});
