import { apiJson, observations, openObservations, openWorkOrder } from './api';
import { ago } from './formatters';
import { Card, Hairline, StateView, TonePill, h, icon, tx } from './primitives';
import { copyText, showToast } from './state';
import type { VNode } from './types';

type Observation = typeof observations.items[number];

async function inspect(item: Observation): Promise<void> {
  observations.expanded = observations.expanded === item.id ? '' : item.id;
  $metrix.invalidate();
  if (!observations.expanded || item.message) return;
  try {
    const detail = await apiJson<{ item: Observation }>('/api/observations/' + encodeURIComponent(item.id));
    item.message = detail.item.message;
  } catch (err) {
    if (observations.expanded === item.id) observations.expanded = '';
    showToast(err instanceof Error ? err.message : String(err), 'error');
  }
  $metrix.invalidate();
}

async function review(item: Observation, decision: 'confirm' | 'dismiss'): Promise<void> {
  if (observations.busy) return;
  observations.busy = item.id;
  $metrix.invalidate();
  try {
    await apiJson('/api/observations/' + encodeURIComponent(item.id) + '/review', { method: 'POST', body: { decision } });
    observations.items = observations.items.filter(entry => entry.id !== item.id);
    showToast(decision === 'confirm' ? '已转入反馈，按项目策略处理' : '已忽略这条线索', 'success');
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    observations.busy = '';
    $metrix.invalidate();
  }
}

function observationRow(item: Observation): VNode {
  const expanded = observations.expanded === item.id;
  const disabled = Boolean(observations.busy);
  const progress = item.status === 'in_progress' ? '处理中' : item.status === 'needs_info' ? '等补充' : '';
  return Card(
    { key: 'observation-' + item.id, padding: 0, gap: 0 },
    h(
      'ButtonBase',
      {
        key: 'inspect-' + item.id, label: item.title, onClick: () => inspect(item),
        padding: 14, fillWidth: true, radius: 10, hover: { background: 'surfaceHover' },
      },
      h('Column', { fillWidth: true, gap: 8 },
        h('Row', { gap: 8, alignItems: 'center', fillWidth: true },
          TonePill(item.source === 'external' ? '外部助手' : '站内助手'),
          tx([progress, item.appId, item.route].filter(Boolean).join('  ·  '), { fontSize: 11.5, textColor: 'textMuted' }),
          h('Spacer'),
          tx(ago(item.createdAt), { fontSize: 11.5, textColor: 'textMuted' }),
          icon(expanded ? 'x' : 'chevR', 12),
        ),
        tx(item.title, { fillWidth: true, fontSize: 13.5, fontWeight: 550, singleLine: false, wrap: true, lineHeight: 1.45 }),
      ),
    ),
    expanded ? Hairline() : null,
    expanded ? h('Column', { padding: 14, gap: 14, fillWidth: true },
      tx(item.message || '正在读取原文…', { fillWidth: true, fontSize: 13, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.5 }),
      item.message ? h('Row', { fillWidth: true, alignItems: 'center', gap: 8, wrap: true },
        h('Button', { text: '复制原文', onClick: () => copyText(item.message, '线索原文') }),
        item.workOrderId ? h('Button', {
          key: 'history-' + item.id, text: '查看原工单', onClick: () => openWorkOrder(item.workOrderId, false, 'all'),
        }) : null,
        h('Spacer'),
        h('Button', { key: 'dismiss-' + item.id, text: progress ? '关闭反馈' : '忽略', disabled, onClick: () => review(item, 'dismiss') }),
        h('PrimaryButton', { key: 'confirm-' + item.id, text: progress ? '核实并保留进度' : '已核实，转入反馈', disabled, onClick: () => review(item, 'confirm') }),
      ) : null,
    ) : null,
  );
}

export function ObservationsView(isSplit: boolean): VNode {
  if (observations.loading) return StateView('refresh', '正在读取助手线索…', '');
  if (observations.error) return StateView('alert', '线索暂时无法读取', observations.error, [
    h('Button', { text: '重试', onClick: openObservations }),
  ]);
  if (!observations.items.length) return StateView('checkCircle', '没有待核实的线索', '助手主动发现的问题会出现在这里。');
  return h('Scroll', { key: 'observations', grow: 1, minHeight: 0, fillWidth: true },
    h('Column', { fillWidth: true, alignItems: 'center', padding: isSplit ? [24, 28] : 14 },
      h('Column', { fillWidth: true, maxWidth: 820, gap: 10 },
        tx('待核实  ·  ' + observations.items.length, { fontSize: 18, fontWeight: 650 }),
        tx('展开查看原文。转入反馈后，项目可能自动开始修复。', {
          fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true,
        }),
        ...observations.items.map(observationRow),
      ),
    ),
  );
}
