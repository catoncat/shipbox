import { expect, test } from 'bun:test';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { adminToken, appId, openInbox, origin } from '../../server/test/helpers';
import { flushCloudOutbox } from '../src/cloud-outbox';
import { QuotaExhaustedError } from '../src/execution';
import { createInboxAdminClient } from '../src/inbox-client';
import { followIntake, type CheckResult } from '../src/intake-followup';
import { runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { PluginBus } from '../src/plugin-bus';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import type { DaemonEvent, DaemonLocalConfig } from '../src/types';
import { attachment, inbox, makeEvent, makeFeedback, report, silentLogger, TestStore, triagePool } from './worker-fixture';

const verify = { route:'needs_human',track:'B',title:'核对报表',reason:'内部数据，未核实',
  nextStep:{kind:'verify',issue:'两项金额是否来自相同时间段',query:{name:'compare',args:{}}},
  replyDraft:{body:'两处金额需要核对统计期间。'} };
const ask = {route:'reply_user',track:'C',reason:'需补充',replyDraft:{body:'你填的是哪项数量？',quickReplies:['当天','累计']}};
const missing: CheckResult = {kind:'question', evidence:'缺日期',body:'你核对的是哪段时间？',quickReplies:['本月','上月']};

async function fixture(collected=false) {
  const store = new TestStore();
  const cloud = openInbox();
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const reporter = cloud.reporter('staff');
  const {id} = await cloud.create('两项实收对不上',{},reporter);
  const woId = 'wo_' + id;
  const client = createInboxAdminClient(origin,adminToken,((url:string, init:RequestInit) =>
    cloud.app.request(url,init)) as typeof fetch);
  if (collected) {
    await cloud.patch(id,{kind:'requirement'});
    store.seed(woId,'collected',{appId,kind:'requirement',track:'C',primaryThreadId:id,threadIds:[id]});
  }
  const options = {model:'A', mode:'live' as 'legacy' | 'live', response:verify as unknown, timeout:'', dispatches:0, failures:0, calls:0, checks:0, offline:false};
  const check = {run: async (): Promise<CheckResult> => missing};
  const config = (): DaemonLocalConfig => ({mode:'acp-triage',repoPaths:{[appId]:process.cwd()},triage:{enabled:true,engine:'agy-acp',autoRunBugfix:true,
    autoReplyNeedsInfo:true,intakeMode:options.mode,maxAttempts:1,model:options.model}});
  const shared = {
    store,logger:silentLogger,loadGlobalConfig:createDefaultGlobalConfig,loadDaemonConfig:config,
    inbox:{...client,replyFeedback:async(...params:Parameters<typeof client.replyFeedback>) =>
      !options.offline && client.replyFeedback(...params)},
    hooksLoader:async()=>({verifyFeedback:async (input:{subject:string})=>{
      expect(input.subject).toBe('staff');
      options.checks++;
      return check.run();
    }}),
    triagePool:triagePool(()=>{
      options.calls++;
      if (options.timeout) throw Error(options.timeout);
      if (options.failures-- > 0) throw new QuotaExhaustedError('A',null);
      return {text:JSON.stringify(options.response),costCny:0.1};
    }),
  };
  return {
    store, cloud, id, woId, client, options, check, events,
    wo:()=>store.getWorkOrder(woId)!,
    messages:()=>cloud.store.getFeedback(id)!.messages!.filter(m=>m.role==='agent'),
    run:(event=events[0]!)=>runSingleFeedbackTriage({...shared,event,...(collected && store.getWorkOrder(woId)?.status==='collected' && {continuation:'check' as const})}),
    follow:(allowDispatch=false)=>followIntake({...shared,resumeQueuedWorkOrder:async()=>{
      options.dispatches++;
      if (!allowDispatch) throw Error('unexpected dispatch');
      return true;
    }}),
    reply:async(body:string)=>{
      const res=await cloud.request('POST','me/feedback/'+id+'/messages',{appId,body},reporter);
      expect(res.status).toBe(201);
      return events.at(-1)!;
    },
    flush:()=>flushCloudOutbox(store.listOutbox({status:'pending'}),{...shared,nowFn:()=>Date.now()+120_000,allowIntake:()=>options.mode==='live'}),
    [Symbol.dispose]() {store.close();cloud[Symbol.dispose]();},
  };
}

test('one signed, bounded check delivers a question after the receipt, never repeats it or discloses evidence',async()=>{
  using f=await fixture();
  await f.run();
  expect(f.wo().nextStep?.receipt).toBe(f.messages()[0]!.id);
  await Promise.all([f.follow(),f.follow()]);
  expect(f.options.checks).toBe(1);
  expect(f.wo().status).toBe('needs_info');
  expect(f.messages().map(m=>m.body)).toEqual([verify.replyDraft.body,missing.body!]);
  expect(f.store.lastThreadMessageId(f.woId,f.id)).toBe(f.messages().at(-1)!.id);
  const ev=await f.reply('上月');
  f.options.response={...ask,replyDraft:{body:missing.body,quickReplies:missing.quickReplies}};
  await f.run(ev);
  expect(f.wo().nextStep?.kind).toBe('review');
  expect(f.messages()).toHaveLength(2);
  expect(f.wo().triageCostCny).toBe(0.2);
});

test('a collected requirement can be checked and continued without promotion, even if a model proposes code',async()=>{
  using f=await fixture(true);
  await f.run();
  await f.follow();
  expect(f.wo()).toMatchObject({kind:'requirement',status:'collected',nextStep:{kind:'question'}});
  expect(f.messages()).toHaveLength(2);
  const ev=await f.reply('上个月');
  f.options.response={route:'auto_acp',track:'B',acceptance:'check totals'};
  const result=await f.run(ev);
  expect(result.workOrder).toMatchObject({kind:'requirement',status:'collected',activeRunId:null});
  expect(result.decision.action).toBe('ignore');
  expect(f.messages()).toHaveLength(2);
});

test('a newer reporter message fences the answer even when the check already started',async()=>{
  using f=await fixture();
  await f.run();
  f.check.run=async()=>{await f.reply('改为本周');return missing;};
  await f.follow();
  expect(f.options.checks).toBe(1);
  expect(f.messages()).toHaveLength(1);
  expect(f.wo().nextStep?.kind).toBe('review');
});

test('takeover or rollback invalidates pending automatic messages',async()=>{
  for (const manual of [false,true]) {
    using f=await fixture();
    f.options.offline=true;
    f.options.response=ask;
    await f.run();
    expect(f.wo().status).toBe('needs_human');
    if (manual) transitionWorkOrder(f.store,{id:f.woId,appId,status:'needs_human',track:'C',title:'接管',manualControl:true});
    else f.options.mode='legacy';
    f.options.offline=false;
    await f.flush();
    expect(f.messages()).toHaveLength(0);
    expect(f.store.listOutbox({status:'superseded'})).toHaveLength(1);
  }
});

test('a timeout retries once in the background even without changing model, then requests review', async()=>{
  for (const mode of ['legacy','live'] as const) {
    using f=await fixture();
    f.options.mode=mode;
    f.options.timeout=mode==='legacy'?'Runner timed out after 120000ms':"ACP request 'session/prompt' timed out after 240000ms: provider warning";
    await f.run();
    expect(f.options.calls).toBe(1);
    await Promise.all([f.follow(),f.follow()]);
    await f.follow();
    expect(f.options.calls).toBe(2);
    expect(f.wo()).toMatchObject({status:'needs_human',nextStep:{kind:'review',attempt:1}});
    expect(f.messages()).toHaveLength(0);
  }
});

test('only a still-current reporter message can start its first worker after timeout',async()=>{
  for (const stale of [true,false]) {
    using f=await fixture();
    f.options.timeout='ACP prompt stalled (no activity for 90000ms)';
    await f.run();
    f.options.timeout='';
    f.options.response={route:'auto_acp',track:'A',reason:'可复现',title:'修复报表',acceptance:'报表正常'};
    if (stale) await f.reply('先不要改');
    await Promise.all([f.follow(true), f.follow(true)]);
    expect(f.options.dispatches).toBe(stale?0:1);
    expect(f.wo().status).toBe(stale?'needs_human':'queued');
    if (!stale) expect(f.wo().workerTier).toBe('standard');
  }
});

test('timeout during clarification never dispatches, drops or replaces prior work',async()=>{
  using f=await fixture();
  f.store.seed(f.woId,'needs_human',{appId,primaryThreadId:f.id,threadIds:[f.id],acceptance:'原验收'});
  const owner=claimWorkOrderExecution(f.store,f.woId,{ownerKind:'sidecar',trigger:'initial',expectedEpoch:0});
  transitionWorkOrder(f.store,{id:f.woId,appId,status:'needs_info',track:'A',title:'原任务',worktreePath:'/work'},
    {expectedEpoch:owner.executionEpoch});
  f.options.timeout='Runner idle timed out after 90000ms';
  await f.run(await f.reply('取消按门店分行，原来的保留'));
  f.options.timeout='';
  f.options.response={route:'ignore',track:'C',reason:'已取消'};
  await f.follow();
  expect(f.options.calls).toBe(2);
  expect(f.wo()).toMatchObject({status:'needs_human',activeRunId:null,worktreePath:'/work',acceptance:'原验收',
    nextStep:{kind:'review'}});
  expect(f.store.runs.list(f.woId)).toHaveLength(1);
  expect(f.options.dispatches).toBe(0);
});

test('model change resumes only a failed classification once, with no event cursor change',async()=>{
  using f=await fixture();
  f.options.failures=2;
  await f.run();
  expect(f.wo().nextStep?.kind).toBe('retry');
  await f.follow();
  expect(f.options.calls).toBe(1);
  f.options.model='B';
  await Promise.all([f.follow(),f.follow()]);
  expect(f.wo().nextStep?.attempt).toBe(1);
  f.options.model='C';
  await f.follow();
  expect(f.options.calls).toBe(2);
  expect(f.messages()).toHaveLength(0);
});

test('a late echo of a run that already stopped does not replace the question for the owner', async () => {
  using store = new TestStore();
  const nextStep = { kind: 'owner', issue: '店员能看成本价吗？', since: '2026-12-06T12:00:00Z', messageId: 'm' } as const;
  store.seed('asked', 'needs_human', { threadIds: ['fb_1'], primaryThreadId: 'fb_1', nextStep });
  const bus = new PluginBus({ store, logger: silentLogger, inbox: inbox(), plugins: [] });
  await bus.enqueue(makeEvent(1, { eventType: 'feedback.updated', payload: { status: 'in_progress', kind: 'feedback' } }));
  expect(store.getWorkOrder('asked')).toMatchObject({ status: 'needs_human', nextStep });
});

test('asking for triage again runs it again, and clear work then starts', async () => {
  using store = new TestStore();
  const nextStep = { kind: 'review', issue: '没说是哪个数', since: '2026-12-06T12:00:00Z', messageId: 'm1' } as const;
  store.seed('wo_fb_1', 'needs_human', { threadIds: ['fb_1'], primaryThreadId: 'fb_1', nextStep });
  const { decision, workOrder } = await runSingleFeedbackTriage({
    store, logger: silentLogger, homeDir: process.cwd(), forceWorkOrderId: 'wo_fb_1', allowAutoDispatch: true,
    event: makeEvent(0, { threadId: 'fb_1' }), loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'shop-web': process.cwd() }, triage: { enabled: true, engine: 'agy-acp', autoRunBugfix: true, autoReplyNeedsInfo: true, intakeMode: 'live' } }),
    inbox: inbox({ getFeedback: async id => makeFeedback(id, { source: 'user', messages: [report('m1', '那个数不对')] }) }),
    triagePool: triagePool(() => ({ text: JSON.stringify({ route: 'auto_acp', track: 'A', title: '实收对不上', reason: '首页实收', acceptance: '两处一致' }) })),
  });
  expect(decision).toMatchObject({ route: 'auto_acp', action: 'dispatch' });
  expect(workOrder).toMatchObject({ status: 'queued', nextStep: null });
});

test('asking for triage again sends its question to the reporter once, and keeps waiting for the answer', async () => {
  using f = await fixture();
  await f.run();
  expect(f.wo()).toMatchObject({ status: 'needs_human', nextStep: { kind: 'verify' } });
  f.options.response = ask;
  const again = () => f.run({ ...f.events[0]!, id: 0 });
  await again();
  await f.flush();
  expect(f.wo().status).toBe('needs_info');
  const asked = f.messages().filter(m => m.body === ask.replyDraft.body);
  expect(asked).toHaveLength(1);
  await again();
  await f.flush();
  expect(f.wo().status).toBe('needs_info');
  expect(f.messages().filter(m => m.body === ask.replyDraft.body)).toHaveLength(1);
});

test('a merged order auto-follows its primary conversation and never lets a linked reporter pause it', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'needs_human', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'reply_user', triageReason: '需补充',
  });
  f.options.response = ask;
  const asked = await f.run(await f.reply('在审单与核账中'));
  expect(asked.workOrder).toMatchObject({ status: 'needs_info', nextStep: { kind: 'question' } });
  expect(f.wo()).toMatchObject({ status: 'needs_info', nextStep: { kind: 'question' } });
  expect(f.messages().map(m => m.body)).toEqual([ask.replyDraft.body]);

  const other = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '我这边也补充一下' }, f.cloud.reporter('other'));
  expect(other.status).toBe(201);
  const dupEvent = f.events.at(-1)!;
  expect(dupEvent.threadId).toBe(dup.id);
  f.options.response = { ...ask, replyDraft: { body: '另一条追问？', quickReplies: ['甲', '乙'] } };
  const second = await f.run(dupEvent);
  expect(second.decision.action).toBe('ignore');
  expect(f.wo()).toMatchObject({ status: 'needs_info', nextStep: { kind: 'question', issue: ask.replyDraft.body } });
  expect(f.messages().map(m => m.body)).toEqual([ask.replyDraft.body]);
  expect(f.wo().triageSummary).toContain('[关联反馈 ' + dup.id + ']');

  f.options.response = { route: 'auto_acp', track: 'A', title: '满赠审单', reason: '已说明标准', acceptance: '满 3000 赠电子相册豁免' };
  const started = await f.run(await f.reply('只算本次选片纯二销实收'));
  expect(started.decision).toMatchObject({ route: 'auto_acp', action: 'dispatch' });
  expect(f.wo().status).toBe('queued');
});

test('a linked duplicate reply never closes, pauses, renames or starts its merged order', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'needs_human', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A', title: '原工单',
    acceptance: '原验收', triageSummary: '原摘要', triageReason: '原原因',
  });
  const replyOnDup = async () => {
    const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '补充' }, f.cloud.reporter('other'));
    expect(res.status).toBe(201);
    return f.events.at(-1)!;
  };
  for (const response of [
    { route: 'ignore', track: 'C', reason: '谢谢' },
    { route: 'needs_human', track: 'B', reason: '需要看', title: '改名' },
    { route: 'auto_acp', track: 'A', reason: '要开发', title: '改名', acceptance: '新验收' },
  ]) {
    f.options.response = response;
    await f.run(await replyOnDup());
    expect(f.wo()).toMatchObject({
      status: 'needs_human', track: 'A', title: '原工单', acceptance: '原验收', triageReason: '原原因',
      activeRunId: null, nextStep: null,
    });
    expect(f.wo().triageSummary).toContain('[关联反馈 ' + dup.id + '] ' + response.reason);
  }
  expect(f.messages()).toHaveLength(0);
});

test('a merge summary note does not block the primary reply from asking its question', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'needs_human', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'reply_user', triageReason: '需补充',
  });
  f.store.operatorNotes.add(f.woId, '已合并以下工单到本工单统一处理：', undefined, undefined, [], 'merge');
  f.options.response = ask;
  await f.run(await f.reply('在审单与核账中'));
  await f.flush();
  expect(f.wo()).toMatchObject({ status: 'needs_info', nextStep: { kind: 'question' } });
  expect(f.messages().map(m => m.body)).toEqual([ask.replyDraft.body]);

  f.store.operatorNotes.add(f.woId, '先别问，改成只看 3000 档');
  await f.run(await f.reply('只算本次选片纯二销实收'));
  await f.flush();
  expect(f.messages()).toHaveLength(1);
});

test('a linked duplicate reply on shipped work brings it back for a person, never straight into a worker', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'shipped', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A',
    title: '原工单', acceptance: '原验收', resolutionKind: 'deployed',
  });
  const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '我这边还是不行' }, f.cloud.reporter('other'));
  expect(res.status).toBe(201);
  const dupEvent = f.events.at(-1)!;
  f.options.response = { route: 'auto_acp', track: 'A', title: '改名', acceptance: '新验收', reason: '仍要处理' };
  const out = await f.run(dupEvent);
  expect(out.workOrder).toMatchObject({
    status: 'needs_human', triageRoute: 'needs_human', title: '原工单', acceptance: '原验收', activeRunId: null, nextStep: null,
  });
  expect(out.decision.action).toBe('ignore');
  expect(f.wo().triageSummary).toContain('[关联反馈 ' + dup.id + ']');
  expect(f.store.operatorNotes.pending(f.woId).some(note => note.sourceThreadId === dup.id && note.body.includes('我这边还是不行'))).toBe(true);
  expect(f.store.lastThreadMessageId(f.woId, dup.id)).toBe(f.cloud.store.getFeedback(dup.id)!.messages!.at(-1)!.id);
  expect(f.store.operatorNotes.pendingInstructions(f.woId)).toHaveLength(0);
});

test('a reply while a manual publish runs is kept as context without releasing the run', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'ready_review', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A',
    title: '原工单', acceptance: '原验收',
  });
  const running = claimWorkOrderExecution(f.store, f.woId, {
    ownerKind: 'manual', trigger: 'manual', expectedEpoch: f.store.getWorkOrder(f.woId)!.executionEpoch, status: 'ready_review',
  });
  const before = f.store.lastThreadMessageId(f.woId, f.id);
  const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '等一下，还有一个问题' }, f.cloud.reporter('other'));
  expect(res.status).toBe(201);
  const dupEvent = f.events.at(-1)!;
  f.options.response = { route: 'auto_acp', track: 'A', title: '改名', acceptance: '新验收', reason: '要开发' };
  const out = await f.run(dupEvent);
  expect(out.decision.action).toBe('ignore');
  expect(f.wo()).toMatchObject({
    status: 'ready_review', title: '原工单', acceptance: '原验收', activeRunId: running.activeRunId,
    executionEpoch: running.executionEpoch,
  });
  expect(f.store.lastThreadMessageId(f.woId, dup.id)).toBe(f.cloud.store.getFeedback(dup.id)!.messages!.at(-1)!.id);
  expect(f.store.lastThreadMessageId(f.woId, f.id)).toBe(before);
  expect(f.store.operatorNotes.pending(f.woId).some(note => note.sourceThreadId === dup.id && note.body.includes('等一下'))).toBe(true);
});

test('a linked duplicate reply prefers the open merged order over a dropped merge source with the same timestamp', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  const at = '2026-12-30T02:50:55.000Z';
  f.store.seed(f.woId, 'needs_human', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'reply_user', triageReason: '需补充', updatedAt: at,
  });
  f.store.seed('wo_zz_dropped_source', 'dropped', {
    appId, primaryThreadId: dup.id, threadIds: [dup.id], workerSummary: `已合并至工单 ${f.woId}「主工单」`, updatedAt: at,
  });
  expect(f.store.findWorkOrderForThread(appId, dup.id)?.id).toBe(f.woId);
});

test('a question after closing reopens a requirement, and the answer starts work instead of returning it to the pool', async () => {
  using f = await fixture(true);
  await f.cloud.patch(f.id, { status: 'resolved' });
  transitionWorkOrder(f.store, { id: f.woId, appId, title: 't', track: 'C', status: 'shipped', resolutionKind: 'manual_closed' });
  await f.client.replyFeedback(f.id, { author: '研发助手', body: '每单最多送几张？', status: 'needs_info', reopen: true });
  const bus = new PluginBus({ store: f.store, logger: silentLogger, inbox: f.client, plugins: [] });
  await bus.enqueue(f.events.findLast(e => e.eventType === 'feedback.replied')!);
  expect(f.wo()).toMatchObject({ status: 'needs_info', kind: 'feedback', pendingQuestion: { body: '每单最多送几张？' } });
  expect(f.cloud.store.getFeedback(f.id)).toMatchObject({ status: 'needs_info', kind: 'feedback' });

  f.options.response = { route: 'auto_acp', track: 'A', title: '赠送上限', reason: '已说明标准', acceptance: '五张以内免审' };
  const { decision } = await f.run(await f.reply('最多五张'));
  expect(decision).toMatchObject({ route: 'auto_acp', action: 'dispatch' });
  expect(f.wo().status).toBe('queued');
});

test('a linked duplicate reply returning reply_user never sends public replies or sets needs_info in legacy mode', async () => {
  using f = await fixture();
  f.options.mode = 'legacy';
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'needs_human', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A',
    title: '原工单', acceptance: '原验收', triageReason: '原原因',
  });
  const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '我这边补充说明' }, f.cloud.reporter('other'));
  expect(res.status).toBe(201);
  const dupEvent = f.events.at(-1)!;
  f.options.response = ask;
  const out = await f.run(dupEvent);
  expect(out.decision.action).toBe('ignore');
  expect(f.cloud.store.getFeedback(dup.id)!.messages!.filter(m => m.role === 'agent')).toHaveLength(0);
  expect(f.cloud.store.getFeedback(dup.id)!.status).toBe('open');
  expect(f.messages()).toHaveLength(0);
  expect(f.wo()).toMatchObject({
    status: 'needs_human', track: 'A', title: '原工单', acceptance: '原验收', triageReason: '原原因', nextStep: null,
  });
  expect(f.store.operatorNotes.pending(f.woId).some(note => note.sourceThreadId === dup.id && note.body.includes('我这边补充说明'))).toBe(true);
  expect(f.store.lastThreadMessageId(f.woId, dup.id)).toBe(f.cloud.store.getFeedback(dup.id)!.messages!.at(-1)!.id);
});

test('a linked duplicate reply returning reply_user on shipped work in live mode reopens without public reply or raw thread id', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  await f.cloud.patch(f.id, { status: 'resolved' });
  await f.cloud.patch(dup.id, { status: 'resolved' });
  f.store.seed(f.woId, 'shipped', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A',
    title: '原工单', acceptance: '原验收', resolutionKind: 'deployed',
  });
  const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '我这边还是不行' }, f.cloud.reporter('other'));
  expect(res.status).toBe(201);
  const dupEvent = f.events.at(-1)!;
  f.options.response = ask;
  const out = await f.run(dupEvent);
  expect(out.decision.action).toBe('ignore');
  expect(f.cloud.store.getFeedback(dup.id)!.messages!.filter(m => m.role === 'agent')).toHaveLength(0);
  expect(f.cloud.store.getFeedback(dup.id)!.status).toBe('open');
  expect(f.cloud.store.getFeedback(f.id)!.status).toBe('open');
  expect(f.messages()).toHaveLength(0);
  expect(f.wo()).toMatchObject({
    status: 'needs_human', triageRoute: 'needs_human', triageReason: '[关联反馈] 需补充', workerError: null,
    title: '原工单', acceptance: '原验收', activeRunId: null, nextStep: null,
  });
  expect(f.wo().triageReason).not.toContain('fb_');
  expect(f.store.operatorNotes.pending(f.woId).some(note => note.sourceThreadId === dup.id && note.body.includes('我这边还是不行'))).toBe(true);
});

test('a linked duplicate reply on ready_review clears stale workerError, and a manual publish finishing during getFeedback does not strand replies', async () => {
  using f = await fixture();
  const dup = await f.cloud.create('重复反馈', {}, f.cloud.reporter('other'));
  f.store.seed(f.woId, 'ready_review', {
    appId, primaryThreadId: f.id, threadIds: [f.id, dup.id], triageRoute: 'auto_acp', track: 'A',
    title: '原工单', acceptance: '原验收', workerError: '上次部署暂停',
  });
  const res = await f.cloud.request('POST', 'me/feedback/' + dup.id + '/messages', { appId, body: '还有个边界' }, f.cloud.reporter('other'));
  expect(res.status).toBe(201);
  f.options.response = { route: 'needs_human', track: 'A', title: '改名', reason: '需要确认' };
  await f.run(f.events.at(-1)!);
  expect(f.wo()).toMatchObject({ status: 'needs_human', triageReason: '[关联反馈] 需要确认', workerError: null });

  using store = new TestStore();
  store.seed('wo_race', 'ready_review', { primaryThreadId: 'fb_1', threadIds: ['fb_1'], title: '竞态工单' });
  const running = claimWorkOrderExecution(store, 'wo_race', {
    ownerKind: 'manual', trigger: 'manual', expectedEpoch: store.getWorkOrder('wo_race')!.executionEpoch, status: 'ready_review',
  });
  const out = await runSingleFeedbackTriage({
    store, logger: silentLogger, homeDir: process.cwd(), forceWorkOrderId: 'wo_race',
    event: makeEvent(3, { eventType: 'feedback.replied', threadId: 'fb_1', payload: { messageId: 'm2', role: 'reporter', bodyPreview: '刚上线还有问题' } }),
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'shop-web': process.cwd() }, triage: { enabled: true, engine: 'agy-acp' } }),
    inbox: inbox({
      getFeedback: async id => {
        transitionWorkOrder(store, {
          id: 'wo_race', appId: 'shop-web', title: '竞态工单', track: 'A', status: 'shipped', resolutionKind: 'deployed',
        }, { expectedEpoch: running.executionEpoch });
        return makeFeedback(id, { messages: [report('m1', '原反馈'), report('m2', '刚上线还有问题')] });
      },
    }),
    triagePool: triagePool(() => ({ text: JSON.stringify({ route: 'needs_human', track: 'A', title: '竞态工单', reason: '上线后反馈新问题' }), costCny: 0.1 })),
  });
  expect(out.workOrder.status).toBe('needs_human');
  expect(store.getWorkOrder('wo_race')!.status).toBe('needs_human');
});

test('manual publish guard preserves attachment-only replies once and ignores non-reply events', async () => {
  using store = new TestStore();
  store.seed('wo_manual', 'ready_review', { primaryThreadId: 'fb_1', threadIds: ['fb_1'], title: '原工单' });
  const running = claimWorkOrderExecution(store, 'wo_manual', {
    ownerKind: 'manual', trigger: 'manual', expectedEpoch: store.getWorkOrder('wo_manual')!.executionEpoch, status: 'ready_review',
  });
  const runTriage = (event: DaemonEvent, messages: ReturnType<typeof report>[]) => runSingleFeedbackTriage({
    store, logger: silentLogger, homeDir: process.cwd(), forceWorkOrderId: 'wo_manual', event,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'shop-web': process.cwd() }, triage: { enabled: true, engine: 'agy-acp' } }),
    inbox: inbox({ getFeedback: async id => makeFeedback(id, { messages }) }),
    triagePool: triagePool(() => { throw new Error('unexpected triage call during manual publish'); }),
  });

  const created = await runTriage(
    makeEvent(0, { eventType: 'feedback.created', threadId: 'fb_1', payload: { bodyPreview: '首次反馈' } }),
    [report('m1', '首次反馈')],
  );
  expect(created.decision.action).toBe('ignore');
  expect(store.operatorNotes.pending('wo_manual')).toHaveLength(0);
  expect(store.lastThreadMessageId('wo_manual', 'fb_1')).toBeUndefined();

  const attachmentMsgs = [
    report('m1', '首次反馈'),
    report('m2', '', { evidences: [attachment('shot1', 'png', { originalName: 'bug.png' })] }),
  ];
  const replyEvent = makeEvent(2, {
    eventType: 'feedback.replied', threadId: 'fb_1', payload: { messageId: 'm2', role: 'reporter', bodyPreview: '' },
  });
  const first = await runTriage(replyEvent, attachmentMsgs);
  expect(first.decision.action).toBe('ignore');
  expect(store.getWorkOrder('wo_manual')).toMatchObject({ status: 'ready_review', activeRunId: running.activeRunId });
  expect(store.lastThreadMessageId('wo_manual', 'fb_1')).toBe('m2');
  const pending = store.operatorNotes.pending('wo_manual');
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ sourceThreadId: 'fb_1', origin: 'reporter' });
  expect(pending[0]!.body).toContain('messageId=m2');
  expect(pending[0]!.body).toContain('bug.png');

  await runTriage(replyEvent, attachmentMsgs);
  expect(store.operatorNotes.pending('wo_manual')).toHaveLength(1);

  // A stale event must never borrow a later screenshot, even when the filenames match.
  const later = report('m4', 'different reply', { evidences: [attachment('shot2', 'png', { originalName: 'bug.png' })] });
  await runTriage({ ...replyEvent, payload: { role: 'reporter', messageId: 'm3', bodyPreview: 'original preview' } },
    [...attachmentMsgs, later]);
  const preview = store.operatorNotes.pending('wo_manual').at(-1)!;
  expect(preview.body).toBe('original preview');
  expect(preview.origin).toBeUndefined();
  expect(store.lastThreadMessageId('wo_manual', 'fb_1')).not.toBe('m4');
});
