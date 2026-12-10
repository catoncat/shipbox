import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FALLBACK_MODEL,
  type FeedbackDetailRecord,
  type GlobalShipboxConfig,
  type RequirementsDigestResponse,
} from '@shipbox/core';
import type { AcpTriageSessionPool } from '../src/acp-client';
import { createDaemonHttpApp, type CloudFeedbackSummaryLite, type DaemonHttpServerDeps } from '../src/http-api';
import {
  createAcpTriagePlugin, createInboxAdminClient, runSingleFeedbackTriage,
  type InboxAdminClient, type InboxStatusUpdateInput,
} from '../src/plugin-acp-triage';
import { PluginBus } from '../src/plugin-bus';
import { defaultExecCmd, type ExecCmdFn } from '../src/plugin-rex';
import { DaemonReconciler, normalizeCloudFeedbackSummary, toCloudFeedbackDetailLite } from '../src/reconciler';
import { openRequirementsAnalysisInRex } from '../src/rex-live';
import { analyzeRequirementsInRex, syncCloudFeedbacksToStore } from '../src/runner';
import { DaemonStore } from '../src/store';
import { buildTriageSystemPrompt } from '../src/triage-prompt';
import type { DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonPlugin, SelfHealIncident } from '../src/types';
import { buildWorkerPrompt, extractWorkerDeferToRequirement, finalizeWorkerRun } from '../src/worker-prompt';
import { ensureWorktree, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';

const tmpDirs: string[] = [];
const mkTmpDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const silentLogger: DaemonLogger = { info: () => {}, warn: () => {}, error: () => {} };

const baseGlobalConfig = (): GlobalShipboxConfig => ({
  version: 1,
  currency: 'CNY',
  usdToCny: 7.2,
  updatedAt: '2026-12-09',
  rateSource: 'test',
  models: [],
  fallbackModel: DEFAULT_FALLBACK_MODEL,
  projects: {},
});

const baseDaemonConfig: DaemonLocalConfig = {
  mode: 'acp-triage',
  autoWakeRex: false,
  triage: {
    enabled: true,
    engine: 'agy-acp',
    model: 'gemini-2.5-flash',
    includeScreenshot: true,
    autoCloseNoise: true,
    autoReplyNeedsInfo: true,
    autoRunBugfix: true,
  },
};

function makeRequirementFeedback(overrides: Partial<FeedbackDetailRecord> = {}): FeedbackDetailRecord {
  return {
    id: 'fb_req_1',
    appId: 'shop-web',
    status: 'open',
    kind: 'requirement',
    title: '排班表支持跨店借调',
    createdAt: '2026-12-09T01:00:00.000Z',
    updatedAt: '2026-12-09T02:00:00.000Z',
    route: '/schedule',
    pageTitle: '排班管理',
    messagePreview: '旺季需要从相邻门店借调摄影师',
    message: '旺季需要从相邻门店借调摄影师',
    author: '张三',
    contributors: ['张三', '李四'],
    messageCount: 2,
    evidenceCount: 2,
    hasScreenshot: false,
    annotationKind: 'none',
    primaryAssetId: null,
    viewport: { width: 1440, height: 900, dpr: 2 },
    annotation: null,
    anchors: [],
    context: null,
    diagnostics: { consoleErrors: [], failedRequests: [] },
    screenshotExt: null,
    resolutionNote: null,
    resolvedCommit: null,
    releaseNoteId: null,
    messages: [
      {
        id: 'm1',
        role: 'reporter',
        author: '张三',
        body: '旺季需要从相邻门店借调摄影师，避免重复建账号。',
        quickReplies: [],
        createdAt: '2026-12-09T01:00:00.000Z',
        evidences: [{
          id: 'ev_img',
          kind: 'file',
          route: '/schedule',
          pageTitle: '排班管理',
          anchorLabel: 'borrow-flow.png',
          note: '借调草图',
          viewport: null,
          annotation: null,
          anchors: [],
          diagnostics: null,
          createdAt: '2026-12-09T01:00:00.000Z',
          asset: {
            id: 'ast_req_img',
            kind: 'attachment',
            ext: 'png',
            mime: 'image/png',
            originalName: 'borrow-flow.png',
            sizeBytes: 128,
            createdAt: '2026-12-09T01:00:00.000Z',
          },
        }],
      },
      {
        id: 'm2',
        role: 'reporter',
        author: '李四',
        body: '绩效要算回原门店，附带财务核算模板。',
        quickReplies: [],
        createdAt: '2026-12-09T02:00:00.000Z',
        evidences: [{
          id: 'ev_doc',
          kind: 'file',
          route: '/schedule',
          pageTitle: '排班管理',
          anchorLabel: 'settlement.docx',
          note: '核算规则',
          viewport: null,
          annotation: null,
          anchors: [],
          diagnostics: null,
          createdAt: '2026-12-09T02:00:00.000Z',
          asset: {
            id: 'ast_req_doc',
            kind: 'attachment',
            ext: 'docx',
            mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            originalName: 'settlement.docx',
            sizeBytes: 4096,
            createdAt: '2026-12-09T02:00:00.000Z',
          },
        }],
      },
    ],
    ...overrides,
  };
}

function makeDigestContext(): RequirementsDigestResponse {
  return {
    appId: 'shop-web',
    generatedAt: '2026-12-09T02:05:00.000Z',
    requirements: [
      {
        id: 'fb_req_1', appId: 'shop-web', status: 'open', kind: 'requirement',
        title: '排班表支持跨店借调', createdAt: '2026-12-09T01:00:00.000Z', updatedAt: '2026-12-09T02:00:00.000Z',
        route: '/schedule', pageTitle: '排班', messagePreview: '借调', author: '张三',
        hasScreenshot: false, annotationKind: 'none',
      },
      {
        id: 'fb_req_other', appId: 'shop-web', status: 'open', kind: 'requirement',
        title: '多门店人员权限模板', topic: '权限体系', priority: 'medium',
        aiSummary: '支持按区域批量授权',
        createdAt: '2026-12-08T01:00:00.000Z', updatedAt: '2026-12-08T02:00:00.000Z',
        route: '/staff', pageTitle: '员工', messagePreview: '权限', author: '王五',
        hasScreenshot: false, annotationKind: 'none',
      },
    ],
    inFlight: [
      {
        id: 'fb_bug_1', appId: 'shop-web', status: 'in_progress', kind: 'feedback',
        title: '排班导出漏掉休假列', createdAt: '2026-12-09T00:30:00.000Z', updatedAt: '2026-12-09T01:30:00.000Z',
        route: '/schedule/export', pageTitle: '排班导出', messagePreview: '漏列', author: '赵六',
        hasScreenshot: false, annotationKind: 'none',
      },
    ],
    recentHistory: [
      {
        id: 'fb_hist_1', appId: 'shop-web', status: 'resolved', kind: 'feedback',
        title: '排班支持按周复制', resolutionNotePreview: '已上线按周复制排班按钮', resolvedCommit: 'abc1234',
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
        route: '/schedule', pageTitle: '排班', messagePreview: '复制', author: '张三',
        hasScreenshot: false, annotationKind: 'none',
      },
    ],
  };
}

async function initGitRepo(repoRoot: string): Promise<string> {
  mkdirSync(repoRoot, { recursive: true });
  await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.local'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: repoRoot });
  writeFileSync(path.join(repoRoot, 'app.ts'), 'export const v = 1;\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: repoRoot });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  return (await readGitHead(repoRoot, defaultExecCmd))!;
}

function makeFakeHttpDeps(store: DaemonStore, overrides: Partial<DaemonHttpServerDeps> = {}): DaemonHttpServerDeps {
  return {
    store,
    port: 0,
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now() - 1000, lastEventAt: null, activeWorkers: [] }),
    loadConfig: () => baseDaemonConfig,
    saveConfig: () => {},
    onTriageWorkOrder: async id => ({
      workOrder: store.getWorkOrder(id)!,
      verdict: { route: 'needs_human', track: 'B', title: id, reason: 'mock' },
      costCny: 0.01,
    }),
    onRunAcpWorker: async id => {
      const wo = store.getWorkOrder(id)!;
      const queued = store.upsertWorkOrder({ id: wo.id, appId: wo.appId, title: wo.title, status: 'queued', track: wo.track });
      return { started: true, workOrder: queued };
    },
    onAttachRex: async () => ({ outcome: 'spawned_new', rexBlockId: 'block:1', rexWindowId: 'win:1', acpSessionId: null }),
    logger: silentLogger,
    ...overrides,
  };
}

describe('requirement collection routing, read-only digest, and Tier-1 deferral', () => {
  test('triage-prompt stays free of conservative requirement-parking routes', () => {
    const sys = buildTriageSystemPrompt('', true);
    expect(sys).not.toContain('collect_requirement');
  });

  test('requirement created & replied bypass dispatch/needs_info, land in collected, run read-only digest, and validate relatedIds', async () => {
    const store = new DaemonStore(':memory:');
    const homeDir = mkTmpDir('req-triage-');
    const fb = makeRequirementFeedback();
    const patches: Array<{ id: string; input: InboxStatusUpdateInput }> = [];
    const replies: Array<{ id: string; body: string }> = [];
    const seenPrompts: Array<{ appId: string; model: string; sys: string; text: string; blockCount: number }> = [];
    const dispatched: string[] = [];

    const inbox: InboxAdminClient = {
      getFeedback: async () => fb,
      downloadAssetBytes: async assetId => assetId === 'ast_req_img'
        ? { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), mime: 'image/png' }
        : null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async (id, input) => { replies.push({ id, body: input.body }); return true; },
      updateFeedbackStatus: async (id, input) => { patches.push({ id, input }); return true; },
      getRequirementsDigest: async () => makeDigestContext(),
    };

    const fakePool = {
      prompt: async (input: { appId: string; model: string; systemPromptAppend?: string; blocks: readonly { type: string; text?: string }[] }) => {
        seenPrompts.push({
          appId: input.appId,
          model: input.model,
          sys: input.systemPromptAppend ?? '',
          text: input.blocks[0]?.text ?? '',
          blockCount: input.blocks.length,
        });
        return {
          text: JSON.stringify({
            topic: '跨店排班借调',
            priority: 'high',
            aiSummary: '张三提议旺季跨店借调免重复建号；李四补充绩效归属原门店并附核算模板。需拍板审批流与跨店权限，与 fb_req_other / fb_bug_1 相关。',
            relatedIds: ['fb_req_1', 'fb_req_other', 'fb_bug_1', 'fb_hist_1', 'fb_hallucinated_999', '../bad'],
          }),
          costCny: 0.0042,
        };
      },
    } as unknown as AcpTriageSessionPool;

    const spyDispatchPlugin: DaemonPlugin = {
      name: 'spy-worker',
      async dispatch(decision) {
        dispatched.push(decision.workOrderId);
        return { outcome: 'acp_started', workOrderId: decision.workOrderId };
      },
    };

    const bus = new PluginBus({
      store,
      logger: silentLogger,
      inbox,
      plugins: [
        createAcpTriagePlugin({
          loadGlobalConfig: () => baseGlobalConfig(),
          loadDaemonConfig: () => baseDaemonConfig,
          homeDir,
          triagePool: fakePool,
          inbox,
        }),
        spyDispatchPlugin,
      ],
    });

    const createdEv: DaemonEvent = {
      id: 1, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_req_1',
      payload: { kind: 'requirement', title: fb.title }, createdAt: '2026-12-09T01:00:00.000Z',
    };
    const replyEv: DaemonEvent = {
      id: 2, eventType: 'feedback.replied', appId: 'shop-web', threadId: 'fb_req_1',
      payload: { kind: 'requirement', role: 'reporter', author: '李四', bodyPreview: '绩效要算回原门店' },
      createdAt: '2026-12-09T02:00:00.000Z',
    };

    await bus.enqueue(createdEv);
    await bus.enqueue(replyEv);

    expect(dispatched).toEqual([]);
    expect(replies).toEqual([]);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[0]!.sys).toContain('NEVER invoke tools');
    expect(seenPrompts[0]!.model).toBe('gemini-2.5-flash');
    expect(seenPrompts[0]!.blockCount).toBe(2); // text + inline image
    expect(seenPrompts[0]!.text).toContain('张三');
    expect(seenPrompts[0]!.text).toContain('李四');
    expect(seenPrompts[0]!.text).toContain('settlement.docx');
    expect(seenPrompts[0]!.text).toContain('fb_bug_1');
    expect(seenPrompts[0]!.text).toContain('fb_hist_1');
    expect(seenPrompts[0]!.text).toContain('已上线按周复制排班按钮');
    expect(seenPrompts[0]!.text).toContain('abc1234');

    expect(patches).toHaveLength(2);
    expect(patches[0]!.id).toBe('fb_req_1');
    expect(patches[0]!.input.status).toBeUndefined();
    expect(patches[0]!.input.topic).toBe('跨店排班借调');
    expect(patches[0]!.input.priority).toBe('high');
    expect(patches[0]!.input.relatedIds).toEqual(['fb_req_other', 'fb_bug_1', 'fb_hist_1']);
    expect(typeof patches[0]!.input.digestUpdatedAt).toBe('string');

    const wo = store.getWorkOrder('wo_fb_req_1')!;
    expect(wo.kind).toBe('requirement');
    expect(wo.status).toBe('collected');
    expect(wo.track).toBe('C');
    expect(wo.triageRoute).toBeNull();
    expect(wo.triageCostCny).toBe(0.0084);
    expect(wo.triageSummary).toContain('张三提议旺季跨店借调');
    expect(Date.parse(patches[1]!.input.digestUpdatedAt!)).toBeGreaterThanOrEqual(Date.parse(wo.updatedAt));

    // When cloud flips kind back to 'feedback', cloud feedback.kind is authoritative and normal triage runs
    const convertedBack = makeRequirementFeedback({ kind: 'feedback' });
    const fbPool = {
      prompt: async () => ({
        text: JSON.stringify({ route: 'needs_human', track: 'B', title: '排班表支持跨店借调', reason: '已转普通工单' }),
        costCny: 0.01,
      }),
    } as unknown as AcpTriageSessionPool;
    const retried = await runSingleFeedbackTriage({
      event: { ...replyEv, id: 3, payload: { role: 'reporter', bodyPreview: '现在开始做吧' } },
      store,
      logger: silentLogger,
      homeDir,
      loadGlobalConfig: () => baseGlobalConfig(),
      loadDaemonConfig: () => baseDaemonConfig,
      triagePool: fbPool,
      inbox: { ...inbox, getFeedback: async () => convertedBack },
    });
    expect(retried.workOrder.kind).toBe('feedback');
    expect(retried.workOrder.status).toBe('needs_human');

    // feedback.updated flipping kind -> requirement syncs calmly to collected without worker dispatch
    await bus.enqueue({
      id: 4, eventType: 'feedback.updated', appId: 'shop-web', threadId: 'fb_req_1',
      payload: { kind: 'requirement', previousKind: 'feedback', status: 'open' },
      createdAt: '2026-12-09T03:00:00.000Z',
    });
    expect(store.getWorkOrder('wo_fb_req_1')?.kind).toBe('requirement');
    expect(store.getWorkOrder('wo_fb_req_1')?.status).toBe('collected');
    // feedback.updated with needs_info does not override collected requirement
    await bus.enqueue({
      id: 5, eventType: 'feedback.updated', appId: 'shop-web', threadId: 'fb_req_1',
      payload: { status: 'needs_info' },
      createdAt: '2026-12-09T03:05:00.000Z',
    });
    expect(store.getWorkOrder('wo_fb_req_1')?.status).toBe('collected');
    expect(dispatched).toEqual([]);
    store.close();
  });

  test('digest pool failure keeps requirement in collected with zero error escalation, and getRequirementsDigest handles 404/network failure', async () => {
    const store = new DaemonStore(':memory:');
    const homeDir = mkTmpDir('req-fail-');
    const incidents: SelfHealIncident[] = [];
    const warnings: string[] = [];
    const logger: DaemonLogger = { info: () => {}, warn: m => warnings.push(m), error: () => {} };

    const brokenPool = {
      prompt: async () => { throw new Error('provider quota exhausted'); },
    } as unknown as AcpTriageSessionPool;

    const res = await runSingleFeedbackTriage({
      event: {
        id: 10, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_req_calm',
        payload: { kind: 'requirement', title: '语音录入备注想法' }, createdAt: '2026-12-09T01:00:00.000Z',
      },
      store,
      logger,
      homeDir,
      loadGlobalConfig: () => baseGlobalConfig(),
      loadDaemonConfig: () => baseDaemonConfig,
      triagePool: brokenPool,
      inbox: null,
      onIncident: inc => { incidents.push(inc); },
    });

    expect(res.decision.action).toBe('ignore');
    expect(res.workOrder.kind).toBe('requirement');
    expect(res.workOrder.status).toBe('collected');
    expect(res.workOrder.workerError).toBeNull();
    expect(incidents).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);

    const client404 = createInboxAdminClient('http://cloud.test', 'tok', (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch);
    expect(await client404.getRequirementsDigest!({ appId: 'shop-web' })).toBeNull();

    const clientNetErr = createInboxAdminClient('http://cloud.test', 'tok', (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch);
    expect(await clientNetErr.getRequirementsDigest!({ appId: 'shop-web' })).toBeNull();
    store.close();
  });

  test('extractWorkerDeferToRequirement & finalizeWorkerRun convert on 0 commits, support outbox fallback, and ignore deferral when commits exist', async () => {
    // Parser edge cases
    expect(extractWorkerDeferToRequirement([
      '```',
      'DEFER_TO_REQUIREMENT: true',
      'REQUIREMENT_BRIEF: inside code fence must be ignored',
      'USER_SUMMARY: inside code fence must be ignored',
      '```',
    ].join('\n'))).toBeNull();

    expect(extractWorkerDeferToRequirement([
      'DEFER_TO_REQUIREMENT: false',
      'REQUIREMENT_BRIEF: not deferred',
      'USER_SUMMARY: not deferred summary',
    ].join('\n'))).toBeNull();

    expect(extractWorkerDeferToRequirement([
      'DEFER_TO_REQUIREMENT: true',
      'REQUIREMENT_BRIEF: <placeholder>',
      'USER_SUMMARY: 已为您收录到需求池。',
    ].join('\n'))).toBeNull();

    const parsed = extractWorkerDeferToRequirement([
      '调查完成。',
      'DEFER_TO_REQUIREMENT: true',
      'TOPIC: 第三方ERP对接',
      'REQUIREMENT_BRIEF: 已检查 packages/server/src/sync.ts，仓库尚无外部 ERP SDK 与凭证配置。',
      '建议先明确鉴权方式与同步方向后再立项。',
      'USER_SUMMARY: 该需求涉及外部系统对接，已先为您收录至需求池，您可随时继续补充接口文档或样例。',
    ].join('\n'));
    expect(parsed).toEqual({
      topic: '第三方ERP对接',
      brief: '已检查 packages/server/src/sync.ts，仓库尚无外部 ERP SDK 与凭证配置。\n建议先明确鉴权方式与同步方向后再立项。',
      userSummary: '该需求涉及外部系统对接，已先为您收录至需求池，您可随时继续补充接口文档或样例。',
    });

    const root = mkTmpDir('req-defer-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    const baseHead = await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');

    // Case 1: 0 commits -> convert to requirement, clean empty worktree, reply with status 'open'
    const wo1 = store.upsertWorkOrder({
      id: 'wo_defer_0', appId: 'shop-web', title: '对接金蝶 ERP', status: 'in_progress', track: 'B',
      primaryThreadId: 'fb_d0', threadIds: ['fb_d0', 'fb_d0_dup'],
    });
    expect(buildWorkerPrompt({ workOrder: wo1, worktreePath: '/tmp/wt', skillPrompt: '', feedback: null })).toContain('REQUIREMENT DEFERRAL GATE');

    const wt1 = resolveWorktreePath(homeDir, 'shop-web', wo1.id);
    const br1 = sanitizeWorktreeBranch(wo1.id);
    await ensureWorktree(repoRoot, wt1, br1, defaultExecCmd);

    const patches: Array<{ id: string; input: InboxStatusUpdateInput }> = [];
    const replies: Array<{ id: string; body: string; status?: string }> = [];
    const inboxOk: InboxAdminClient = {
      getFeedback: async () => null,
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      updateFeedbackStatus: async (id, input) => { patches.push({ id, input }); return true; },
      replyFeedback: async (id, input) => { replies.push({ id, body: input.body, status: input.status }); return true; },
    };

    const deferText = [
      'DEFER_TO_REQUIREMENT: true',
      'TOPIC: 外部ERP集成',
      'REQUIREMENT_BRIEF: 检查 app.ts 后确认缺少金蝶 OAuth 凭证与回调服务，属于全新外部集成。',
      'USER_SUMMARY: 该需求涉及外部 ERP 系统对接，已收录至需求池，欢迎继续补充接口说明。',
    ].join('\n');

    const r1 = await finalizeWorkerRun({
      wo: wo1, repoRoot, homeDir, worktreePath: wt1, branchName: br1, baseMainHead: baseHead,
      acpSessionId: 'acp-1', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: deferText, costCny: 0.12, allowAutoShip: true, shipCommand: null,
      canAutoShipNow: true, primaryThreadId: 'fb_d0', store, inbox: inboxOk, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(r1.outcome).toBe('completed');
    expect(r1.workOrder.kind).toBe('requirement');
    expect(r1.workOrder.status).toBe('collected');
    expect(r1.workOrder.worktreePath).toBeNull();
    expect(r1.workOrder.workerError).toBeNull();
    expect(r1.workOrder.triageSummary).toContain('金蝶 OAuth');
    expect(existsSync(wt1)).toBe(false);
    expect(patches.map(p => p.id).sort()).toEqual(['fb_d0', 'fb_d0_dup']);
    expect(patches[0]!.input).toMatchObject({
      kind: 'requirement',
      status: 'open',
      topic: '外部ERP集成',
      progressNote: '已收录至需求池，可随时继续补充资料',
    });
    expect(replies).toEqual([{
      id: 'fb_d0',
      body: '该需求涉及外部 ERP 系统对接，已收录至需求池，欢迎继续补充接口说明。',
      status: 'open',
    }]);

    // Case 2: 0 commits when inbox fails -> outbox retains both patch and reply for retry
    const woFail = store.upsertWorkOrder({
      id: 'wo_defer_offline', appId: 'shop-web', title: '离线转需求', status: 'in_progress', track: 'B',
      primaryThreadId: 'fb_doff', threadIds: ['fb_doff'],
    });
    const wtFail = resolveWorktreePath(homeDir, 'shop-web', woFail.id);
    const brFail = sanitizeWorktreeBranch(woFail.id);
    await ensureWorktree(repoRoot, wtFail, brFail, defaultExecCmd);
    const inboxFail: InboxAdminClient = {
      getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
      updateFeedbackStatus: async () => { throw new Error('offline'); },
      replyFeedback: async () => false,
    };
    const rFail = await finalizeWorkerRun({
      wo: woFail, repoRoot, homeDir, worktreePath: wtFail, branchName: brFail, baseMainHead: baseHead,
      acpSessionId: 'acp-off', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: deferText, costCny: 0.05, allowAutoShip: false, shipCommand: null,
      canAutoShipNow: false, primaryThreadId: 'fb_doff', store, inbox: inboxFail, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(rFail.workOrder.status).toBe('collected');
    const pendingOutbox = store.listOutbox({ status: 'pending', workOrderId: 'wo_defer_offline' });
    expect(pendingOutbox.map(o => o.action).sort()).toEqual(['reply', 'update_status']);
    expect(pendingOutbox.find(o => o.action === 'update_status')?.payload.kind).toBe('requirement');

    // Case 3: WITH worker commit -> ignore deferral completely and ship normally
    const wo2 = store.upsertWorkOrder({
      id: 'wo_defer_committed', appId: 'shop-web', title: '实际已修复提交', status: 'in_progress', track: 'A',
      primaryThreadId: 'fb_dc', threadIds: ['fb_dc'],
    });
    const wt2 = resolveWorktreePath(homeDir, 'shop-web', wo2.id);
    const br2 = sanitizeWorktreeBranch(wo2.id);
    await ensureWorktree(repoRoot, wt2, br2, defaultExecCmd);
    writeFileSync(path.join(wt2, 'app.ts'), 'export const v = 2;\n', 'utf8');
    await defaultExecCmd('git', ['add', 'app.ts'], { cwd: wt2 });
    await defaultExecCmd('git', ['commit', '-m', 'fix: implement increment'], { cwd: wt2 });

    const r2 = await finalizeWorkerRun({
      wo: wo2, repoRoot, homeDir, worktreePath: wt2, branchName: br2, baseMainHead: baseHead,
      acpSessionId: 'acp-2', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: deferText, costCny: 0.2, allowAutoShip: true, shipCommand: null,
      canAutoShipNow: true, primaryThreadId: 'fb_dc', store, inbox: inboxOk, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(r2.outcome).toBe('completed');
    expect(r2.workOrder.status).toBe('shipped');
    expect(r2.workOrder.kind).toBe('feedback');
    expect(readFileSync(path.join(repoRoot, 'app.ts'), 'utf8')).toContain('v = 2');
    store.close();
  });

  test('counts, overview, buckets, priority sort, needsDigest, listOpenWorkOrders, reconciler, and syncCloudFeedbacksToStore', async () => {
    const store = new DaemonStore(':memory:');
    const homeDir = mkTmpDir('req-buckets-');
    store.upsertWorkOrder({
      id: 'wo_bug', appId: 'shop-web', title: '按钮点击无效', status: 'needs_human', track: 'A',
      primaryThreadId: 'fb_bug', threadIds: ['fb_bug'], updatedAt: '2026-12-09T05:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_low', appId: 'shop-web', title: '低优想法', kind: 'requirement', status: 'collected', track: 'C',
      primaryThreadId: 'fb_rl', threadIds: ['fb_rl'], updatedAt: '2026-12-09T06:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_high_old', appId: 'shop-web', title: '高优旧需求', kind: 'requirement', status: 'collected', track: 'C',
      primaryThreadId: 'fb_rho', threadIds: ['fb_rho'], updatedAt: '2026-12-09T01:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_high_new', appId: 'shop-web', title: '高优新需求', kind: 'requirement', status: 'collected', track: 'C',
      primaryThreadId: 'fb_rhn', threadIds: ['fb_rhn'], updatedAt: '2026-12-09T04:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_none', appId: 'shop-web', title: '未定优先级需求', kind: 'requirement', status: 'collected', track: 'C',
      primaryThreadId: 'fb_rn', threadIds: ['fb_rn'], updatedAt: '2026-12-09T07:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_med', appId: 'shop-web', title: '中优需求', kind: 'requirement', status: 'collected', track: 'C',
      primaryThreadId: 'fb_rm', threadIds: ['fb_rm'], updatedAt: '2026-12-09T03:00:00.000Z',
    });
    store.upsertWorkOrder({
      id: 'wo_req_done', appId: 'shop-web', title: '已落地需求', kind: 'requirement', status: 'shipped', track: 'C',
      primaryThreadId: 'fb_rd', threadIds: ['fb_rd'], updatedAt: '2026-12-09T08:00:00.000Z',
    });

    // listOpenWorkOrders excludes collected, while findOpenWorkOrderForThread still finds collected
    expect(store.listOpenWorkOrders('shop-web').map(w => w.id)).toEqual(['wo_bug']);
    expect(store.findOpenWorkOrderForThread('shop-web', 'fb_rl')?.id).toBe('wo_req_low');

    const cloudRows: CloudFeedbackSummaryLite[] = [
      // Legacy pre-deploy row omitting kind -> degrades to feedback
      {
        id: 'fb_bug', appId: 'shop-web', status: 'open', title: '按钮点击无效',
        route: '/cart', author: 'alice', messagePreview: 'err', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T05:00:00.000Z', updatedAt: '2026-12-09T05:00:00.000Z',
      },
      {
        id: 'fb_rl', appId: 'shop-web', status: 'open', kind: 'requirement', priority: 'low', topic: '暗色主题',
        aiSummary: '支持夜间模式', relatedIds: ['fb_rm'], digestUpdatedAt: '2026-12-09T06:00:00.000Z',
        contributors: ['王五'], messageCount: 1, evidenceCount: 0,
        title: '低优想法', route: '/settings', author: '王五', messagePreview: 'dark', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T06:00:00.000Z', updatedAt: '2026-12-09T06:00:00.000Z',
      },
      {
        id: 'fb_rho', appId: 'shop-web', status: 'open', kind: 'requirement', priority: 'high', topic: '排班规则',
        aiSummary: '跨店借调', relatedIds: ['fb_bug'], digestUpdatedAt: '2026-12-09T00:30:00.000Z', // stale!
        contributors: ['张三', '李四'], messageCount: 4, evidenceCount: 2,
        title: '高优旧需求', route: '/schedule', author: '张三', messagePreview: 'old', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T01:00:00.000Z', updatedAt: '2026-12-09T01:00:00.000Z',
      },
      {
        id: 'fb_rhn', appId: 'shop-web', status: 'open', kind: 'requirement', priority: 'high', topic: '财务对账',
        aiSummary: '自动核销流水', relatedIds: [], digestUpdatedAt: '2026-12-09T05:00:00.000Z',
        contributors: ['赵六'], messageCount: 2, evidenceCount: 1,
        title: '高优新需求', route: '/finance', author: '赵六', messagePreview: 'new', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T04:00:00.000Z', updatedAt: '2026-12-09T04:00:00.000Z',
      },
      {
        id: 'fb_rm', appId: 'shop-web', status: 'open', kind: 'requirement', priority: 'medium', topic: '报表导出',
        title: '中优需求', route: '/reports', author: '周七', messagePreview: 'med', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T03:00:00.000Z', updatedAt: '2026-12-09T03:00:00.000Z',
      },
      {
        id: 'fb_rn', appId: 'shop-web', status: 'open', kind: 'requirement',
        title: '未定优先级需求', route: '/', author: '陈八', messagePreview: 'none', hasScreenshot: false, primaryAssetId: null,
        createdAt: '2026-12-09T07:00:00.000Z', updatedAt: '2026-12-09T07:00:00.000Z',
      },
    ];

    const app = createDaemonHttpApp(makeFakeHttpDeps(store, {
      listCloudFeedback: async () => cloudRows,
    }));

    const health = await (await app.request('http://127.0.0.1:4195/api/health')).json() as {
      counts: { collected: number; totalOpen: number; needsHuman: number; shipped: number };
    };
    expect(health.counts.collected).toBe(5);
    expect(health.counts.totalOpen).toBe(1);
    expect(health.counts.needsHuman).toBe(1);
    expect(health.counts.shipped).toBe(1);

    const woReqs = await (await app.request('http://127.0.0.1:4195/api/work-orders?bucket=requirements')).json() as {
      items: Array<{ id: string; kind: string; priority: string | null; needsDigest: boolean; contributors: string[]; messageCount?: number; evidenceCount?: number }>;
    };
    expect(woReqs.items.map(i => i.id)).toEqual(['wo_req_high_new', 'wo_req_high_old', 'wo_req_med', 'wo_req_low', 'wo_req_none']);
    expect(woReqs.items[0]).toMatchObject({ kind: 'requirement', priority: 'high', needsDigest: false, contributors: ['赵六'], messageCount: 2, evidenceCount: 1 });
    expect(woReqs.items[1]).toMatchObject({ id: 'wo_req_high_old', needsDigest: true, contributors: ['张三', '李四'], messageCount: 4, evidenceCount: 2 });
    expect(woReqs.items[4]).toMatchObject({ id: 'wo_req_none', needsDigest: true });

    const woAct = await (await app.request('http://127.0.0.1:4195/api/work-orders?bucket=actionable')).json() as {
      items: Array<{ id: string; kind: string; needsDigest: boolean }>;
    };
    expect(woAct.items.map(i => i.id)).toEqual(['wo_bug']);
    expect(woAct.items[0]).toMatchObject({ kind: 'feedback', needsDigest: false });

    const inboxReqs = await (await app.request('http://127.0.0.1:4195/api/inbox?bucket=requirements')).json() as {
      items: Array<{ workOrderId: string; topic: string | null }>;
      overview: { totalCount: number; openCount: number; shippedCount: number };
      counts: { collected: number; totalOpen: number };
    };
    expect(inboxReqs.items.map(i => i.workOrderId)).toEqual(['wo_req_high_new', 'wo_req_high_old', 'wo_req_med', 'wo_req_low', 'wo_req_none']);
    expect(inboxReqs.counts.collected).toBe(5);
    expect(inboxReqs.counts.totalOpen).toBe(1);
    expect(inboxReqs.overview.openCount).toBe(1);
    expect(inboxReqs.overview.shippedCount).toBe(1);
    expect(inboxReqs.overview.totalCount).toBe(2);

    // Search q matches topic, aiSummary, and contributors
    const byTopic = await (await app.request('http://127.0.0.1:4195/api/inbox?bucket=requirements&q=%E6%9A%97%E8%89%B2')).json() as { items: Array<{ workOrderId: string }> };
    expect(byTopic.items.map(i => i.workOrderId)).toEqual(['wo_req_low']);
    const byContributor = await (await app.request('http://127.0.0.1:4195/api/inbox?bucket=requirements&q=%E6%9D%8E%E5%9B%9B')).json() as { items: Array<{ workOrderId: string }> };
    expect(byContributor.items.map(i => i.workOrderId)).toEqual(['wo_req_high_old']);

    // normalizeCloudFeedbackSummary & toCloudFeedbackDetailLite preserve new fields
    const norm = normalizeCloudFeedbackSummary({
      id: 'fb_x', appId: 'shop-web', status: 'resolved', kind: 'requirement',
      topic: 'T1', priority: 'medium', aiSummary: 'S1', relatedIds: ['fb_y'],
      digestUpdatedAt: '2026-12-09T00:00:00.000Z', contributors: ['A', 'B'],
      messageCount: 3, evidenceCount: 2, resolutionNotePreview: '已上线', resolvedCommit: 'deadbeef',
    });
    expect(norm).toMatchObject({
      kind: 'requirement', topic: 'T1', priority: 'medium', aiSummary: 'S1',
      relatedIds: ['fb_y'], contributors: ['A', 'B'], messageCount: 3, evidenceCount: 2,
      resolutionNotePreview: '已上线', resolvedCommit: 'deadbeef',
    });
    const liteDetail = toCloudFeedbackDetailLite(makeRequirementFeedback({
      topic: '排班', priority: 'high', aiSummary: '摘要', relatedIds: ['fb_req_other'],
      digestUpdatedAt: '2026-12-09T02:00:00.000Z', resolutionNotePreview: '说明', resolvedCommit: '1234567',
    }));
    expect(liteDetail).toMatchObject({
      kind: 'requirement', topic: '排班', priority: 'high', aiSummary: '摘要',
      relatedIds: ['fb_req_other'], contributors: ['张三', '李四'], messageCount: 2, evidenceCount: 2,
      resolutionNotePreview: '说明', resolvedCommit: '1234567',
    });

    // Reconciler: active worker skipped, idle feedback flipped to collected, collected stays collected on open/needs_info, closes on resolved/wontfix
    store.upsertWorkOrder({
      id: 'wo_running', appId: 'shop-web', title: '执行中工单', status: 'in_progress', track: 'A',
      primaryThreadId: 'fb_run', threadIds: ['fb_run'],
    });
    const reconciler = new DaemonReconciler({
      store, inbox: null, homeDir, logger: silentLogger, enableCostSync: false,
      isWorkerActive: id => id === 'wo_running',
      listCloudFeedback: async filter => {
        if (filter?.status === 'resolved') return [{ id: 'fb_rl', appId: 'shop-web', status: 'resolved', kind: 'requirement' }];
        if (filter?.status === 'wontfix') return [{ id: 'fb_rn', appId: 'shop-web', status: 'wontfix', kind: 'requirement' }];
        if (filter?.status === 'needs_info') return [{ id: 'fb_rm', appId: 'shop-web', status: 'needs_info', kind: 'requirement' }];
        if (filter?.kind === 'requirement') return [
          { id: 'fb_bug', appId: 'shop-web', status: 'open', kind: 'requirement' },
          { id: 'fb_run', appId: 'shop-web', status: 'open', kind: 'requirement' },
          { id: 'fb_rm', appId: 'shop-web', status: 'open', kind: 'requirement' },
        ];
        return [];
      },
    });
    const cycle = await reconciler.reconcileOnce();
    expect(cycle.cloudConverged).toBe(3); // fb_rl -> shipped, fb_rn -> dropped, fb_bug -> collected
    expect(store.getWorkOrder('wo_req_low')?.status).toBe('shipped');
    expect(store.getWorkOrder('wo_req_none')?.status).toBe('dropped');
    expect(store.getWorkOrder('wo_bug')).toMatchObject({ kind: 'requirement', status: 'collected' });
    expect(store.getWorkOrder('wo_running')).toMatchObject({ kind: 'feedback', status: 'in_progress' });
    expect(store.getWorkOrder('wo_req_med')?.status).toBe('collected');

    // syncCloudFeedbacksToStore imports requirement directly as collected
    const fakeFetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes('status=open')) {
        return Response.json({
          ok: true,
          items: [{
            id: 'fb_sync_req', appId: 'shop-web', status: 'open', kind: 'requirement',
            title: '同步进来的需求', route: '/sync', author: '张三', messagePreview: 'preview',
            hasScreenshot: false, primaryAssetId: null,
            createdAt: '2026-12-09T09:00:00.000Z', updatedAt: '2026-12-09T09:00:00.000Z',
          }],
        });
      }
      return Response.json({ ok: true, items: [] });
    }) as unknown as typeof fetch;
    const synced = await syncCloudFeedbacksToStore({
      baseUrl: 'http://cloud.test', adminToken: 'tok', store, homeDir, logger: silentLogger,
      autoTriage: false, fetchImpl: fakeFetch,
    });
    expect(synced.imported).toBe(1);
    expect(store.getWorkOrder('wo_fb_sync_req')).toMatchObject({ kind: 'requirement', status: 'collected', track: 'C' });
    store.close();
  });

  test('HTTP API /kind (convert, 409 active, dispatch), /digest, and /api/requirements/analyze-rex (pool + focused)', async () => {
    const store = new DaemonStore(':memory:');
    const homeDir = mkTmpDir('req-http-');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    store.upsertWorkOrder({
      id: 'wo_1', appId: 'shop-web', title: '自定义打印模板', status: 'needs_human', track: 'B',
      primaryThreadId: 'fb_1', threadIds: ['fb_1'],
    });
    store.upsertWorkOrder({
      id: 'wo_busy', appId: 'shop-web', title: '正在修复的 Bug', status: 'in_progress', track: 'A',
      primaryThreadId: 'fb_busy', threadIds: ['fb_busy'],
    });

    const cloudPatches: Array<{ tid: string; input: Record<string, unknown> }> = [];
    const workerRuns: string[] = [];
    const digestCalls: string[] = [];
    const rexCmds: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeExec: ExecCmdFn = async (cmd, args) => {
      rexCmds.push({ cmd, args });
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'sess_1', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'window') return { exitCode: 0, stdout: JSON.stringify({ session_id: 'sess_1', window_id: 'win_9', block_id: 'block:99' }), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const fbDetail = makeRequirementFeedback({ id: 'fb_1', title: '自定义打印模板', topic: '打印模板', priority: 'high', aiSummary: '支持拖拽排版' });
    const fakeInbox: InboxAdminClient = {
      getFeedback: async () => fbDetail,
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async () => true,
      updateFeedbackStatus: async () => true,
      getRequirementsDigest: async () => makeDigestContext(),
    };

    const app = createDaemonHttpApp(makeFakeHttpDeps(store, {
      isWorkerActive: id => id === 'wo_busy',
      updateCloudFeedbackStatus: async (tid, input) => { cloudPatches.push({ tid, input }); return true; },
      onRunAcpWorker: async id => {
        workerRuns.push(id);
        const wo = store.getWorkOrder(id)!;
        const queued = store.upsertWorkOrder({ id: wo.id, appId: wo.appId, title: wo.title, status: 'queued', track: wo.track });
        return { started: true, workOrder: queued };
      },
      onDigestWorkOrder: async id => {
        digestCalls.push(id);
        const wo = store.getWorkOrder(id)!;
        const digest = {
          topic: '打印模板',
          priority: 'high' as const,
          aiSummary: '支持自定义纸张与字段排版',
          relatedIds: ['fb_req_other'],
          digestUpdatedAt: '2026-12-09T10:00:00.000Z',
        };
        const updated = store.upsertWorkOrder({
          id: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track,
          triageSummary: digest.aiSummary, updatedAt: wo.updatedAt,
        });
        return { workOrder: updated, digest, costCny: 0.0031 };
      },
      onAnalyzeRequirementsRex: async opts => analyzeRequirementsInRex({
        store,
        inbox: fakeInbox,
        appId: opts?.appId,
        workOrderId: opts?.workOrderId,
        homeDir,
        rexBin: '/mock/rex',
        agentBin: '/mock/agent',
        rexLabelBin: '/mock/rex-label',
        execCmd: fakeExec,
      }),
    }));

    const post = (p: string, body: unknown) => app.request(`http://127.0.0.1:4195${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    // 400 on invalid kind, 404 on missing WO
    expect((await post('/api/work-orders/wo_1/kind', { kind: 'other' })).status).toBe(400);
    expect((await post('/api/work-orders/wo_missing/kind', { kind: 'requirement' })).status).toBe(404);

    // 409 when worker is actively running
    const conflict = await post('/api/work-orders/wo_busy/kind', { kind: 'requirement' });
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json() as { ok: boolean; error: string };
    expect(conflictBody).toMatchObject({ ok: false, error: '该工单正在后台执行，请先中止运行后再转入需求池' });

    // feedback -> requirement
    const toReqRes = await post('/api/work-orders/wo_1/kind', { kind: 'requirement' });
    expect(toReqRes.status).toBe(200);
    const toReq = await toReqRes.json() as { ok: boolean; workOrder: { kind: string; status: string }; dispatched?: boolean };
    expect(toReq.ok).toBe(true);
    expect(toReq.workOrder).toMatchObject({ kind: 'requirement', status: 'collected' });
    expect(toReq.dispatched).toBeUndefined();
    expect(cloudPatches.at(-1)).toEqual({ tid: 'fb_1', input: { kind: 'requirement', status: 'open' } });
    await Promise.resolve();
    expect(digestCalls).toEqual(['wo_1']);

    // POST /api/work-orders/:id/digest
    const digRes = await (await post('/api/work-orders/wo_1/digest', {})).json() as {
      ok: boolean; digest: { topic: string; priority: string; relatedIds: string[] }; costCny: number;
    };
    expect(digRes.ok).toBe(true);
    expect(digRes.digest).toMatchObject({ topic: '打印模板', priority: 'high', relatedIds: ['fb_req_other'] });
    expect(digRes.costCny).toBe(0.0031);

    // POST /api/requirements/analyze-rex (pool mode)
    const poolRex = await (await post('/api/requirements/analyze-rex', { appId: 'shop-web' })).json() as {
      ok: boolean; count: number; briefPath: string; sessionId: string; windowId: string; blockId: string;
    };
    expect(poolRex).toMatchObject({ ok: true, count: 3, sessionId: 'sess_1', windowId: 'win_9', blockId: 'block:99' });
    expect(poolRex.briefPath).toContain('requirements-brief-');
    const poolMd = readFileSync(poolRex.briefPath, 'utf8');
    expect(poolMd).toContain('# Shipbox Requirements Pool Briefing');
    expect(poolMd).toContain('fb_bug_1');
    expect(poolMd).toContain('fb_hist_1');
    const poolLabelCall = rexCmds.find(c => c.cmd === '/mock/rex-label');
    expect(poolLabelCall?.args[0]).toBe('需求梳理 · shop-web');

    // POST /api/requirements/analyze-rex (focused single requirement mode)
    rexCmds.length = 0;
    const focusRex = await (await post('/api/requirements/analyze-rex', { workOrderId: 'wo_1' })).json() as {
      ok: boolean; count: number; briefPath: string; blockId: string;
    };
    expect(focusRex).toMatchObject({ ok: true, count: 1, blockId: 'block:99' });
    const focusMd = readFileSync(focusRex.briefPath, 'utf8');
    expect(focusMd).toContain('# Shipbox Requirement Focus Brief');
    expect(focusMd).toContain('张三');
    expect(focusMd).toContain('李四');
    expect(focusMd).toContain('settlement.docx');
    expect(focusMd).toContain('fb_hist_1');
    const spawnCall = rexCmds.find(c => c.cmd === '/mock/rex' && c.args[0] === 'window');
    expect(spawnCall?.args.at(-1)).toContain('不要在未与我确认方案前擅自改代码');
    expect(spawnCall?.args.at(-1)).toContain('feedback_update');
    expect(spawnCall?.args.at(-1)).toContain('feedback_reply');
    expect(spawnCall?.args.at(-1)).toContain('status="resolved"');
    expect(rexCmds.find(c => c.cmd === '/mock/rex-label')?.args[0]).toBe('需求跟进 · 自定义打印模板');

    // Direct openRequirementsAnalysisInRex check when rex missing
    await expect(openRequirementsAnalysisInRex({
      localRequirements: [], digest: null, repoRoot, homeDir, rexBin: null,
    })).rejects.toThrow(/rex binary not found/);

    // requirement -> feedback (dispatch: false)
    const toFbNoDispatch = await (await post('/api/work-orders/wo_1/kind', { kind: 'feedback', dispatch: false })).json() as {
      ok: boolean; workOrder: { kind: string; status: string }; dispatched: boolean;
    };
    expect(toFbNoDispatch).toMatchObject({ ok: true, dispatched: false, workOrder: { kind: 'feedback', status: 'needs_human' } });
    expect(workerRuns).toEqual([]);

    // requirement -> feedback (dispatch: true)
    await post('/api/work-orders/wo_1/kind', { kind: 'requirement' });
    const toFbDispatch = await (await post('/api/work-orders/wo_1/kind', { kind: 'feedback', dispatch: true })).json() as {
      ok: boolean; workOrder: { kind: string; status: string }; dispatched: boolean;
    };
    expect(toFbDispatch).toMatchObject({ ok: true, dispatched: true, workOrder: { kind: 'feedback', status: 'queued' } });
    expect(workerRuns).toEqual(['wo_1']);
    store.close();
  });
});
