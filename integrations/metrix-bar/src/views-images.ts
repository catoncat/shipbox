import { FLYOUT_H, FLYOUT_W } from './constants';
import { formatCost, shortId } from './formatters';
import { Card, TonePill, h, icon, toolbarBtn, tx } from './primitives';
import { resolveAssetUrl, ui, type UiState } from './state';
import type { BarEnv, ScreenshotItem, VNode, WorkOrderFields } from './types';

export function ImagePreview(image: NonNullable<UiState['preview']>, viewport?: BarEnv['viewport']): VNode {
  const width = (viewport?.width || FLYOUT_W) - 68;
  const height = (viewport?.height || FLYOUT_H) - 124;
  const close = () => { ui.preview = null; $metrix.invalidate(); };
  const { src, label, actualSize } = image;
  return h('Modal', { open: true, key: 'image-preview', onDismiss: close },
    h('Column', { width, gap: 10, shortcuts: { Escape: close } },
      h('Row', { gap: 10, alignItems: 'center', fillWidth: true },
        tx(label, { fontWeight: 600, grow: 1 }),
        image.width && image.height ? h('Button', {
          key: 'image-scale', text: actualSize ? '适应窗口' : '原始大小',
          onClick: () => { image.actualSize = !actualSize; $metrix.invalidate(); },
        }) : null,
        h('Button', { key: 'image-close', text: '关闭', onClick: close }),
      ),
      actualSize
        ? h('ScrollBoth', { width, height }, h('Image', { src, width: image.width, height: image.height, fit: 'contain' }))
        : h('Image', { src, width, height, fit: 'contain' }),
    ),
  );
}

export function ImageTile(key: string, shot: ScreenshotItem, tileHeight: number, width?: number, height?: number): VNode | null {
  const src = resolveAssetUrl(shot.url);
  if (!src) return null;
  const label = width && height ? `${width < height ? '手机' : '电脑'} · ${width}x${height}` : shot.label || '截图';
  return h('ButtonBase', {
    key, label: '查看大图 · ' + label, tooltip: label, cursor: 'pointer', padding: 5,
    fillWidth: true, minWidth: 0, radius: 8, background: 'background', hover: { background: 'surfaceHover' },
    onClick: () => { ui.preview = { src, label, width, height }; $metrix.invalidate(); },
  }, h('Column', { gap: 5, fillWidth: true },
    h('Image', { key: key + src, src, height: tileHeight, fillWidth: true, fit: 'contain', radius: 6 }),
    h('Row', { gap: 5, alignItems: 'center', fillWidth: true, padding: [2, 3] },
      tx(label, { fontSize: 11, textColor: 'textMuted', grow: 1 }),
      tx('查看大图', { fontSize: 11, textColor: 'accent', shrink: 0 }),
    ),
  ));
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
  const idx = Math.min(ui.shotIdx, shots.length - 1);
  const cur = shots[idx]!;
  const step = (n: number) => { ui.shotIdx = (idx + n + shots.length) % shots.length; $metrix.invalidate(); };
  return Card({ key: 'shot-card', padding: 12, gap: 9 },
    shots.length > 1 ? h('Row', { gap: 6, alignItems: 'center', fillWidth: true },
      icon('image', 13, 'textMuted'),
      tx(`反馈图片 ${idx + 1}/${shots.length}`, { fontSize: 12, fontWeight: 600, grow: 1 }),
      toolbarBtn('shot-prev', '', 'chevL', () => step(-1), { tooltip: '上一张截图' }),
      toolbarBtn('shot-next', '', 'chevR', () => step(1), { tooltip: '下一张截图' }),
    ) : null,
    ImageTile('shot-' + idx, { ...cur, label: [normalizeScreenshotLabel(cur.label), cur.route].filter(Boolean).join(' · ') }, isSplit ? 330 : 210),
    cur.note ? tx('标注：' + cur.note, { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true }) : null,
  );
}

export function ProofCard(wo: WorkOrderFields, shots: readonly ScreenshotItem[], isSplit: boolean): VNode | null {
  const proof = wo.proof;
  if (!proof && !shots.length) return null;
  const passed = proof?.outcome === 'passed';
  const failed = proof?.outcome === 'failed_dom' || proof?.outcome === 'failed_visual';
  const meta = [
    proof?.commitSha ? `验图版本 ${shortId(proof.commitSha, 8)}` : '验图版本未记录',
    proof?.costCny ? `验图 ${formatCost(proof.costCny)}` : '',
  ].filter(Boolean).join(' · ');
  const pair = isSplit && shots.length === 2;
  return Card({ key: 'proof-card', padding: 12, gap: 9 },
    h('Row', { gap: 8, alignItems: 'center', fillWidth: true, wrap: true },
      tx(shots.length ? '验收截图' : '页面验收', { fontSize: 13, fontWeight: 600, shrink: 0 }),
      TonePill(passed ? '验图通过' : failed ? '验图未通过' : '待复核', passed ? 'success' : failed ? 'danger' : 'warning'),
      h('Spacer'),
      tx(meta, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', tooltip: [proof?.role, proof?.route, meta].filter(Boolean).join(' · ') }),
    ),
    shots.length ? h(pair ? 'Row' : 'Column', { gap: 8, fillWidth: true },
      ...shots.map((shot, i) => {
        const viewport = proof?.screenshots?.[i]?.viewport;
        const [w, hgt] = viewport?.split('x').map(Number) ?? [];
        return h('Column', { key: 'proof-shot-' + i, fillWidth: !pair, minWidth: 0,
          ...(pair ? { basis: '0%', grow: w && hgt ? w / hgt : 1 } : {}) },
          ImageTile('proof-open-' + i, shot, isSplit ? 264 : 192, w, hgt),
        );
      }),
    ) : null,
    proof?.reason ? tx(proof.reason, {
      fontSize: 12, textColor: failed ? 'danger' : 'textMuted', singleLine: false, wrap: true, lineHeight: 1.45,
    }) : null,
  );
}
