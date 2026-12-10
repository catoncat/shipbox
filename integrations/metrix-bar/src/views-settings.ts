import { dismissSelfHeal, focusSelfHealRex, openPolicyView, savePolicy } from './actions';
import { CONCURRENCY_PRESETS, DEFAULT_MODELS, MODE_OPTIONS, ROUTE_META } from './constants';
import { resolveSelfHealState, shortId } from './formatters';
import { Card, Hairline, SectionTitle, StateView, TonePill, chip, h, icon, tx } from './primitives';
import { nav, policy, store, ui } from './state';
import type { VNode } from './types';

function modelOptions(current: string): Array<{ readonly value: string; readonly label: string }> {
  const list =
    Array.isArray(policy.data?.availableModels) && policy.data.availableModels.length
      ? [...policy.data.availableModels]
      : [...DEFAULT_MODELS];
  if (current && !list.includes(current)) list.unshift(current);
  return list.map(m => ({ value: m, label: m }));
}

export function concurrencyOptions(current: string): Array<{ readonly value: string; readonly label: string }> {
  const presets = [...CONCURRENCY_PRESETS];
  const curNum = Math.trunc(Number(current) || 5);
  if (curNum >= 1 && curNum <= 10 && !presets.includes(curNum)) presets.push(curNum);
  presets.sort((a, b) => a - b);
  return presets.map(n => ({
    value: String(n),
    label: n === 1 ? '1（串行排队）' : n === 5 ? '5（默认推荐）' : `${n} 个并发`,
  }));
}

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
      onChange: (v: unknown) => onChange(String(v)),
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

export function PolicyView(isSplit = true): VNode {
  const availSkills = Array.isArray(policy.data?.availableSkills) ? policy.data.availableSkills : [];
  const routeEntries = Object.entries(policy.data?.resolved?.dispatch?.injectSkillsByRoute || {}).filter(
    (entry): entry is [string, readonly string[]] => Array.isArray(entry[1]) && entry[1].length > 0,
  );
  const d = policy.draft;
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
  if (policy.error || !d) {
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

  const switches = [
    GroupedToggle('sw-autonomous', '全权限自动推进', '默认自动推进 Bug 修复与 UI/交互优化，仅在策略冲突或不可逆操作时停在需人工处理。', d.autonomousDefault, v => {
      d.autonomousDefault = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-auto-ship', '允许直接合入主分支并部署', '按项目 AGENTS.md 闭环提交、合并 main、部署并自动清理临时 worktree。', d.allowAutoShip, v => {
      d.allowAutoShip = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-bugfix', '确定性 Bug 自动无头跑 worktree', '高置信度 Track A 缺陷自动拉起隔离 worktree 执行无头 ACP 修复。', d.autoRunBugfix, v => {
      d.autoRunBugfix = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-reply', '自动向用户发澄清追问', '缺少关键事实信息时，直接发送 AI 起草的追问并等待用户回复。', d.autoReplyNeedsInfo, v => {
      d.autoReplyNeedsInfo = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-noise', '噪音自动关闭云端单', '判定为误触、测试或无效反馈时自动标为 wontfix 并归档。', d.autoCloseNoise, v => {
      d.autoCloseNoise = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-shot', '分诊时附带截图', '将用户上传的截图传给多模态分诊模型以提升 UI 问题识别准确率。', d.includeScreenshot, v => {
      d.includeScreenshot = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-append-rex', '自动追加到相关 Rex 活对话', '默认关闭：每条反馈走独立 worktree 或独立窗口，避免上下文与费用混算。', d.autoAppendRex, v => {
      d.autoAppendRex = Boolean(v);
      $metrix.invalidate();
    }),
    GroupedToggle('sw-self-heal', '异常时自动拉起自愈 Agent', '默认关闭：关闭后仍记录事故诊断简报，可在报错工单里手动点「发起自愈」。', d.selfHealEnabled, v => {
      d.selfHealEnabled = Boolean(v);
      $metrix.invalidate();
    }),
  ];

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
            tx('配置分诊与修复模型、并发槽位、自动合入部署及异常自愈策略', { fontSize: 11.5, textColor: 'textMuted' }),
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
          SectionTitle('调度与模型'),
          h(
            'Grid',
            { columns: isSplit ? 2 : 1, gap: 12, fillWidth: true },
            SelectField('调度模式', 'pol-mode', d.mode, MODE_OPTIONS, v => {
              d.mode = v;
              $metrix.invalidate();
            }),
            SelectField('最大并发无头 Worker', 'pol-max-workers', d.maxConcurrentWorkers, concurrencyOptions(d.maxConcurrentWorkers), v => {
              d.maxConcurrentWorkers = v;
              $metrix.invalidate();
            }),
            SelectField('廉价分诊模型 (Triage)', 'pol-triage-model', d.triageModel, modelOptions(d.triageModel), v => {
              d.triageModel = v;
              $metrix.invalidate();
            }),
            SelectField('Track A 修复模型 (Bug Fix)', 'pol-worker-a', d.workerModelA, modelOptions(d.workerModelA), v => {
              d.workerModelA = v;
              $metrix.invalidate();
            }),
          ),
          SelectField('Track B 修复模型 (Feature / UI)', 'pol-worker-b', d.workerModelB, modelOptions(d.workerModelB), v => {
            d.workerModelB = v;
            $metrix.invalidate();
          }),
        ),
        Card(
          { gap: 0, padding: [12, 16, 4, 16] },
          h('Box', { paddingBottom: 4 }, SectionTitle('自动化开关')),
          ...switches.flatMap((sw, i) => (i < switches.length - 1 ? [sw, Hairline('border/40')] : [sw])),
        ),
        rawSh
          ? Card(
              { gap: 8, padding: [13, 16] },
              SectionTitle(
                '当前自愈会话记录',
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
