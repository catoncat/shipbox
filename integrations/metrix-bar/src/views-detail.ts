import { openOverviewView } from './actions';
import { fetchDetail, selectBucket } from './api';
import {
  compactOrderRef,
  describeState,
  formatClosures,
  formatCloudStatusNote,
  formatSlotHash,
  formatTimeRange,
  isRequirementOrder,
  parseWorkerSummary,
  resolveDetailWorkOrder,
  shortId,
  shortModelName,
} from './formatters';
import { Card, Hairline, NoticeBar, SectionTitle, StateView, h, icon, statusDot, toolbarBtn, tx } from './primitives';
import { bucketCount, copyText, findSummaryById, setSelectedWorkOrderId, store, ui } from './state';
import type { CloudThread, ScreenshotItem, VNode, WorkOrderFields, WorkOrderRound } from './types';
import { DetailHeaderActions } from './views-detail-actions';
import { ReplyComposer } from './views-conversation';
import {
  AlertBanners,
  ChangesCard,
  DiagnosticsSection,
  LinkedThreadsCard,
  ResearchBriefCard,
  TechnicalMetaCard,
} from './views-detail-cards';
import { ProofCard, ScreenshotViewer } from './views-images';
import { ConclusionSection, DetailFacts, TriageSection } from './views-detail-summary';
import { RecentDeployments } from './views-overview';
import { LiveProgressLine } from './views-list';
import { RequirementDigestCard, RequirementMetricsStrip } from './views-requirement-card';
import { type StoryRun, StoryTimeline, collectRuns } from './views-story';
import { ActivityTimelineCard } from './views-timeline';

function EmptyDetail(): VNode {
  const ov = store.overview;
  if (!ov?.totalCount) return StateView('inbox', '选择一条反馈查看详情', '点击左侧工单查看处理进展和对话。');
  const active = bucketCount('active');
  return h('Scroll', { grow: 1, minHeight: 0, fillWidth: true },
    h('Column', { fillWidth: true, alignItems: 'center', padding: [32, 24] },
      h('Column', { gap: 14, fillWidth: true, maxWidth: 720 },
        tx('当前分组没有工单', { fontSize: 18, fontWeight: 650 }),
        tx(formatClosures(ov).summary, { fontSize: 12.5, textColor: 'textMuted' }),
        h('Row', { gap: 8 },
          active ? h('PrimaryButton', { key: 'ep-active', text: `查看进行中 (${active})`, onClick: () => selectBucket('active') }) : null,
          h('Button', { key: 'ep-overview', text: '打开交付概览', onClick: openOverviewView }),
        ),
        RecentDeployments(ov.recentDeployments),
      ),
    ),
  );
}

function RunSessions(runs: readonly StoryRun[]): VNode | null {
  const rows = runs.filter(r => r.round.ownerKind || r.round.acpSessionId || r.round.model || r.round.accountSlot != null);
  if (!rows.length) return null;
  return h(
    'Column',
    { key: 'tech-runs', gap: 6, fillWidth: true },
    tx('每轮处理', { fontSize: 11.5, fontWeight: 600, textColor: 'textMuted' }),
    ...rows.map(run => {
      const r = run.round;
      const owner = r.ownerKind ? { manual: '人工', rex: 'Rex', acp: 'ACP', sidecar: '后台执行' }[r.ownerKind] : '';
      const sid = String(r.acpSessionId || '');
      return h(
        'Row',
        { key: 'tech-run-' + run.n, gap: 10, alignItems: 'center', fillWidth: true },
        tx(`第 ${run.n} 轮`, { fontSize: 12, textColor: 'textMuted', width: 44, shrink: 0 }),
        tx([owner, shortModelName(r.model), formatSlotHash(r.accountSlot)].filter(Boolean).join(' · ') || '—', {
          fontSize: 12,
          textColor: 'text',
          grow: 1,
        }),
        sid
          ? h(
              'ButtonBase',
              {
                key: 'copy-sid-' + run.n,
                label: '复制会话 ID',
                tooltip: `复制 ACP 会话 ID：${sid}`,
                padding: [2, 6],
                radius: 5,
                cursor: 'pointer',
                hover: { background: 'surfaceHover' },
                onClick: () => copyText(sid, '已复制会话 ID'),
              },
              h('Row', { gap: 4, alignItems: 'center' }, tx(shortId(sid, 10), { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }), icon('copy', 10, 'textMuted')),
            )
          : null,
      );
    }),
  );
}

/** Everything an operator might need for debugging, folded away by default. */
function TechnicalDetails(
  wo: WorkOrderFields,
  thread: CloudThread | null,
  linkedThreads: readonly CloudThread[],
  runs: readonly StoryRun[],
  activity: VNode | null,
  triage: VNode | null,
  parsedSummary: ReturnType<typeof parseWorkerSummary>,
): VNode {
  const verification = parsedSummary.verificationMarkdown;
  const diag = DiagnosticsSection(thread);
  return h(
    'Collapsible',
    {
      key: 'detail-tech',
      open: ui.techOpen,
      fillWidth: true,
      label: diag ? '执行细节 · 有控制台报错' : '执行细节',
      onChange: (open: unknown) => {
        ui.techOpen = Boolean(open);
        $metrix.invalidate();
      },
    },
    h(
      'Column',
      { gap: 12, fillWidth: true, paddingTop: 6 },
      triage,
      ChangesCard(wo, parsedSummary),
      activity,
      verification
        ? Card(
            { key: 'trace-verify', gap: 8, padding: [12, 14] },
            SectionTitle('验证与门禁记录'),
            h('Markdown', { content: verification, wrapCode: true, fillWidth: true, fontSize: 12 }),
          )
        : null,
      Card({ key: 'tech-runs-card', gap: 8, padding: [12, 14] }, RunSessions(runs)),
      LinkedThreadsCard(wo, linkedThreads),
      TechnicalMetaCard(wo, thread),
      diag,
    ),
  );
}

export function DetailPane(isSplit: boolean): VNode {
  if (!ui.selectedId) return EmptyDetail();
  const summary = findSummaryById(ui.selectedId);
  const entry = store.details.get(ui.selectedId);
  const rawData = entry?.data;
  const rawWoId = rawData?.workOrder ? String(rawData.workOrder.id || rawData.workOrder.workOrderId || '') : '';
  const data = rawData && (!rawWoId || rawWoId === String(ui.selectedId)) ? rawData : null;
  const wo = resolveDetailWorkOrder(ui.selectedId, summary, data ? entry : null, store.loadedAt);
  const woId = wo.id || wo.workOrderId || ui.selectedId;
  const thread = data?.primaryThread || null;
  const linkedThreads: readonly CloudThread[] = Array.isArray(data?.linkedThreads) ? data!.linkedThreads : [];
  const metrics = data?.metrics ?? wo.metrics ?? summary?.metrics ?? null;
  const rounds: readonly WorkOrderRound[] = Array.isArray(data?.rounds) ? data!.rounds : [];
  const runs = collectRuns(rounds);
  const proofShots: readonly ScreenshotItem[] = Array.isArray(data?.proofScreenshots) ? data!.proofScreenshots : [];
  const proofUrls = new Set(proofShots.map(s => s.url));
  const shots: readonly ScreenshotItem[] =
    Array.isArray(data?.screenshotUrls) && data!.screenshotUrls.length
      ? data!.screenshotUrls.filter(s => s.kind !== 'proof' && !proofUrls.has(s.url))
      : summary?.screenshotUrl
        ? [{ label: '反馈截图', url: summary.screenshotUrl, note: '', route: summary.route || '' }]
        : [];
  // Images already shown inline with the message that carried them are not repeated in the screenshot viewer.
  const inlineAssets = new Set(
    (Array.isArray(thread?.messages) ? thread!.messages : [])
      .flatMap(m => (Array.isArray(m.evidences) ? m.evidences : []))
      .map(ev => String(ev.assetId || '').trim())
      .filter(Boolean),
  );
  const freshShots = shots.filter(s => ![...inlineAssets].some(id => String(s.url || '').includes('/api/assets/' + encodeURIComponent(id))));
  const isReq = isRequirementOrder(wo);
  const cloudStatus = wo.cloudStatus || thread?.status || summary?.cloudStatus || null;
  const st = describeState(wo, cloudStatus);
  const cloudStatusNote = formatCloudStatusNote(wo.status, cloudStatus, wo.kind);
  const parsedSummary = parseWorkerSummary(wo.workerSummary);
  const sourceLabel = ({
    delegated: '助手代报',
    agent: '助手发现',
    external: '外部助手',
    audit: '自动巡检',
    error: '系统异常',
  } as Record<string, string>)[String(wo.source || summary?.source || '')] || '';
  const routeStr = String(wo.route || thread?.route || '').trim();
  const authorStr = String(wo.author || thread?.author || '').trim();
  const isRunning = wo.status === 'in_progress' || wo.status === 'verifying' || Boolean(wo.liveProgress && wo.liveProgress.phase !== 'queued');
  const nowMs = Date.now();
  const lastTriageSec = [...rounds].reverse().find(r => typeof r.triageSec === 'number' && r.triageSec > 0)?.triageSec ?? null;
  const triage = isReq && !wo.nextStep ? null : TriageSection(wo, lastTriageSec);
  const delivered = wo.status === 'shipped';
  const activity = ActivityTimelineCard(wo, entry?.activity);
  const timeRange = formatTimeRange(metrics?.reportedAt || wo.createdAt, wo.status === 'shipped' ? metrics?.closedAt || metrics?.shippedAt || wo.updatedAt : null);

  const parent = data?.parentWorkOrder || null;
  const splitChildren: readonly WorkOrderFields[] = Array.isArray(data?.splitChildren) ? data!.splitChildren! : [];
  const openOrder = (id: string) => {
    setSelectedWorkOrderId(id);
    void fetchDetail(id, false);
    $metrix.invalidate();
  };
  const splitLinks = (parent || splitChildren.length)
    ? Card(
        { key: 'split-links', gap: 7, padding: [11, 13] },
        SectionTitle(parent ? '所属母工单' : `子工单（${splitChildren.length}）`),
        parent
          ? h('ButtonBase', {
              key: 'split-parent-link', width: 'fill', padding: [6, 8], radius: 7, cursor: 'pointer',
              hover: { background: 'surfaceHover' }, onClick: () => openOrder(String(parent.id)),
            },
            h('Row', { gap: 7, alignItems: 'center', fillWidth: true },
              statusDot(describeState(parent).dot, 6),
              tx(`#${compactOrderRef(String(parent.id))} ${parent.title || ''}`, { fontSize: 12, textColor: 'text', grow: 1, singleLine: true }),
              tx(describeState(parent).short, { fontSize: 11, textColor: 'textMuted', shrink: 0 }),
            ))
          : h('Column', { gap: 5, fillWidth: true },
              ...splitChildren.map(child => {
                const childState = describeState(child);
                return h('ButtonBase', {
                  key: 'split-child-' + child.id, width: 'fill', padding: [6, 8], radius: 7, cursor: 'pointer',
                  hover: { background: 'surfaceHover' }, onClick: () => openOrder(String(child.id)),
                },
                h('Row', { gap: 7, alignItems: 'center', fillWidth: true },
                  statusDot(childState.dot, 6),
                  tx(`#${compactOrderRef(String(child.id))} ${child.title || ''}`, { fontSize: 12, textColor: 'text', grow: 1, singleLine: true }),
                  tx(childState.short, { fontSize: 11, textColor: 'textMuted', shrink: 0 }),
                ));
              })),
      )
    : null;

  return h(
    'Column',
    { grow: 1, minWidth: 0, minHeight: 0, fillHeight: true },
    h(
      'Row',
      { key: 'detail-topbar', gap: 8, padding: isSplit ? [9, 20] : [8, 12], alignItems: 'center', fillWidth: true, shrink: 0 },
      !isSplit
        ? toolbarBtn(
            'back-list',
            '返回',
            'back',
            () => {
              setSelectedWorkOrderId(null);
              $metrix.invalidate();
            },
            { tooltip: '返回列表 (Esc)' },
          )
        : null,
      h(
        'ButtonBase',
        {
          key: 'copy-wo-id',
          label: '复制工单 ID',
          tooltip: `点击复制完整工单 ID：${woId}`,
          padding: [3, 6],
          radius: 6,
          cursor: 'pointer',
          hover: { background: 'surfaceHover' },
          onClick: () => copyText(woId, '已复制工单 ID'),
        },
        h(
          'Row',
          { gap: 5, alignItems: 'center' },
          tx(wo.appId ? `${wo.appId} · #${compactOrderRef(woId)}` : `#${compactOrderRef(woId)}`, {
            fontSize: 12,
            textColor: 'textMuted',
            fontFeatures: 'tnum',
          }),
          icon('copy', 11, 'textMuted'),
        ),
      ),
      h('Spacer'),
      DetailHeaderActions(wo, woId, isSplit, cloudStatus),
    ),
    Hairline('border/55'),
    h(
      'Scroll',
      { key: 'detail-' + woId, grow: 1, minHeight: 0, fillWidth: true },
      h(
        'Column',
        { fillWidth: true, alignItems: 'center', padding: isSplit ? [16, 24, 28, 24] : [14, 14, 22, 14] },
        h(
          'Column',
          { gap: 12, fillWidth: true, maxWidth: 800 },
          h(
            'Column',
            { key: 'detail-head', gap: 6, fillWidth: true },
            h(
              'Row',
              { gap: 6, alignItems: 'center', fillWidth: true, wrap: true },
              statusDot(st.dot, 7),
              tx(st.label, { fontSize: 12, fontWeight: 600, textColor: 'text', shrink: 0 }),
              cloudStatusNote ? tx('· ' + cloudStatusNote, { fontSize: 12, textColor: 'textMuted', shrink: 0 }) : null,
              h('Spacer'),
              timeRange ? tx(timeRange, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
            ),
            tx(wo.title || '(无标题反馈)', {
              fontSize: isSplit ? 18 : 15.5,
              fontWeight: 650,
              textColor: 'text',
              singleLine: false,
              wrap: true,
              lineHeight: 1.35,
              letterSpacing: -0.2,
            }),
            [sourceLabel, authorStr, routeStr].some(Boolean)
              ? tx([sourceLabel, authorStr, routeStr].filter(Boolean).join(' · '), { fontSize: 12, textColor: 'textMuted' })
              : null,
          ),
          wo.status === 'collected'
            ? RequirementMetricsStrip(wo, thread, isSplit, nowMs)
            : DetailFacts(wo, metrics, rounds, runs.length, nowMs),
          LiveProgressLine(wo, entry?.activity),
          AlertBanners(wo, woId),
          splitLinks,
          entry?.loading && !data
            ? h('Row', { gap: 8, alignItems: 'center', paddingY: 2 }, h('Spinner', { width: 13, height: 13 }), tx('正在加载…', { fontSize: 12, textColor: 'textMuted' }))
            : null,
          entry?.error
            ? NoticeBar('danger', entry.error, '', h('Button', { text: '重试', onClick: () => fetchDetail(woId, false) }))
            : null,
          wo.nextStep && !delivered ? triage : null,
          RequirementDigestCard(wo, woId, thread, parsedSummary),
          ResearchBriefCard(wo, parsedSummary),
          ConclusionSection(wo, parsedSummary, thread),
          ProofCard(wo, proofShots, isSplit),
          delivered || wo.nextStep ? null : triage,
          StoryTimeline({
            wo,
            thread,
            runs,
            isReq,
            nowMs,
            shots: ScreenshotViewer(freshShots, isSplit),
            live: isRunning ? activity : null,
            notes: Array.isArray(data?.notes) ? data!.notes : [],
            composer: ReplyComposer(woId, wo, isRunning),
          }),
          TechnicalDetails(wo, thread, linkedThreads, runs, isRunning ? null : activity, delivered ? triage : null, parsedSummary),
        ),
      ),
    ),
  );
}
