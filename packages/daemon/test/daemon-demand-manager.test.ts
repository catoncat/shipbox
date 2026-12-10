import { afterEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { DEFAULT_FALLBACK_MODEL, type FeedbackDetailRecord, type GlobalShipboxConfig } from '@shipbox/core';
import { DiagnosticsSection } from '../../../integrations/metrix-bar/src/views-detail-cards.ts';
import type { AcpTriageSessionPool } from '../src/acp-client.ts';
import {
  buildTriageSystemPrompt,
  buildTriageUserPrompt,
  isActionableFailedRequest,
  isPlaceholderOnlyFeedback,
  looksLikeVisibilityOrScopeBug,
  normalizeVerdictObj,
} from '../src/triage-prompt.ts';
import { DEFAULT_TRIAGE_MODEL } from '../src/policy.ts';
import { runSingleFeedbackTriage, type InboxAdminClient } from '../src/plugin-acp-triage.ts';
import { PluginBus } from '../src/plugin-bus.ts';
import { buildAppendRexPrompt, createRexAgyCodexPlugin } from '../src/plugin-rex.ts';
import { DaemonStore } from '../src/store.ts';
import type { DaemonEvent, DaemonLocalConfig, DaemonLogger } from '../src/types.ts';
import { buildWorkerPrompt, extractWorkerQuestion, finalizeWorkerRun } from '../src/worker-prompt.ts';
import { createTestHarness } from './helpers.ts';

const noopLogger: DaemonLogger = { info: () => {}, warn: () => {}, error: () => {} };

const globalCfg: GlobalShipboxConfig = {
  version: 1,
  currency: 'CNY',
  usdToCny: 7.2,
  updatedAt: '2026-12-08T00:00:00.000Z',
  rateSource: 'manual',
  models: [],
  fallbackModel: DEFAULT_FALLBACK_MODEL,
  projects: {},
};

const daemonCfg: DaemonLocalConfig = {
  triage: { autoReplyNeedsInfo: true },
};

function makePlaceholderFeedback(overrides: Partial<FeedbackDetailRecord> = {}): FeedbackDetailRecord {
  return {
    id: 'fb_mxe2inkp_7132a25d7df6',
    appId: 'demo-hub',
    status: 'open',
    title: '排档与选片 - 蓝礼文化进化台反馈',
    createdAt: '2026-12-08T02:16:23.257Z',
    updatedAt: '2026-12-08T02:16:23.257Z',
    route: '/schedule',
    pageTitle: '排档与选片 - 蓝礼文化进化台',
    messagePreview: '1. 纯文字想法 2. image.png · 72 KB',
    author: '婷婷',
    hasScreenshot: true,
    annotationKind: 'none',
    messageCount: 1,
    evidenceCount: 2,
    unreadByReporter: false,
    progressNote: null,
    primaryAssetId: 'ast_1',
    message: '1. 纯文字想法\n2. image.png · 72 KB',
    viewport: { width: 1440, height: 864, dpr: 1.5 },
    annotation: null,
    anchors: [],
    context: { user: '婷婷', role: '店长 · 网络店', shop: '网络店' },
    diagnostics: {
      consoleErrors: [],
      failedRequests: [
        { ts: '2026-12-08T02:15:15.000Z', method: 'GET', path: '/api/v2/schedule', status: 304, durationMs: 18 },
        { ts: '2026-12-08T02:15:20.000Z', method: 'POST', path: '/api/v2/save', status: 500, durationMs: 42 },
      ],
    },
    screenshotExt: 'png',
    resolutionNote: null,
    resolvedCommit: null,
    releaseNoteId: null,
    messages: [
      {
        id: 'msg_1',
        role: 'reporter',
        author: '婷婷',
        body: '1. 纯文字想法\n2. image.png · 72 KB',
        quickReplies: [],
        createdAt: '2026-12-08T02:16:23.257Z',
        evidences: [
          { id: 'ev_1', kind: 'text', route: '/schedule', pageTitle: '排档与选片 - 蓝礼文化进化台', anchorLabel: '纯文字想法', note: '', viewport: null, annotation: null, anchors: [], diagnostics: null, asset: null, createdAt: '2026-12-08T02:16:23.257Z' },
          { id: 'ev_2', kind: 'file', route: '/schedule', pageTitle: '附件', anchorLabel: 'image.png · 72 KB', note: '', viewport: null, annotation: null, anchors: [], diagnostics: null, asset: null, createdAt: '2026-12-08T02:16:23.257Z' },
        ],
      },
    ],
    ...overrides,
  };
}

describe('demand-manager triage, 304 filtering, Rex cloud sync, and worker QUESTION gate', () => {
  const harness = createTestHarness();
  afterEach(() => harness.cleanupAll());

  test('detects placeholder-only feedback and filters 304 from triage/worker prompts and bar-inbox', () => {
    expect(isActionableFailedRequest(304)).toBe(false);
    expect(isActionableFailedRequest(200)).toBe(false);
    expect(isActionableFailedRequest(0)).toBe(true);
    expect(isActionableFailedRequest(404)).toBe(true);
    expect(isActionableFailedRequest(500)).toBe(true);

    const blankFb = makePlaceholderFeedback();
    expect(isPlaceholderOnlyFeedback(blankFb)).toBe(true);

    const firstMsg = blankFb.messages![0]!;
    const realFb = makePlaceholderFeedback({
      message: '网络店拍摄排档为什么是 0',
      messages: [{
        ...firstMsg,
        body: '网络店拍摄排档为什么是 0',
        evidences: [{ ...firstMsg.evidences[1]!, note: '今天明明有 3 单' }],
      }],
    });
    expect(isPlaceholderOnlyFeedback(realFb)).toBe(false);

    const ev: DaemonEvent = {
      id: 1,
      eventType: 'feedback.created',
      appId: 'demo-hub',
      threadId: blankFb.id,
      payload: { route: '/schedule', title: blankFb.title, bodyPreview: blankFb.messagePreview, author: '婷婷' },
      createdAt: blankFb.createdAt,
    };
    const prompt = buildTriageUserPrompt({ event: ev, feedback: blankFb, openWorkOrders: [], repoRoot: '/tmp/repo' });
    expect(prompt).toContain('userTextStatus: MISSING');
    expect(prompt).not.toContain('-> 304');
    expect(prompt).toContain('POST /api/v2/save -> 500');

    const sysPrompt = buildTriageSystemPrompt();
    expect(sysPrompt).toContain('DEMAND-MANAGER MINDSET');
    expect(sysPrompt.indexOf('(2) reply_user')).toBeLessThan(sysPrompt.indexOf('(3) append_rex'));
    expect(sysPrompt.indexOf('(3) append_rex')).toBeLessThan(sysPrompt.indexOf('(5) auto_acp'));

    const workerPrompt = buildWorkerPrompt({
      workOrder: {
        id: 'wo_1', appId: 'demo-hub', title: 'Test', status: 'in_progress', track: 'A',
        worktreePath: '/tmp/wt', sessionRef: null, threadIds: ['fb_1'], primaryThreadId: 'fb_1',
        triageRoute: 'auto_acp', triageReason: '原因', triageModel: 'm', triageCostCny: 0.1,
        triageSummary: '原因\n验收：网络店页面显示今日 3 条拍摄排档',
        acpSessionId: null, accountSlot: null, workerModel: null, workerCostCny: null,
        injectedSkills: [], workerSummary: null, workerError: null,
        createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
      },
      worktreePath: '/tmp/wt',
      skillPrompt: '',
      feedback: blankFb,
    });
    expect(workerPrompt).not.toContain('-> 304');
    expect(workerPrompt).toContain('POST /api/v2/save -> 500');
    expect(workerPrompt).toContain('BUSINESS AMBIGUITY GATE');
    expect(workerPrompt).toContain('验收：网络店页面显示今日 3 条拍摄排档');

    // bar-inbox hides diagnostics section entirely when only 304 requests exist
    const only304 = DiagnosticsSection({
      id: 'fb_304',
      diagnostics: {
        consoleErrors: [],
        failedRequests: [{ method: 'GET', path: '/api/v2/schedule', status: 304 }],
      },
    });
    expect(only304).toBeNull();

    const with500 = DiagnosticsSection({
      id: 'fb_500',
      diagnostics: {
        consoleErrors: [],
        failedRequests: [
          { method: 'GET', path: '/api/v2/schedule', status: 304 },
          { method: 'POST', path: '/api/v2/save', status: 500 },
        ],
      },
    });
    expect(with500).not.toBeNull();
    expect(String((with500 as { props?: { label?: string } }).props?.label)).toContain('1 失败请求');
  });

  test('reply_user with status=resolved maps delivered thread to shipped and preserves acceptance in triageSummary', async () => {
    const dir = harness.makeTempDir('triage-resolved');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const replies: Array<{ id: string; status?: string; body: string }> = [];
    const inbox: InboxAdminClient = {
      getFeedback: async () => makePlaceholderFeedback({ message: '怎么导出排档表？', messages: [] }),
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async (id, input) => {
        replies.push({ id, status: input.status, body: input.body });
        return true;
      },
      updateFeedbackStatus: async () => true,
    };

    const parsed = normalizeVerdictObj({
      route: 'auto_acp', track: 'A', title: '修复', reason: '依据', acceptance: '页面显示今日排档',
    }, 'fallback');
    expect(parsed.acceptance).toBe('页面显示今日排档');

    const mockPool = {
      prompt: async () => ({
        text: JSON.stringify({
          route: 'reply_user',
          track: 'C',
          title: '导出排档表操作咨询',
          reason: '纯操作问题，现有右上角导出按钮即可完成',
          replyDraft: { body: '在排档页右上角点「导出」即可下载 Excel 表。', status: 'resolved' },
          confidence: 0.95,
        }),
        costCny: 0.05,
        sessionId: 's_1',
      }),
    } as unknown as AcpTriageSessionPool;

    const res = await runSingleFeedbackTriage({
      event: {
        id: 2, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_howto',
        payload: { route: '/schedule', title: '怎么导出', bodyPreview: '怎么导出排档表？' },
        createdAt: '2026-12-08T02:20:00.000Z',
      },
      store,
      logger: noopLogger,
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({
        ...daemonCfg,
        mode: 'acp-triage',
        triage: { ...daemonCfg.triage, engine: 'agy-acp', autoReplyNeedsInfo: true },
      }),
      triagePool: mockPool,
      inbox,
      homeDir: dir,
    });

    expect(res.workOrder.status).toBe('shipped');
    expect(replies).toEqual([{ id: 'fb_howto', status: 'resolved', body: '在排档页右上角点「导出」即可下载 Excel 表。' }]);
    store.close();
  });

  test('extractWorkerQuestion ignores fenced blocks/placeholders and finalizeWorkerRun pauses auto-ship on QUESTION', async () => {
    expect(extractWorkerQuestion('```\nQUESTION: inside fence\n```\nUSER_SUMMARY: done')).toBeNull();
    expect(extractWorkerQuestion('QUESTION: none\n')).toBeNull();
    expect(extractWorkerQuestion('分析完毕。\nQUESTION: 兼职员工是否也要计入门店均单值？\nQUICK_REPLIES: 计入 | 不计入 | 单独列一栏')).toEqual({
      body: '兼职员工是否也要计入门店均单值？',
      quickReplies: ['计入', '不计入', '单独列一栏'],
    });

    const dir = harness.makeTempDir('worker-question');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const wo = store.upsertWorkOrder({
      id: 'wo_q1', appId: 'demo-hub', title: '均单值口径确认', status: 'in_progress', track: 'A',
      primaryThreadId: 'fb_q1', threadIds: ['fb_q1'],
    });
    const sentReplies: Array<{ id: string; body: string; status?: string; quickReplies?: readonly string[] }> = [];
    const inbox: InboxAdminClient = {
      getFeedback: async () => null,
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async (id, input) => {
        sentReplies.push({ id, body: input.body, status: input.status, quickReplies: input.quickReplies });
        return true;
      },
      updateFeedbackStatus: async () => true,
    };
    const fakeExec = async () => ({ exitCode: 0, stdout: 'abc1234', stderr: '' });

    const res = await finalizeWorkerRun({
      wo, repoRoot: dir, homeDir: dir, worktreePath: path.join(dir, 'missing-wt'),
      branchName: 'shipbox/wo_q1', baseMainHead: '000000', acpSessionId: 'acp_1',
      activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: 'Checked calc.\nQUESTION: 兼职员工是否计入门店均单值？\nQUICK_REPLIES: 计入 | 不计入',
      costCny: 0.2, allowAutoShip: true, autoReplyNeedsInfo: true, shipCommand: null,
      canAutoShipNow: true, primaryThreadId: 'fb_q1', store, inbox, execCmd: fakeExec, logger: noopLogger,
    });

    expect(res.workOrder.status).toBe('needs_info');
    expect(res.workOrder.workerSummary).toContain('Worker 提出业务追问，已暂停发布并发送给用户');
    expect(sentReplies).toEqual([{
      id: 'fb_q1',
      body: '兼职员工是否计入门店均单值？',
      status: 'needs_info',
      quickReplies: ['计入', '不计入'],
    }]);

    // When autoReplyNeedsInfo is disabled, parks in needs_human instead of sending
    sentReplies.length = 0;
    const resManual = await finalizeWorkerRun({
      wo, repoRoot: dir, homeDir: dir, worktreePath: path.join(dir, 'missing-wt'),
      branchName: 'shipbox/wo_q1', baseMainHead: '000000', acpSessionId: 'acp_1',
      activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: 'QUESTION: 请确认是否包含退单？',
      costCny: 0.1, allowAutoShip: true, autoReplyNeedsInfo: false, shipCommand: null,
      canAutoShipNow: true, primaryThreadId: 'fb_q1', store, inbox, execCmd: fakeExec, logger: noopLogger,
    });
    expect(resManual.workOrder.status).toBe('needs_human');
    expect(sentReplies).toHaveLength(0);
    store.close();
  });

  test('append_rex syncs cloud feedback status to in_progress with progressNote', async () => {
    const dir = harness.makeTempDir('rex-sync');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    store.upsertWorkOrder({
      id: 'wo_rex1', appId: 'demo-hub', title: '排档跟进', status: 'queued', track: 'B',
      primaryThreadId: 'fb_rex1', threadIds: ['fb_rex1'],
    });
    const statusUpdates: Array<{ id: string; status?: string; progressNote?: string | null }> = [];
    const inbox: InboxAdminClient = {
      getFeedback: async () => null,
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async () => true,
      updateFeedbackStatus: async (id, input) => {
        statusUpdates.push({ id, status: input.status, progressNote: input.progressNote });
        return true;
      },
    };
    const plugin = createRexAgyCodexPlugin({
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({
        ...daemonCfg,
        mode: 'acp-triage',
        triage: { ...daemonCfg.triage, engine: 'agy-acp', autoReplyNeedsInfo: true },
      }),
      homeDir: dir,
      autoWakeRex: true,
      rexBin: '/fake/rex',
      inbox,
      execCmd: async (_bin, args) => {
        if (args[0] === 'block' && (args[1] === 'ls' || args[1] === 'list')) {
          return { exitCode: 0, stdout: JSON.stringify([{ block_id: 'block:live-1' }]), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const ev: DaemonEvent = {
      id: 10, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_rex1',
      payload: { route: '/schedule', title: '排档跟进', bodyPreview: '排档慢' },
      createdAt: '2026-12-08T02:30:00.000Z',
    };
    const out = await plugin.dispatch!(
      {
        action: 'dispatch', workOrderId: 'wo_rex1', title: '排档跟进', track: 'B', status: 'queued',
        repoRoot: dir, route: 'append_rex', targetRexBlockId: 'block:live-1', targetRexSessionId: 'session:s1',
      },
      ev,
      { store, logger: noopLogger, dryRun: false },
    );
    expect(out?.outcome).toBe('appended_rex');
    expect(statusUpdates).toEqual([{
      id: 'fb_rex1',
      status: 'in_progress',
      progressNote: '已关联进行中的开发会话跟进处理…',
    }]);
    store.close();
  });

  test('feedback.replied forwards append_rex to owning live Rex block, blocks dual-dispatch and headless ACP re-dispatch', async () => {
    const dir = harness.makeTempDir('rex-reply-forward');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const cfg: DaemonLocalConfig = { mode: 'acp-triage', repoPaths: { 'demo-hub': dir }, triage: { engine: 'agy-acp', autoAppendRex: true } };
    const mkPool = (targetBlockId: string): AcpTriageSessionPool => ({
      prompt: async () => ({
        text: JSON.stringify({
          route: 'append_rex', track: 'B', title: '上下文栏支持选门店',
          reason: '用户补充可以选择门店', targetRexBlockId: targetBlockId, targetRexSessionId: 'session:s1',
        }),
        costCny: 0.01,
      }),
    } as unknown as AcpTriageSessionPool);
    const liveTargets = [
      { sessionId: 'session:s1', sessionLabel: 'demo-hub', blockId: 'block:live-1', windowId: 'win:1', label: '排档' },
      { sessionId: 'session:s1', sessionLabel: 'demo-hub', blockId: 'block:live-2', windowId: 'win:2', label: '财务' },
    ];
    const runReply = (woId: string, threadId: string, targetBlock: string, targets = liveTargets) => runSingleFeedbackTriage({
      event: {
        id: 21, eventType: 'feedback.replied', appId: 'demo-hub', threadId,
        payload: { role: 'reporter', author: 'Alice Chen', route: '/schedule', bodyPreview: '可以选择门店' },
        createdAt: '2026-12-08T02:48:50.000Z',
      },
      store, logger: noopLogger, homeDir: dir, triagePool: mkPool(targetBlock),
      loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => cfg,
      discoverLiveTargets: async () => targets, skillsCatalog: [],
      forceWorkOrderId: woId,
    });

    store.upsertWorkOrder({ id: 'wo_rex_same', appId: 'demo-hub', title: '排档', status: 'in_progress', track: 'B', sessionRef: 'block:live-1', primaryThreadId: 'fb_same', threadIds: ['fb_same'] });
    expect((await runReply('wo_rex_same', 'fb_same', 'block:live-1')).decision.action).toBe('dispatch');
    expect((await runReply('wo_rex_same', 'fb_same', 'block:live-2')).decision.action).toBe('ignore');
    expect((await runReply('wo_rex_same', 'fb_same', 'block:live-2', [liveTargets[1]!])).decision.action).toBe('dispatch');

    store.upsertWorkOrder({ id: 'wo_acp_busy', appId: 'demo-hub', title: 'PWA', status: 'in_progress', track: 'A', sessionRef: '252c72ea-uuid', primaryThreadId: 'fb_acp', threadIds: ['fb_acp'] });
    expect((await runReply('wo_acp_busy', 'fb_acp', 'block:live-1')).decision.action).toBe('ignore');

    const prompt = buildAppendRexPrompt(
      { id: 22, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_same', payload: { role: 'reporter', author: 'Alice Chen', route: '/schedule', bodyPreview: '可以选择门店' }, createdAt: '2026-12-08T02:48:50.000Z' },
      { action: 'dispatch', workOrderId: 'wo_rex_same', title: '上下文栏支持选门店', track: 'B', status: 'in_progress', repoRoot: dir, route: 'append_rex', reason: '补充门店选择' },
    );
    expect(prompt).toContain('[Shipbox 反馈补充回复]');
    expect(prompt).toContain('author=Alice Chen');
    expect(prompt).toContain('补充内容: "可以选择门店"');
    expect(prompt).toContain('status="resolved"');
    expect(prompt).toContain('status="needs_info"');
    store.close();
  });

  test('PluginBus syncs non-reporter feedback.replied status transitions without firing triage', async () => {
    const dir = harness.makeTempDir('bus-agent-reply');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    store.upsertWorkOrder({ id: 'wo_r1', appId: 'demo-hub', title: '空截图', status: 'in_progress', track: 'B', sessionRef: 'block:live-1', primaryThreadId: 'fb_r1', threadIds: ['fb_r1'] });
    let triageCalls = 0;
    const shipped: string[] = [];
    const bus = new PluginBus({
      store, logger: noopLogger,
      plugins: [{
        name: 'probe',
        triage: async () => { triageCalls += 1; return null; },
        onShipped: async wo => { shipped.push(wo.id); },
      }],
    });
    await bus.enqueue({ id: 1, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_r1', payload: { role: 'agent', status: 'needs_info', bodyPreview: '请补充说明' }, createdAt: '2026-12-08T03:00:00Z' });
    expect(store.getWorkOrder('wo_r1')?.status).toBe('needs_info');
    await bus.enqueue({ id: 2, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_r1', payload: { role: 'agent', status: 'in_progress', bodyPreview: '备注' }, createdAt: '2026-12-08T03:01:00Z' });
    expect(store.getWorkOrder('wo_r1')?.status).toBe('needs_info');
    await bus.enqueue({ id: 3, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_r1', payload: { role: 'agent', status: 'resolved', bodyPreview: '已上线' }, createdAt: '2026-12-08T03:02:00Z' });
    expect(store.getWorkOrder('wo_r1')?.status).toBe('shipped');
    expect(shipped).toEqual(['wo_r1']);
    expect(triageCalls).toBe(0);
    store.close();
  });

  test('enforces clean neutral triage defaults, headless ACP guardrails, submitter metadata, and visibility-bug closure block', async () => {
    expect(DEFAULT_TRIAGE_MODEL).toBe('');
    expect(DEFAULT_TRIAGE_MODEL).not.toContain('hydrogen');

    const sysPrompt = buildTriageSystemPrompt();
    expect(sysPrompt).toContain('MUST NOT be closed as Track C');
    expect(sysPrompt).toContain('submitter metadata');

    const scopeFb = makePlaceholderFeedback({
      id: 'fb_scope_leak',
      title: '不该看到其他渠道的客资',
      message: '我只负责抖音渠道，只想看我负责的渠道，为什么能看到其他门店和渠道的数据？',
      context: { user: '小李', role: '渠道专员', shop: '网络店', extra: { channel: '抖音' } },
      messages: [{
        id: 'msg_s1',
        role: 'reporter',
        author: '小李',
        body: '我只负责抖音渠道，只想看我负责的渠道，为什么能看到其他门店和渠道的数据？',
        quickReplies: [],
        evidences: [],
        createdAt: '2026-12-10T01:00:00.000Z',
      }],
    });
    expect(looksLikeVisibilityOrScopeBug(scopeFb)).toBe(true);
    expect(looksLikeVisibilityOrScopeBug(makePlaceholderFeedback({ message: '怎么导出排档表？', title: '导出咨询', messages: [] }))).toBe(false);

    const triagePrompt = buildTriageUserPrompt({
      event: {
        id: 31, eventType: 'feedback.created', appId: 'demo-hub', threadId: scopeFb.id,
        payload: { route: '/crm', title: scopeFb.title, author: '小李' },
        createdAt: '2026-12-10T01:00:00.000Z',
      },
      feedback: scopeFb,
      openWorkOrders: [],
      repoRoot: '/tmp/demo-hub',
    });
    expect(triagePrompt).toContain('submitter: user=小李 | role=渠道专员 | shop=网络店 | channel=抖音');

    const workerPrompt = buildWorkerPrompt({
      workOrder: {
        id: 'wo_scope', appId: 'demo-hub', title: scopeFb.title, status: 'in_progress', track: 'A',
        worktreePath: '/tmp/wt', sessionRef: null, threadIds: [scopeFb.id], primaryThreadId: scopeFb.id,
        triageRoute: 'auto_acp', triageReason: 'scope check', triageModel: DEFAULT_TRIAGE_MODEL, triageCostCny: 0.1,
        triageSummary: null, acpSessionId: null, accountSlot: null, workerModel: null, workerCostCny: null,
        injectedSkills: [], workerSummary: null, workerError: null,
        createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T01:00:00.000Z',
      },
      worktreePath: '/tmp/wt',
      skillPrompt: '',
      feedback: scopeFb,
    });
    expect(workerPrompt).toContain('NEVER spawn async `invoke_subagent` or `swarm`');
    expect(workerPrompt).toContain('frontend/UI files');
    expect(workerPrompt).toContain('check:strict');
    expect(workerPrompt).toContain('live visual verification');
    expect(workerPrompt).toContain('submitter: user=小李 | role=渠道专员 | shop=网络店 | channel=抖音');

    const dir = harness.makeTempDir('triage-visibility-guard');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const replies: Array<{ id: string; body: string }> = [];
    const seenModels: string[] = [];
    const inbox: InboxAdminClient = {
      getFeedback: async () => scopeFb,
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => null,
      replyFeedback: async (id, input) => { replies.push({ id, body: input.body }); return true; },
      updateFeedbackStatus: async () => true,
    };
    const mockPool = {
      prompt: async (input: { model: string }) => {
        seenModels.push(input.model);
        return {
          text: JSON.stringify({
            route: 'reply_user',
            track: 'C',
            title: scopeFb.title,
            reason: '可在筛选器中切换渠道',
            replyDraft: { body: '你可以在右上角筛选器里选择抖音渠道。', status: 'resolved' },
          }),
          costCny: 0.04,
          sessionId: 's_vis',
        };
      },
    } as unknown as AcpTriageSessionPool;

    const res = await runSingleFeedbackTriage({
      event: {
        id: 32, eventType: 'feedback.created', appId: 'demo-hub', threadId: scopeFb.id,
        payload: { route: '/crm', title: scopeFb.title, author: '小李' },
        createdAt: '2026-12-10T01:00:00.000Z',
      },
      store,
      logger: noopLogger,
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({
        ...daemonCfg,
        mode: 'acp-triage',
        repoPaths: { 'demo-hub': dir },
        triage: { ...daemonCfg.triage, engine: 'agy-acp', autoRunBugfix: true },
      }),
      triagePool: mockPool,
      inbox,
      homeDir: dir,
    });

    expect(seenModels).toEqual([DEFAULT_TRIAGE_MODEL]);
    expect(replies).toHaveLength(0);
    expect(res.verdict.route).toBe('auto_acp');
    expect(res.verdict.track).toBe('A');
    expect(res.decision.action).toBe('dispatch');
    expect(res.workOrder.status).toBe('queued');
    store.close();
  });
});
