import { apiJson, errors, openErrors } from './api';
import { ago } from './formatters';
import { Card, Hairline, StateView, h, icon, tx } from './primitives';
import { copyText, showToast } from './state';
import type { VNode } from './types';

type ErrorFamily = typeof errors.items[number];

async function inspect(item: ErrorFamily): Promise<void> {
  errors.expanded = errors.expanded === item.fingerprint ? '' : item.fingerprint;
  $metrix.invalidate();
  if (!errors.expanded || item.detail) return;
  try {
    const { item: detail } = await apiJson<{ item: { message: string; stack: string | null; release: string } }>('/api/errors/' + item.fingerprint);
    item.detail = [detail.message, detail.stack, '版本 ' + detail.release].filter(Boolean).join('\n\n');
  } catch (err) {
    if (errors.expanded === item.fingerprint) errors.expanded = '';
    showToast(err instanceof Error ? err.message : String(err), 'error');
  }
  $metrix.invalidate();
}

async function resolve(item: ErrorFamily): Promise<void> {
  if (errors.busy) return;
  errors.busy = item.fingerprint;
  $metrix.invalidate();
  try {
    await apiJson('/api/errors/' + item.fingerprint + '/resolve', { method: 'POST', body: {} });
    errors.items = errors.items.filter(entry => entry !== item);
    showToast('已处理，再次出现会重新列出', 'success');
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    errors.busy = '';
    $metrix.invalidate();
  }
}

function errorRow(item: ErrorFamily): VNode {
  const expanded = errors.expanded === item.fingerprint;
  const where = item.routes[0] + (item.routes.length > 1 ? ` 等 ${item.routes.length} 处` : '');
  return Card(
    { key: 'error-' + item.fingerprint, padding: 0, gap: 0 },
    h(
      'ButtonBase',
      {
        key: 'inspect-' + item.fingerprint, label: item.title, onClick: () => inspect(item),
        padding: 14, fillWidth: true, radius: 10, hover: { background: 'surfaceHover' },
      },
      h('Column', { fillWidth: true, gap: 8 },
        h('Row', { gap: 8, alignItems: 'center', fillWidth: true },
          tx([item.appId, item.source === 'frontend' ? '页面' : '服务端', where].join('  ·  '), { fontSize: 11.5, textColor: 'textMuted' }),
          h('Spacer'),
          tx([item.count > 1 ? item.count + ' 次' : '', ago(item.lastSeenAt)].filter(Boolean).join('  ·  '), {
            fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0,
          }),
          icon(expanded ? 'x' : 'chevR', 12),
        ),
        tx(item.title, { fillWidth: true, fontSize: 13.5, fontWeight: 550, singleLine: false, wrap: true, lineHeight: 1.45 }),
      ),
    ),
    expanded ? Hairline() : null,
    expanded ? h('Column', { padding: 14, gap: 14, fillWidth: true },
      tx(item.detail || '正在读取原文…', { fillWidth: true, fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.5 }),
      item.detail ? h('Row', { fillWidth: true, alignItems: 'center', gap: 8 },
        h('Button', { text: '复制原文', onClick: () => copyText(item.detail, '报错原文') }),
        h('Spacer'),
        h('PrimaryButton', { key: 'resolve-' + item.fingerprint, text: '已处理', disabled: Boolean(errors.busy), onClick: () => resolve(item) }),
      ) : null,
    ) : null,
  );
}

export function ErrorsView(isSplit: boolean): VNode {
  if (errors.loading) return StateView('refresh', '正在读取报错…', '');
  if (errors.error) return StateView('alert', '报错暂时无法读取', errors.error, [
    h('Button', { text: '重试', onClick: openErrors }),
  ]);
  if (!errors.items.length) return StateView('checkCircle', '没有未处理的报错', '');
  return h('Scroll', { key: 'errors', grow: 1, minHeight: 0, fillWidth: true },
    h('Column', { fillWidth: true, alignItems: 'center', padding: isSplit ? [24, 28] : 14 },
      h('Column', { fillWidth: true, maxWidth: 820, gap: 10 },
        tx('未处理  ·  ' + errors.items.length, { fontSize: 18, fontWeight: 650 }),
        errors.partial ? tx('记录较多，次数只算最近的', { fontSize: 12, textColor: 'textMuted' }) : null,
        ...errors.items.map(errorRow),
      ),
    ),
  );
}
