import { SPIN } from './constants';
import type { VNode, VNodeChild, VNodeProps } from './types';

function cleanProps(raw: VNodeProps | null | undefined): VNodeProps {
  if (!raw) return {};
  const out: VNodeProps = {};
  for (const k of Object.keys(raw)) {
    if (k !== 'key' && raw[k] !== undefined && raw[k] !== null) out[k] = raw[k];
  }
  return out;
}

export function h(
  type: string,
  props?: VNodeProps | null,
  ...children: Array<VNodeChild | readonly VNodeChild[]>
): VNode {
  const flat: Array<VNode | string> = [];
  for (const child of children) {
    if (Array.isArray(child)) {
      for (const nested of child) {
        if (nested !== null && nested !== undefined && nested !== false) flat.push(nested);
      }
    } else if (child !== null && child !== undefined && child !== false) {
      flat.push(child as VNode | string);
    }
  }
  const hasKey = props && props.key !== undefined && props.key !== null;
  return {
    type,
    ...(hasKey ? { key: String(props.key) } : {}),
    props: cleanProps(props),
    children: flat,
  };
}

export function tx(value: unknown, props?: VNodeProps | null): VNode {
  return h('Text', { singleLine: true, ellipsis: '…', minWidth: 0, ...props }, String(value));
}

export function Hairline(bg = 'border/60'): VNode {
  return h('Box', { height: 1, fillWidth: true, background: bg, shrink: 0 });
}

export function VHairline(height = 14, bg = 'border/65'): VNode {
  return h('Box', { width: 1, height, background: bg, shrink: 0 });
}

export function statusDot(color: string, size = 6): VNode {
  return h('Box', { width: size, height: size, radius: size / 2, background: color, shrink: 0 });
}

export function Card(props: VNodeProps | null | undefined, ...children: VNodeChild[]): VNode {
  return h(
    'Column',
    { gap: 10, padding: 14, radius: 11, background: 'surface', border: [1, 'border/60'], fillWidth: true, ...props },
    ...children,
  );
}

export function chip(label: unknown, extra: VNodeProps | null = null): VNode {
  return h(
    'Box',
    { padding: [2, 7], radius: 5, background: 'surfaceHover', shrink: 0, ...extra },
    tx(String(label), { fontSize: 11, fontWeight: 500, textColor: 'textMuted' }),
  );
}

/**
 * Quiet status label: neutral capsule, muted text, tone carried only by a small dot
 * (danger also tints the text). One signal per status, per DESIGN.md.
 */
export function TonePill(
  label: string,
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral',
  opts: { readonly dot?: boolean; readonly key?: string; readonly fontSize?: number; readonly tooltip?: string } = {},
): VNode {
  const showDot = opts.dot || tone !== 'neutral';
  return h(
    'Row',
    {
      ...(opts.key ? { key: opts.key } : {}),
      ...(opts.tooltip ? { tooltip: opts.tooltip } : {}),
      gap: 5,
      padding: [2, 7],
      radius: 99,
      background: 'surfaceHover/80',
      alignItems: 'center',
      shrink: 0,
    },
    showDot ? statusDot(tone === 'neutral' ? 'textMuted' : tone, 5) : null,
    tx(label, {
      fontSize: opts.fontSize ?? 11,
      fontWeight: 500,
      textColor: tone === 'danger' ? 'danger' : 'textMuted',
      fontFeatures: 'tnum',
    }),
  );
}

/**
 * macOS-style inset group: small muted header above a rounded surface box.
 * Use for every top-level section of a detail page instead of ad-hoc cards.
 */
export function Group(
  props: VNodeProps & { readonly title?: string; readonly right?: VNodeChild },
  ...children: VNodeChild[]
): VNode {
  const { title, right, key, ...boxProps } = props;
  return h(
    'Column',
    { ...(key ? { key: String(key) } : {}), gap: 6, fillWidth: true },
    title || right
      ? h(
          'Row',
          { gap: 8, alignItems: 'center', fillWidth: true, padding: [0, 4] },
          title ? tx(title, { fontSize: 11.5, fontWeight: 600, textColor: 'textMuted' }) : null,
          h('Spacer'),
          right ?? null,
        )
      : null,
    h(
      'Column',
      { gap: 8, padding: [12, 14], radius: 10, background: 'surface', border: [1, 'border/55'], fillWidth: true, ...boxProps },
      ...children,
    ),
  );
}

export function SectionTitle(label: string, right?: VNodeChild): VNode {
  return h(
    'Row',
    { gap: 8, alignItems: 'center', fillWidth: true },
    tx(label, { fontSize: 12, fontWeight: 600, textColor: 'textMuted' }),
    h('Spacer'),
    right ?? null,
  );
}

export function MetricTile(
  label: string,
  value: string,
  sub?: string,
  opts: { readonly key?: string; readonly subTone?: string; readonly valueTone?: string; readonly tooltip?: string; readonly large?: boolean } = {},
): VNode {
  return h(
    'Column',
    {
      ...(opts.key ? { key: opts.key } : {}),
      ...(opts.tooltip ? { tooltip: opts.tooltip } : {}),
      gap: opts.large ? 5 : 3,
      padding: opts.large ? [14, 16] : [11, 14],
      radius: 11,
      background: 'surface',
      border: [1, 'border/60'],
      minWidth: 0,
      fillWidth: true,
    },
    tx(label, { fontSize: 11, fontWeight: 500, textColor: 'textMuted' }),
    tx(value, {
      fontSize: opts.large ? 24 : 18,
      fontWeight: 650,
      textColor: opts.valueTone || 'text',
      fontFeatures: 'tnum',
      letterSpacing: -0.3,
    }),
    sub ? tx(sub, { fontSize: 11, textColor: opts.subTone || 'textMuted', fontFeatures: 'tnum' }) : null,
  );
}

export function svgWrap(inner: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

export const INBOX_SVG = svgWrap(
  '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
);

export const ICONS = {
  inbox: INBOX_SVG,
  sync: svgWrap('<path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 22v-6h6"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/>'),
  refresh: svgWrap('<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>'),
  settings: svgWrap('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  back: svgWrap('<path d="m15 18-6-6 6-6"/>'),
  image: svgWrap('<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>'),
  alert: svgWrap('<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'),
  spark: svgWrap('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/>'),
  terminal: svgWrap('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
  copy: svgWrap('<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  chevL: svgWrap('<path d="m15 18-6-6 6-6"/>'),
  chevR: svgWrap('<path d="m9 18 6-6-6-6"/>'),
  clock: svgWrap('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
  repeat: svgWrap('<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>'),
  check: svgWrap('<polyline points="20 6 9 17 4 12"/>'),
  chart: svgWrap('<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>'),
  message: svgWrap('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
  more: svgWrap('<circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/>'),
  x: svgWrap('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
  checkCircle: svgWrap('<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>'),
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 14, color = 'textMuted', extra: VNodeProps | null = null): VNode {
  return h('Icon', { svg: ICONS[name], width: size, height: size, fontSize: size, textColor: color, shrink: 0, ...extra });
}

export interface ToolbarBtnOptions {
  readonly disabled?: boolean;
  readonly active?: boolean;
  readonly emphasized?: boolean;
  readonly spin?: boolean;
  readonly tooltip?: string;
}

export function toolbarBtn(
  id: string,
  label: string,
  glyph: IconName,
  onClick: () => unknown,
  { disabled = false, active = false, emphasized = false, spin = false, tooltip = label }: ToolbarBtnOptions = {},
): VNode {
  const glyphNode = icon(glyph, 14, active ? 'text' : emphasized ? 'text' : 'textMuted', spin ? { keyframes: SPIN } : null);
  return h(
    'ButtonBase',
    {
      key: id,
      label: label || tooltip || id,
      tooltip,
      height: 28,
      ...(label ? { padding: [0, 10] } : { width: 28 }),
      radius: 7,
      alignItems: 'center',
      justify: 'center',
      shrink: 0,
      background: active || emphasized ? 'surfaceHover' : 'transparent',
      ...(active || emphasized ? { border: [1, 'border/70'] } : {}),
      textColor: active ? 'text' : 'textMuted',
      ...(disabled
        ? { disabled: true, opacity: 0.38 }
        : {
            cursor: 'pointer',
            hover: { background: 'surfaceHover', textColor: 'text' },
            pressed: { background: 'surfacePressed', textColor: 'text' },
            onClick,
          }),
    },
    label
      ? h('Row', { gap: 5, alignItems: 'center' }, glyphNode, tx(label, { fontSize: 12, fontWeight: active ? 600 : 500, textColor: active ? 'text' : 'textMuted' }))
      : glyphNode,
  );
}

export function NavTab(id: string, label: string, active: boolean, onClick: () => unknown, badge?: string): VNode {
  return h(
    'ButtonBase',
    {
      key: id,
      label,
      height: 28,
      padding: [0, 11],
      radius: 7,
      alignItems: 'center',
      justify: 'center',
      shrink: 0,
      cursor: 'pointer',
      background: active ? 'surfaceHover' : 'transparent',
      ...(active ? { border: [1, 'border/70'] } : {}),
      hover: { background: 'surfaceHover' },
      pressed: { background: 'surfacePressed' },
      onClick,
    },
    h(
      'Row',
      { gap: 5, alignItems: 'center' },
      tx(label, { fontSize: 12.5, fontWeight: active ? 600 : 500, textColor: active ? 'text' : 'textMuted' }),
      badge ? tx(badge, { fontSize: 10.5, fontWeight: 600, textColor: active ? 'accent' : 'textMuted', fontFeatures: 'tnum' }) : null,
    ),
  );
}

export function StateView(glyph: IconName, title: string, desc: string, actions: readonly VNode[] = [], tone = 'textMuted'): VNode {
  return h(
    'Column',
    { grow: 1, minHeight: 0, fillWidth: true, alignItems: 'center', justify: 'center', gap: 8, padding: 24 },
    h('Box', { width: 42, height: 42, radius: 21, background: 'surfaceHover', alignItems: 'center', justify: 'center' }, icon(glyph, 19, tone)),
    tx(title, { fontSize: 13.5, fontWeight: 600, singleLine: false, wrap: true, textAlign: 'center' }),
    desc ? tx(desc, { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true, textAlign: 'center', lineHeight: 1.45 }) : null,
    actions.length ? h('Row', { gap: 8, paddingTop: 6 }, ...actions) : null,
  );
}

export function NoticeBar(tone: string, message: string, detail = '', action?: VNode | null): VNode {
  return h(
    'Row',
    { gap: 10, padding: [9, 12], radius: 9, background: 'surface', border: [1, 'border/60'], alignItems: 'center', fillWidth: true },
    icon('alert', 14, tone === 'neutral' ? 'textMuted' : tone),
    h(
      'Column',
      { gap: 2, grow: 1, minWidth: 0 },
      tx(message, { fontSize: 12, fontWeight: 500, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.45 }),
      detail ? tx(detail, { fontSize: 11, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.35 }) : null,
    ),
    action ?? null,
  );
}
