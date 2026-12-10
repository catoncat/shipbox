import { focusSelfHealRex, triggerWorkOrderSelfHeal } from './actions';
import {
  formatAccountSlot,
  formatCost,
  formatDiagEntry,
  formatWorkerError,
  getCloudStatusLabel,
  getSelfHealSessionForUi,
  hasQuotaSummaryWarning,
  isRequirementOrder,
  parseTriageSections,
  parseWorkerSummary,
  shortId,
  truncateOneLine,
} from './formatters';
import { Card, Hairline, NoticeBar, SectionTitle, TonePill, chip, h, icon, toolbarBtn, tx } from './primitives';
import { copyText, resolveAssetUrl, store, ui } from './state';
import type { CloudThread, ParsedWorkerSummary, ScreenshotItem, VNode, WorkOrderFields } from './types';

export function AlertBanners(wo: WorkOrderFields, woId: string): VNode | null {
  const isClosed = wo.status === 'shipped' || wo.status === 'dropped';
  if (isClosed) return null;
  const errInfo = formatWorkerError(wo.workerError);
  const shUi = getSelfHealSessionForUi(store.health?.selfHeal?.activeSession);
  const isHealingThis = Boolean(
    shUi &&
      shUi.state === 'running' &&
      woId &&
      Array.isArray(shUi.session.workOrderIds) &&
      shUi.session.workOrderIds.includes(woId),
  );
  const isHealIdleThis = Boolean(
    shUi &&
      shUi.state === 'idle' &&
      woId &&
      shUi.unresolvedIds.includes(woId),
  );
  const canManualSelfHeal = Boolean(errInfo && woId && !isHealingThis);
  const quotaSummaryWarn = (!errInfo || errInfo.short !== '额度不足') && hasQuotaSummaryWarning(wo);

  const nodes: Array<VNode | null> = [
    quotaSummaryWarn
      ? NoticeBar('warning', '检测到模型额度耗尽提示', '建议点击右上角「无头 ACP 修复」切换账号重试')
      : null,
    isHealingThis
      ? h(
          'Row',
          {
            key: 'wo-self-heal-banner',
            gap: 8,
            padding: [8, 12],
            radius: 9,
            background: 'warning/12',
            border: [1, 'warning/35'],
            alignItems: 'center',
            fillWidth: true,
          },
          h('Spinner', { width: 11, height: 11, shrink: 0 }),
          tx(`自愈 Agent 正在修复此工单 (${shortId(shUi!.session.blockId, 14)})`, {
            fontSize: 12,
            fontWeight: 500,
            textColor: 'text',
            grow: 1,
          }),
          h('Button', {
            key: 'btn-wo-heal-focus',
            text: ui.busy === 'focus-self-heal' ? '切换中…' : '查看窗口',
            disabled: Boolean(ui.busy),
            onClick: () => focusSelfHealRex(),
          }),
        )
      : isHealIdleThis
        ? NoticeBar(
            'accent',
            `自愈窗口已空闲 (${shortId(shUi!.session.blockId, 14)})`,
            '请查看 Rex 窗口中的排查结论',
            h('Button', {
              key: 'btn-wo-heal-focus',
              text: '打开窗口',
              disabled: Boolean(ui.busy),
              onClick: () => focusSelfHealRex(),
            }),
          )
        : null,
    errInfo
      ? NoticeBar(
          errInfo.tone,
          errInfo.message,
          errInfo.detail,
          canManualSelfHeal
            ? h('Button', {
                key: 'btn-wo-heal-start',
                text: ui.busy === 'self-heal' ? '启动中…' : '发起自愈',
                disabled: Boolean(ui.busy),
                onClick: () => triggerWorkOrderSelfHeal(woId),
              })
            : null,
        )
      : null,
  ];
  const active = nodes.filter((n): n is VNode => n !== null);
  if (!active.length) return null;
  return h('Column', { key: 'wo-alerts', gap: 8, fillWidth: true }, ...active);
}

/** Plain-language delivery conclusion card extracted from USER_SUMMARY or cloud resolution/progress note. */
export function DeliverySummaryCard(
  wo: WorkOrderFields,
  parsed: ParsedWorkerSummary,
  thread: CloudThread | null,
  cloudStatus: string | null,
  cloudProgressNote: string,
): VNode | null {
  const isShipped = wo.status === 'shipped';
  const resolutionText =
    parsed.userSummary ||
    (isShipped ? String(thread?.resolutionNote || '').replace(/^已上线[:：]\s*/, '').trim() : '') ||
    cloudProgressNote;
  if (!resolutionText) return null;

  const isProgressOnly = !parsed.userSummary && !(isShipped && thread?.resolutionNote) && Boolean(cloudProgressNote);
  const title = isShipped ? '交付结论' : isProgressOnly ? '云端进展' : '修复说明（待上线）';
  const tone = isShipped ? 'success' : 'accent';
  const rawCloudLabel = getCloudStatusLabel(cloudStatus, wo.kind);
  const statusLabel = parsed.shipBadge
    ? parsed.shipBadge.replace(/ · worktree 已清理$/, '')
    : isProgressOnly
      ? rawCloudLabel.replace(/^云端[:：]\s*/, '')
      : rawCloudLabel;

  return h(
    'Row',
    {
      key: 'delivery-conclusion',
      gap: 12,
      padding: [13, 15],
      radius: 11,
      background: 'surface',
      border: [1, isShipped ? 'success/35' : 'border/65'],
      alignItems: 'stretch',
      fillWidth: true,
    },
    h('Box', { width: 3, fillHeight: true, minHeight: 24, radius: 1.5, background: tone, shrink: 0 }),
    h(
      'Column',
      { gap: 5, grow: 1, minWidth: 0 },
      h(
        'Row',
        { gap: 8, alignItems: 'center', fillWidth: true },
        tx(title, { fontSize: 12, fontWeight: 650, textColor: isShipped ? 'success' : 'text' }),
        h('Spacer'),
        statusLabel ? tx(statusLabel, { fontSize: 10.5, textColor: 'textMuted', shrink: 0 }) : null,
      ),
      tx(resolutionText, {
        fontSize: 13,
        textColor: 'text',
        singleLine: false,
        wrap: true,
        lineHeight: 1.55,
      }),
    ),
  );
}

function normalizeScreenshotLabel(label: string | undefined): string {
  const raw = String(label || '').trim();
  if (!raw) return '反馈截图';
  const fileMatch = raw.match(/^file(?:\s*#?(\d+))?$/i);
  if (fileMatch) return fileMatch[1] ? `上传图片 #${fileMatch[1]}` : '上传图片';
  const m = raw.match(/^(?:frame|screenshot|annotated|primary screenshot)(?:\s*#?(\d+))?$/i);
  if (m) return m[1] ? `反馈截图 #${m[1]}` : '反馈截图';
  return raw;
}

export function ScreenshotViewer(shots: readonly ScreenshotItem[], isSplit: boolean): VNode | null {
  if (!shots.length) return null;
  const idx = Math.max(0, Math.min(ui.shotIdx, shots.length - 1));
  const cur = shots[idx]!;
  const src = resolveAssetUrl(cur.url);
  if (!src) return null;
  const hDip = ui.shotZoom ? 540 : isSplit ? 330 : 210;
  return Card(
    { key: 'shot-card', padding: 12, gap: 9 },
    h(
      'Row',
      { gap: 6, alignItems: 'center', fillWidth: true },
      icon('image', 13, 'textMuted'),
      tx(normalizeScreenshotLabel(cur.label), { fontSize: 12, fontWeight: 600, textColor: 'textMuted', grow: 1 }),
      cur.route ? chip(cur.route) : null,
      h('Button', {
        key: 'shot-zoom',
        text: ui.shotZoom ? '还原' : '放大',
        onClick: () => {
          ui.shotZoom = !ui.shotZoom;
          $metrix.invalidate();
        },
      }),
      shots.length > 1
        ? h(
            'Row',
            { gap: 4, alignItems: 'center', shrink: 0 },
            toolbarBtn(
              'shot-prev',
              '',
              'chevL',
              () => {
                ui.shotIdx = (idx - 1 + shots.length) % shots.length;
                $metrix.invalidate();
              },
              { tooltip: '上一张截图' },
            ),
            tx(`${idx + 1}/${shots.length}`, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' }),
            toolbarBtn(
              'shot-next',
              '',
              'chevR',
              () => {
                ui.shotIdx = (idx + 1) % shots.length;
                $metrix.invalidate();
              },
              { tooltip: '下一张截图' },
            ),
          )
        : null,
    ),
    h(
      'Box',
      {
        fillWidth: true,
        height: hDip,
        radius: 8,
        background: 'background',
        border: [1, 'border/50'],
        alignItems: 'center',
        justify: 'center',
        clip: true,
      },
      h('Image', { key: `shot-${idx}-${hDip}-${src}`, src, height: hDip, fillWidth: true, fit: 'contain', radius: 6 }),
    ),
    cur.note ? tx('标注：' + cur.note, { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true }) : null,
  );
}

/** Deduplicated triage analysis + clean numbered acceptance checklist (never repeats reason twice). */
export function TriageCard(wo: WorkOrderFields, thread: CloudThread | null): VNode | null {
  const isReq = isRequirementOrder(wo);
  const parsed = parseTriageSections(wo);
  const aiSummary = String(wo.aiSummary || '').trim();
  const hideDuplicatedReason = Boolean(isReq && (!aiSummary || (parsed.reason && aiSummary.includes(parsed.reason))));
  const displayReason = hideDuplicatedReason ? '' : parsed.reason;
  const displayExtra = hideDuplicatedReason && !aiSummary ? '' : parsed.extraNotes;
  const firstUserMsg = (() => {
    const msgs = Array.isArray(thread?.messages) ? thread!.messages : [];
    return msgs.find(m => m.role === 'reporter' || m.role === 'user') ?? null;
  })();
  const firstUserBody = String(firstUserMsg?.body || thread?.message || '').trim();
  const firstUserAuthor = String(firstUserMsg?.author || thread?.author || wo.author || '用户').trim();
  const showUserQuote = Boolean(firstUserBody && (!displayReason || !displayReason.includes(firstUserBody.slice(0, 24))));
  if (!showUserQuote && !displayReason && !parsed.acceptanceItems.length && !displayExtra) return null;

  const cost = formatCost(wo.triageCostCny);
  const metaRight = [wo.triageModel ? wo.triageModel.replace(/^gemini-/, 'gem-').replace(/^claude-/, '') : '', cost ? `分诊 ${cost}` : '']
    .filter(Boolean)
    .join(' · ');
  const cardTitle = isReq && !displayReason && !parsed.acceptanceItems.length ? '原始需求描述' : '需求与验收标准';

  return Card(
    { key: 'triage-card', gap: 10, padding: [13, 15] },
    SectionTitle(
      cardTitle,
      metaRight ? tx(metaRight, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
    ),
    showUserQuote
      ? h(
          'Row',
          { gap: 9, padding: [8, 11], radius: 8, background: 'background', border: [1, 'border/45'], alignItems: 'stretch', fillWidth: true },
          h('Box', { width: 2.5, fillHeight: true, minHeight: 18, radius: 1.5, background: 'accent/65', shrink: 0 }),
          h(
            'Column',
            { gap: 2, grow: 1, minWidth: 0 },
            tx(`${firstUserAuthor} 原话`, { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' }),
            tx(firstUserBody, { fontSize: 12.5, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.5 }),
          ),
        )
      : null,
    displayReason
      ? tx(displayReason, { fontSize: 12.5, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.55 })
      : null,
    parsed.acceptanceItems.length
      ? h(
          'Column',
          { gap: 5, paddingTop: 2, fillWidth: true },
          tx('验收要点', { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          ...parsed.acceptanceItems.map((item, i) =>
            h(
              'Row',
              { key: `acc-${i}`, gap: 8, alignItems: 'start', fillWidth: true },
              h(
                'Box',
                { width: 17, height: 17, radius: 8.5, background: 'surfaceHover', alignItems: 'center', justify: 'center', shrink: 0, marginTop: 1 },
                tx(String(i + 1), { fontSize: 10, fontWeight: 600, textColor: 'textMuted', fontFeatures: 'tnum' }),
              ),
              tx(item, { fontSize: 12, textColor: 'textMuted', grow: 1, singleLine: false, wrap: true, lineHeight: 1.48 }),
            ),
          ),
        )
      : null,
    displayExtra
      ? tx(displayExtra, { fontSize: 11.5, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.45 })
      : null,
  );
}

/** Clean native Markdown rendering of code changes (with internal git/cost footers stripped). */
export function ChangesCard(wo: WorkOrderFields, parsed?: ParsedWorkerSummary): VNode | null {
  const p = parsed ?? parseWorkerSummary(wo.workerSummary);
  if (!p.changesMarkdown && !p.verificationMarkdown) return null;
  const workerCost = formatCost(wo.workerCostCny);
  const rightMeta = [
    formatAccountSlot(wo),
    wo.workerModel ? wo.workerModel.replace(/^gemini-/, 'gem-').replace(/^claude-/, '') : '',
    workerCost ? `执行 ${workerCost}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const looksMarkdown = /(?:^|\n)\s*(?:[-*+]\s+|#{1,3}\s+|\d+\.\s+|```)|`[^`]+`|\*\*[^*]+\*\*/.test(p.changesMarkdown);

  return h(
    'Column',
    { key: 'changes-wrap', gap: 10, fillWidth: true },
    p.changesMarkdown
      ? Card(
          { key: 'changes-card', gap: 9, padding: [13, 15] },
          SectionTitle(
            '改动明细',
            rightMeta ? tx(rightMeta, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
          ),
          looksMarkdown
            ? h('Markdown', { content: p.changesMarkdown, wrapCode: true, fillWidth: true, fontSize: 12.5 })
            : tx(p.changesMarkdown, {
                fontSize: 12.5,
                textColor: 'text',
                singleLine: false,
                wrap: true,
                lineHeight: 1.55,
              }),
        )
      : null,
    p.verificationMarkdown
      ? h(
          'Collapsible',
          {
            key: 'verify-col-' + (wo.id || wo.workOrderId || 'wo'),
            open: ui.verifyOpen,
            fillWidth: true,
            label: '验证与门禁记录',
            onChange: (val: unknown) => {
              ui.verifyOpen = Boolean(val);
              $metrix.invalidate();
            },
          },
          Card(
            { padding: [12, 14], radius: 10 },
            h('Markdown', { content: p.verificationMarkdown, wrapCode: true, fillWidth: true, fontSize: 12 }),
          ),
        )
      : null,
  );
}

function MetaRow(label: string, value: string, opts: { readonly copy?: string; readonly copyLabel?: string; readonly mono?: boolean } = {}): VNode {
  return h(
    'Row',
    { gap: 10, padding: [6, 0], alignItems: 'center', fillWidth: true },
    tx(label, { fontSize: 11.5, textColor: 'textMuted', width: 92, shrink: 0 }),
    opts.copy
      ? h(
          'ButtonBase',
          {
            label: opts.copyLabel || `复制 ${label}`,
            tooltip: `点击复制：${opts.copy}`,
            grow: 1,
            minWidth: 0,
            padding: [2, 6],
            radius: 5,
            cursor: 'pointer',
            hover: { background: 'surfaceHover' },
            onClick: () => copyText(opts.copy, opts.copyLabel || `已复制${label}`),
          },
          h(
            'Row',
            { gap: 5, alignItems: 'center', fillWidth: true },
            tx(value, {
              fontSize: 11.5,
              textColor: 'text',
              truncateMiddle: true,
              grow: 1,
              ...(opts.mono ? { tw: 'font-mono' } : { fontFeatures: 'tnum' }),
            }),
            icon('copy', 11, 'textMuted'),
          ),
        )
      : tx(value, {
          fontSize: 11.5,
          textColor: 'text',
          grow: 1,
          ...(opts.mono ? { tw: 'font-mono' } : { fontFeatures: 'tnum' }),
        }),
  );
}

export function LinkedThreadsCard(wo: WorkOrderFields, linkedThreads: readonly CloudThread[]): VNode | null {
  const primaryTid = wo.primaryThreadId || (Array.isArray(wo.threadIds) ? wo.threadIds[0] : null) || null;
  const byId = new Map<string, CloudThread>();
  for (const t of linkedThreads) {
    if (t?.id) byId.set(t.id, t);
  }
  const extraIds: string[] = [];
  const seen = new Set<string>(primaryTid ? [primaryTid] : []);
  for (const raw of Array.isArray(wo.threadIds) ? wo.threadIds : []) {
    if (raw && !seen.has(raw)) { seen.add(raw); extraIds.push(raw); }
  }
  for (const t of linkedThreads) {
    if (t?.id && !seen.has(t.id)) { seen.add(t.id); extraIds.push(t.id); }
  }
  if (extraIds.length === 0) return null;

  const isClosed = wo.status === 'shipped' || wo.status === 'dropped';
  const rows = extraIds.map((tid, idx) => {
    const info = byId.get(tid);
    const st = info?.status || null;
    const stLabel = st ? getCloudStatusLabel(st) : '已关联';
    const stTone = st === 'resolved'
      ? 'success'
      : st === 'wontfix'
        ? 'neutral'
        : isClosed && st && st !== 'resolved' && st !== 'wontfix'
          ? 'warning'
          : 'accent';
    const headline = truncateOneLine(info?.title || info?.message || info?.messagePreview || '', 120);
    const author = info?.author ? String(info.author).trim() : '';
    return h(
      'Column',
      { key: `linked-${tid}-${idx}`, gap: 4, fillWidth: true },
      h(
        'Row',
        { gap: 6, alignItems: 'center', fillWidth: true },
        TonePill(stLabel, stTone, { fontSize: 10.5 }),
        author ? tx(author, { fontSize: 11.5, fontWeight: 500, textColor: 'text', shrink: 0 }) : null,
        h('Spacer'),
        h(
          'ButtonBase',
          {
            key: `copy-linked-${tid}`,
            label: `复制 ${tid}`,
            tooltip: `点击复制反馈 ID：${tid}`,
            padding: [2, 6],
            radius: 5,
            cursor: 'pointer',
            hover: { background: 'surfaceHover' },
            onClick: () => copyText(tid, '已复制反馈 ID'),
          },
          h(
            'Row',
            { gap: 4, alignItems: 'center' },
            tx(shortId(tid, 18), { fontSize: 10.5, textColor: 'textMuted', tw: 'font-mono' }),
            icon('copy', 10, 'textMuted'),
          ),
        ),
      ),
      headline
        ? tx(headline, { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true })
        : null,
    );
  });

  return Card(
    { key: 'linked-threads-card', gap: 9, padding: [12, 15] },
    SectionTitle(`聚合反馈 (${extraIds.length})`, tx('随主工单同步结单', { fontSize: 11, textColor: 'textMuted' })),
    ...rows.flatMap((r, i) => (i < rows.length - 1 ? [r, Hairline('border/35')] : [r])),
  );
}

/** Structured engineering provenance table tucked inside the "执行详情" tab. */
export function TechnicalMetaCard(wo: WorkOrderFields, thread: CloudThread | null): VNode {
  const woId = String(wo.id || wo.workOrderId || '');
  const skills = Array.isArray(wo.injectedSkills) ? wo.injectedSkills : [];
  const primaryTid = wo.primaryThreadId || (Array.isArray(wo.threadIds) ? wo.threadIds[0] : null) || null;
  const secondaryTids = (Array.isArray(wo.threadIds) ? wo.threadIds : []).filter(t => t && t !== primaryTid);
  const rows: Array<VNode | null> = [
    woId ? MetaRow('工单 ID', woId, { copy: woId, copyLabel: '已复制工单 ID', mono: true }) : null,
    wo.primaryThreadId ? MetaRow('主反馈 ID', wo.primaryThreadId, { copy: wo.primaryThreadId, copyLabel: '已复制反馈 ID', mono: true }) : null,
    secondaryTids.length > 0
      ? MetaRow('聚合反馈 ID', secondaryTids.join(', '), {
          copy: secondaryTids.join(', '),
          copyLabel: '已复制聚合反馈 ID',
          mono: true,
        })
      : null,
    isRequirementOrder(wo) ? MetaRow('类型', wo.topic ? `需求池 · ${wo.topic}` : '需求池 (requirement)') : null,
    wo.route || thread?.route ? MetaRow('来源路径', String(wo.route || thread?.route), { mono: true }) : null,
    wo.track ? MetaRow('路由与轨道', [wo.triageRoute, `Track ${wo.track}`].filter(Boolean).join(' · ')) : null,
    wo.triageModel ? MetaRow('分诊模型', [wo.triageModel, formatCost(wo.triageCostCny)].filter(Boolean).join(' · ')) : null,
    wo.workerModel || wo.workerCostCny
      ? MetaRow('执行模型', [formatAccountSlot(wo), wo.workerModel, formatCost(wo.workerCostCny)].filter(Boolean).join(' · '))
      : null,
    wo.acpSessionId ? MetaRow('ACP 会话', wo.acpSessionId, { copy: wo.acpSessionId, copyLabel: '已复制 ACP Session ID', mono: true }) : null,
    wo.sessionRef && wo.sessionRef !== wo.acpSessionId
      ? MetaRow('Rex 窗格', wo.sessionRef, { copy: wo.sessionRef, copyLabel: '已复制 Rex Block ID', mono: true })
      : null,
    wo.worktreePath ? MetaRow('Worktree', wo.worktreePath, { copy: wo.worktreePath, copyLabel: '已复制 worktree 路径', mono: true }) : null,
  ];
  const validRows = rows.filter((r): r is VNode => r !== null);
  return Card(
    { key: 'tech-meta-card', gap: 2, padding: [12, 15] },
    h('Box', { paddingBottom: 4 }, SectionTitle('工程元信息')),
    ...validRows.flatMap((r, i) => (i < validRows.length - 1 ? [r, Hairline('border/35')] : [r])),
    skills.length
      ? h(
          'Column',
          { gap: 6, paddingTop: 10, fillWidth: true },
          tx(`注入技能 (${skills.length})`, { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          h('Row', { gap: 5, wrap: true, fillWidth: true }, ...skills.map(s => chip(s, { key: 'sk-' + s }))),
        )
      : null,
  );
}

export function DiagnosticsSection(thread: CloudThread | null, opts: { readonly alwaysExpanded?: boolean } = {}): VNode | null {
  const diag = thread?.diagnostics || {};
  const errors = Array.isArray(diag.consoleErrors) ? diag.consoleErrors : [];
  const failedReqs = (Array.isArray(diag.failedRequests) ? diag.failedRequests : []).filter(r => {
    const st = typeof r === 'object' && r !== null && 'status' in r ? Number((r as { status?: unknown }).status) : NaN;
    return !Number.isFinite(st) || st === 0 || st >= 400;
  });
  if (!errors.length && !failedReqs.length) return null;
  const summary = [errors.length ? `${errors.length} 错误` : '', failedReqs.length ? `${failedReqs.length} 失败请求` : '']
    .filter(Boolean)
    .join(' · ');
  const content = Card(
    { gap: 5, padding: 12, radius: 10 },
    opts.alwaysExpanded ? SectionTitle('控制台与网络诊断', TonePill(summary, errors.length ? 'danger' : 'warning', { fontSize: 10.5 })) : null,
    ...errors
      .slice(0, 12)
      .map((e, i) => tx('• ' + formatDiagEntry(e), { key: 'ce-' + i, fontSize: 11, textColor: 'danger', singleLine: false, wrap: true, tw: 'font-mono' })),
    ...failedReqs
      .slice(0, 8)
      .map((r, i) => tx('× ' + formatDiagEntry(r), { key: 'fr-' + i, fontSize: 11, textColor: 'warning', singleLine: false, wrap: true, tw: 'font-mono' })),
  );
  if (opts.alwaysExpanded) return content;
  return h(
    'Collapsible',
    {
      key: 'diag-' + (thread?.id || 't'),
      open: ui.diagOpen,
      fillWidth: true,
      label: `控制台诊断 (${summary})`,
      onChange: (val: unknown) => {
        ui.diagOpen = Boolean(val);
        $metrix.invalidate();
      },
    },
    content,
  );
}
