import { dismissSelfHeal, focusSelfHealRex, openPolicyView, refreshPolicyModels, savePolicy } from './actions';
import { MODE_OPTIONS, ROUTE_META, RUNNER_OPTIONS } from './constants';
import { resolveSelfHealState, shortId } from './formatters';
import { Card, Hairline, NoticeBar, SectionTitle, StateView, TonePill, chip, h, icon, tx } from './primitives';
import { nav, policy, store, ui } from './state';
import { ModelField, ModelPickerModal, type ModelSlotBinding } from './views-settings-models';
import { PricingEditorCard } from './views-settings-pricing';
import { isAgentRunnerKind, isModelCompatibleWithRunner } from '../../../packages/daemon/src/runner-models';
import type { AgentRunnerKind } from '../../../packages/daemon/src/types';
import type { VNode } from './types';

function isCompatibleModel(runner: string | undefined, model: string): boolean {
  return runner && isAgentRunnerKind(runner) ? isModelCompatibleWithRunner(runner, model) : Boolean(model.trim());
}

const concurrencyOptions = Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: (i + 1) + ' 个并发' }));

function SelectField(label: string, key: string, value: string, items: ReadonlyArray<{ readonly value: string; readonly label: string }>, onChange: (v: string) => void): VNode {
  return h(
    'Column',
    { gap: 5, fillWidth: true, minWidth: 0 },
    tx(label, { fontSize: 11.5, fontWeight: 500, textColor: 'textMuted' }),
    h('Select', {
      key,
      value,
      items,
      fillWidth: true,
      onChange: (v: unknown) => { onChange(String(v)); $metrix.invalidate(); },
    }),
  );
}

function GroupedToggle(key: string, title: string, desc: string, checked: boolean, onChange: (val: unknown) => void): VNode {
  return h(
    'Row',
    { key, gap: 14, padding: [11, 2], alignItems: 'center', fillWidth: true },
    h(
      'Column',
      { gap: 2, grow: 1, minWidth: 0 },
      tx(title, { fontSize: 12.5, fontWeight: 500, textColor: 'text' }),
      tx(desc, { fontSize: 11.5, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.4 }),
    ),
    h('Switch', { key: key + '-sw', value: Boolean(checked), onChange }),
  );
}

function SubHeading(label: string): VNode {
  return h(
    'Column',
    { gap: 6, paddingTop: 2, fillWidth: true },
    Hairline('border/40'),
    tx(label, { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
  );
}

function resolveModelContext() {
  const d = policy.draft;
  const base = policy.data?.resolved;
  if (!d || !base) return null;
  const triage = { ...base.triage, ...d.triage };
  const dispatch = { ...base.dispatch, ...d.dispatch };
  const runner = dispatch.runner || 'claude';
  const baseProfile = base.dispatch.runnerProfiles?.[runner];
  const draftProfile = d.dispatch?.runnerProfiles?.[runner];
  const rawProfile = baseProfile || draftProfile
    ? {
        ...baseProfile,
        ...draftProfile,
        workerModelByTrack: {
          ...baseProfile?.workerModelByTrack,
          ...draftProfile?.workerModelByTrack,
        },
      }
    : undefined;
  const compat = (v?: string | null) => (v && isCompatibleModel(runner, v) ? v : '');
  const activeProfile = {
    triageModel: rawProfile?.triageModel ?? compat(triage.model),
    economyWorkerModel: rawProfile?.economyWorkerModel !== undefined
      ? (rawProfile.economyWorkerModel ?? '')
      : compat(dispatch.economyWorkerModel),
    heavyWorkerModel: rawProfile?.heavyWorkerModel !== undefined
      ? (rawProfile.heavyWorkerModel ?? '')
      : compat(dispatch.heavyWorkerModel),
    workerModelByTrack: {
      A: rawProfile?.workerModelByTrack?.A ?? compat(dispatch.workerModelByTrack?.A),
      B: rawProfile?.workerModelByTrack?.B ?? compat(dispatch.workerModelByTrack?.B),
      C: rawProfile?.workerModelByTrack?.C ?? compat(dispatch.workerModelByTrack?.C),
    },
    highRiskReviewModel: rawProfile?.highRiskReviewModel ?? compat(dispatch.highRiskReviewModel),
    selfHealModel: rawProfile?.selfHealModel ?? compat(base.selfHeal?.model),
  };
  const updateProfile = (patch: Record<string, unknown>) => {
    const prev = d.dispatch?.runnerProfiles?.[runner];
    const nextTrack = patch.workerModelByTrack && typeof patch.workerModelByTrack === 'object'
      ? { ...prev?.workerModelByTrack, ...(patch.workerModelByTrack as Record<string, unknown>) }
      : undefined;
    d.dispatch = {
      ...d.dispatch,
      runnerProfiles: {
        ...d.dispatch?.runnerProfiles,
        [runner]: {
          ...prev,
          ...patch,
          ...(nextTrack ? { workerModelByTrack: nextTrack } : {}),
        },
      },
    };
  };
  const models = activeProfile.workerModelByTrack;
  const bindings: Record<'triage' | 'workerA' | 'workerB' | 'economy' | 'heavy' | 'review' | 'selfHeal', ModelSlotBinding> = {
    triage: {
      key: 'pol-triage-model', label: '分诊模型', value: activeProfile.triageModel, runner, emptyLabel: '沿用默认模型',
      onChange: model => updateProfile({ triageModel: model }),
    },
    workerA: {
      key: 'pol-worker-a', label: '缺陷修复模型 (A)', value: models.A, runner, emptyLabel: '沿用默认模型',
      onChange: model => updateProfile({ workerModelByTrack: { A: model } }),
    },
    workerB: {
      key: 'pol-worker-b', label: '功能改进模型 (B)', value: models.B, runner, emptyLabel: '沿用默认模型',
      onChange: model => updateProfile({ workerModelByTrack: { B: model } }),
    },
    economy: {
      key: 'pol-economy-model', label: '轻量工单模型', value: activeProfile.economyWorkerModel, runner, emptyLabel: '按轨道默认',
      onChange: model => updateProfile({ economyWorkerModel: model.trim() || null }),
    },
    heavy: {
      key: 'pol-heavy-model', label: '高难工单模型', value: activeProfile.heavyWorkerModel, runner, emptyLabel: '按轨道默认',
      onChange: model => updateProfile({ heavyWorkerModel: model.trim() || null }),
    },
    review: {
      key: 'pol-review-model', label: '发布前审查模型', value: activeProfile.highRiskReviewModel, runner, emptyLabel: '沿用默认模型',
      onChange: model => updateProfile({ highRiskReviewModel: model }),
    },
    selfHeal: {
      key: 'pol-self-heal-model', label: '故障排查模型', value: activeProfile.selfHealModel, runner, emptyLabel: '沿用默认模型',
      onChange: model => updateProfile({ selfHealModel: model }),
    },
  };
  const activeModels = [
    activeProfile.triageModel,
    models.A,
    models.B,
    activeProfile.economyWorkerModel,
    activeProfile.heavyWorkerModel,
    activeProfile.highRiskReviewModel,
    activeProfile.selfHealModel,
  ].filter(Boolean);
  return { d, base, triage, dispatch, runner, bindings, activeModels };
}

export function PolicyModelPickerOverlay(): VNode | null {
  const ctx = resolveModelContext();
  if (!ctx || !policy.modelPicker) return null;
  return ModelPickerModal(Object.values(ctx.bindings));
}

export function PolicyView(isSplit = true): VNode {
  const availSkills = Array.isArray(policy.data?.availableSkills) ? policy.data.availableSkills : [];
  const routeEntries = Object.entries(policy.data?.resolved?.dispatch?.injectSkillsByRoute || {}).filter(
    (entry): entry is [string, readonly string[]] => Array.isArray(entry[1]) && entry[1].length > 0,
  );
  const rawSh = store.health?.selfHeal?.activeSession ?? null;
  const shState = resolveSelfHealState(rawSh);
  const incidentCount = Number(store.health?.selfHeal?.recentIncidentCount) || 0;

  if (policy.loading) {
    return h(
      'Column',
      { grow: 1, minHeight: 0, fillWidth: true, alignItems: 'center', justify: 'center', gap: 10, padding: 24 },
      h('Spinner', { width: 18, height: 18 }),
      tx('正在加载策略与本地技能…', { fontSize: 12, textColor: 'textMuted' }),
    );
  }
  const ctx = resolveModelContext();
  if (policy.error || !ctx) {
    return StateView(
      'alert',
      '无法加载策略配置',
      policy.error || '请确认本地 shipboxd 正在运行。',
      [
        h('PrimaryButton', {
          key: 'retry-policy',
          text: '重试',
          onClick: () => {
            nav.view = 'inbox';
            return openPolicyView();
          },
        }),
      ],
      'danger',
    );
  }

  const { d, base, triage, dispatch, runner, bindings, activeModels } = ctx;
  const agyDiscovery = policy.data?.modelDiscovery?.agy;
  const discoveryPill = runner === 'agy-acp' && agyDiscovery
    ? TonePill(
        agyDiscovery.source === 'fallback'
          ? '兜底列表'
          : `agy ${agyDiscovery.count} 个`,
        agyDiscovery.source === 'fallback' ? 'warning' : 'neutral',
        { dot: agyDiscovery.source === 'fallback', fontSize: 10.5 },
      )
    : null;

  const gridCols = isSplit ? 2 : 1;
  const switches = ([
    ['sw-autonomous', 'autonomousDefault', '自动推进需求明确的改进', '范围不清、涉及业务取舍或不可逆操作时，留给人判断。'],
    ['sw-auto-ship', 'allowAutoShip', '允许自动合入和部署', '项目检查必须通过。额外代码审查发现明确缺陷时暂停，断线时记录原因并继续。'],
    ['sw-bugfix', 'autoRunBugfix', '自动修复明确的 Bug', '在独立工作区里处理有复现线索和验收条件的问题。'],
    ['sw-reply', 'autoReplyNeedsInfo', '允许 AI 直接回复员工', '可解答用法、追问关键信息或提议创建个人应用。创建仍需员工确认。'],
    ['sw-noise', 'autoCloseNoise', '自动关闭无效反馈', 'AI 判定为误触、测试或无需处理时，会直接在反馈箱归档。'],
    ['sw-shot', 'includeScreenshot', '分诊时附带截图', '将反馈里的截图一起交给模型判断。'],
    ['sw-append-rex', 'autoAppendRex', '把相关反馈交给已有 Rex 会话', '同一问题的后续反馈可继续在原会话处理。'],
    ['sw-self-heal', 'selfHealEnabled', '多张工单因同一故障卡住时自动排查', '同一项目至少两单在同一步报同样的错，才请 AI 排查并产生费用。单张可手动发起修复。'],
  ] as const).map(([key, field, title, desc]) => {
    const checked = field === 'selfHealEnabled' ? d.selfHeal?.enabled ?? base.selfHeal.enabled
      : field === 'allowAutoShip' ? dispatch.allowAutoShip : triage[field];
    return GroupedToggle(key, title, desc, checked, value => {
      if (field === 'selfHealEnabled') d.selfHeal = { enabled: Boolean(value) };
      else if (field === 'allowAutoShip') d.dispatch = { ...d.dispatch, allowAutoShip: Boolean(value) };
      else d.triage = { ...d.triage, [field]: Boolean(value) };
      $metrix.invalidate();
    });
  });

  return h(
    'Scroll',
    { grow: 1, minHeight: 0, fillWidth: true },
    h(
      'Column',
      { fillWidth: true, alignItems: 'center', padding: isSplit ? [22, 28, 30, 28] : [14, 14, 22, 14] },
      h(
        'Column',
        { gap: 16, fillWidth: true, maxWidth: 740 },
        h(
          'Row',
          { gap: 12, alignItems: 'center', fillWidth: true },
          h(
            'Column',
            { gap: 2, grow: 1, minWidth: 0 },
            tx('自动化策略与技能配置', { fontSize: 17, fontWeight: 650, textColor: 'text' }),
            tx('设置分诊、修复、交付和故障排查的范围', { fontSize: 11.5, textColor: 'textMuted' }),
          ),
          h('PrimaryButton', {
            key: 'save-policy',
            text: ui.busy === 'save-policy' ? '保存中…' : '保存策略',
            disabled: Boolean(ui.busy),
            onClick: () => savePolicy(),
          }),
        ),
        Card(
          { gap: 12, padding: [15, 16] },
          SectionTitle(
            '调度与模型',
            h(
              'Row',
              { gap: 8, alignItems: 'center' },
              discoveryPill,
              h('Button', {
                key: 'btn-refresh-models',
                text: ui.busy === 'refresh-models' ? '刷新中…' : '刷新模型',
                disabled: Boolean(ui.busy),
                onClick: () => refreshPolicyModels(),
              }),
            ),
          ),
          runner === 'agy-acp' && agyDiscovery?.source === 'fallback' && agyDiscovery.error
            ? NoticeBar('warning', '未能探测本机 agy 可用模型，暂用兜底列表', agyDiscovery.error)
            : null,
          h(
            'Grid',
            { columns: gridCols, gap: 12, fillWidth: true },
            SelectField('调度模式', 'pol-mode', d.mode ?? base.mode, MODE_OPTIONS, v => { d.mode = v; }),
            SelectField('执行 Agent', 'pol-runner', runner, RUNNER_OPTIONS.some(option => option.value === runner) ? RUNNER_OPTIONS : [...RUNNER_OPTIONS, { value: runner, label: runner }], v => {
              const next = String(v);
              policy.modelPicker = null;
              policy.modelSearch = '';
              d.dispatch = { ...d.dispatch, runner: next as AgentRunnerKind };
              const currentEngine = d.triage?.engine ?? base.triage.engine;
              if (currentEngine === 'agy-acp' || currentEngine === 'runner') {
                d.triage = { ...d.triage, engine: next === 'agy-acp' ? 'agy-acp' : 'runner' };
              }
            }),
            SelectField('同时处理的工单上限', 'pol-max-workers', String(dispatch.maxConcurrentWorkers), concurrencyOptions,
              v => { d.dispatch = { ...d.dispatch, maxConcurrentWorkers: Number(v) }; }),
            ModelField(bindings.triage),
          ),
          SubHeading('工单执行模型'),
          h(
            'Grid',
            { columns: gridCols, gap: 12, fillWidth: true },
            ModelField(bindings.workerA),
            ModelField(bindings.workerB),
            ModelField(bindings.economy),
            ModelField(bindings.heavy),
          ),
          SubHeading('审查与排查'),
          h(
            'Grid',
            { columns: gridCols, gap: 12, fillWidth: true },
            ModelField(bindings.review),
            ModelField(bindings.selfHeal),
          ),
        ),
        PricingEditorCard(isSplit, activeModels),
        Card(
          { gap: 0, padding: [12, 16, 4, 16] },
          h('Box', { paddingBottom: 4 }, SectionTitle('自动化开关')),
          ...switches.flatMap((sw, i) => (i < switches.length - 1 ? [sw, Hairline('border/40')] : [sw])),
        ),
        rawSh
          ? Card(
              { gap: 8, padding: [13, 16] },
              SectionTitle(
                '当前排查会话',
                TonePill(
                  shState === 'running' ? '运行中' : shState === 'idle' ? '空闲待看' : shState === 'resolved' ? '已结单' : '已关闭',
                  shState === 'running' ? 'warning' : shState === 'resolved' ? 'success' : 'neutral',
                  { dot: true, fontSize: 10.5 },
                ),
              ),
              h(
                'Row',
                { gap: 8, alignItems: 'center', fillWidth: true },
                tx(`Rex ${shortId(rawSh.blockId, 16)} · 累计简报 ${incidentCount} 份`, {
                  fontSize: 11.5,
                  textColor: 'textMuted',
                  grow: 1,
                  fontFeatures: 'tnum',
                }),
                rawSh.alive
                  ? h('Button', { text: '打开窗口', disabled: Boolean(ui.busy), onClick: () => focusSelfHealRex() })
                  : null,
                h('Button', { text: '清除记录', disabled: Boolean(ui.busy), onClick: () => dismissSelfHeal() }),
              ),
            )
          : null,
        Card(
          { gap: 10, padding: [14, 16] },
          h(
            'Row',
            { gap: 6, alignItems: 'center', fillWidth: true },
            icon('spark', 13, 'textMuted'),
            tx(`已发现本地技能 (${availSkills.length})`, { fontSize: 12, fontWeight: 600, textColor: 'textMuted' }),
          ),
          availSkills.length
            ? h('Row', { gap: 5, wrap: true, fillWidth: true }, ...availSkills.slice(0, 28).map(s => chip(s.name || s.id, { key: 'av-' + s.id })))
            : tx('未扫描到可用技能。', { fontSize: 11.5, textColor: 'textMuted' }),
          routeEntries.length
            ? h(
                'Column',
                { gap: 4, paddingTop: 4, fillWidth: true },
                Hairline('border/40'),
                tx('按路由自动注入规则', { fontSize: 11, fontWeight: 600, textColor: 'textMuted', paddingTop: 4 }),
                ...routeEntries.map(([r, l]) =>
                  tx(`${ROUTE_META[r]?.label || r}：${l.join(', ')}`, {
                    key: 'rs-' + r,
                    fontSize: 11,
                    textColor: 'textMuted',
                    singleLine: false,
                    wrap: true,
                  }),
                ),
              )
            : null,
        ),
      ),
    ),
  );
}
