import type {
  ElementAnchor,
  FeedbackAnnotation,
  FeedbackViewport,
} from '../../core/src/types.ts';

const MAX_ANCHORS = 8;
const IGNORED_TAGS = new Set(['html', 'body', 'script', 'style', 'noscript', 'meta', 'link', 'head']);
const SVG_INNER_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'g', 'use', 'defs']);
const PROMOTE_INLINE_TAGS = new Set(['svg', 'span', 'strong', 'em', 'b', 'i']);
export const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [role="row"], td, th, li';
export const SNAP_TARGET_SELECTOR =
  'button, a[href], input, select, textarea, label, [role="menuitem"], [role="option"], [role="tab"], [role="button"], [role="switch"], [role="checkbox"], [data-testid], td, th, tr, li, article, section';
const HEADING_SELECTOR = 'h1, h2, h3, h4, [role="heading"]';
const VALID_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,36}$/;
const HASHY_TOKEN_RE = /^(x[a-z0-9]{5,}|css-[a-z0-9]+|sc-[a-zA-Z0-9]+|[a-f0-9]{8,})$/;

function clampCoord(value: number, max: number): number {
  return Math.max(0, Math.min(max - 1, Math.round(value)));
}

function buildSamplePoints(
  annotation: FeedbackAnnotation,
  viewport: FeedbackViewport,
): Array<[number, number]> {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const points: Array<[number, number]> = [];

  if (annotation.kind === 'box') {
    const x0 = annotation.x * vw;
    const y0 = annotation.y * vh;
    const bw = annotation.w * vw;
    const bh = annotation.h * vh;
    for (const fy of [0.2, 0.5, 0.8]) {
      for (const fx of [0.2, 0.5, 0.8]) {
        points.push([clampCoord(x0 + bw * fx, vw), clampCoord(y0 + bh * fy, vh)]);
      }
    }
    return points;
  }

  const cx = annotation.x * vw;
  const cy = annotation.y * vh;
  const offsets: Array<[number, number]> = [
    [0, 0],
    [-12, 0],
    [12, 0],
    [0, -12],
    [0, 12],
    [-10, -10],
    [10, -10],
    [-10, 10],
    [10, 10],
  ];
  for (const [dx, dy] of offsets) {
    points.push([clampCoord(cx + dx, vw), clampCoord(cy + dy, vh)]);
  }
  return points;
}

function normalizeText(raw: string, maxLen: number): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isReadableClass(cls: string): boolean {
  if (!cls || cls.length > 28) return false;
  if (/[[\]:/\\!@%]/.test(cls)) return false;
  if (HASHY_TOKEN_RE.test(cls)) return false;
  return /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(cls);
}

function segmentSelector(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const testId = el.getAttribute('data-testid');
  if (testId && testId.length <= 64) {
    return `[data-testid="${escapeAttrValue(testId)}"]`;
  }
  if (el.id && VALID_ID_RE.test(el.id) && !HASHY_TOKEN_RE.test(el.id)) {
    return `#${el.id}`;
  }
  const nameAttr = el.getAttribute('name');
  if (nameAttr && nameAttr.length <= 48 && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
    return `${tag}[name="${escapeAttrValue(nameAttr)}"]`;
  }
  const classes = typeof el.className === 'string'
    ? el.className.split(/\s+/).filter(isReadableClass).slice(0, 2)
    : [];
  if (classes.length > 0) {
    return `${tag}.${classes.join('.')}`;
  }
  const role = el.getAttribute('role');
  if (role && role.length <= 32) {
    return `${tag}[role="${escapeAttrValue(role)}"]`;
  }
  return tag;
}

function buildCssSelector(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 3; depth += 1) {
    const tag = cur.tagName.toLowerCase();
    if (IGNORED_TAGS.has(tag)) break;
    const seg = segmentSelector(cur);
    parts.unshift(seg);
    if (seg.startsWith('#') || seg.startsWith('[data-testid=')) break;
    cur = cur.parentElement;
  }
  return parts.join(' > ').slice(0, 200) || el.tagName.toLowerCase();
}

function extractVisibleText(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return normalizeText(placeholder, 120);
    const aria = el.getAttribute('aria-label');
    if (aria) return normalizeText(aria, 120);
    if (el.id) {
      const label = document.querySelector(`label[for="${escapeAttrValue(el.id)}"]`);
      if (label?.textContent) return normalizeText(label.textContent, 120);
    }
    return '';
  }
  if (tag === 'img') {
    return normalizeText(el.getAttribute('alt') ?? '', 120);
  }
  const raw = el instanceof HTMLElement ? el.innerText || el.textContent || '' : el.textContent || '';
  return normalizeText(raw, 120);
}

function findNearestHeading(el: Element): string | undefined {
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 6; depth += 1) {
    if (typeof cur.matches === 'function' && cur.matches(HEADING_SELECTOR)) {
      const text = normalizeText(cur.textContent ?? '', 120);
      if (text) return text;
    }
    let prev: Element | null = cur.previousElementSibling;
    for (let steps = 0; prev && steps < 4; steps += 1) {
      if (typeof prev.matches === 'function' && prev.matches(HEADING_SELECTOR)) {
        const text = normalizeText(prev.textContent ?? '', 120);
        if (text) return text;
      }
      const nested = typeof prev.querySelector === 'function' ? prev.querySelector(HEADING_SELECTOR) : null;
      if (nested) {
        const text = normalizeText(nested.textContent ?? '', 120);
        if (text) return text;
      }
      prev = prev.previousElementSibling;
    }
    const parent: Element | null = cur.parentElement;
    if (!parent || IGNORED_TAGS.has(parent.tagName.toLowerCase())) break;
    const directHeading = typeof parent.querySelector === 'function' ? parent.querySelector(`:scope > ${HEADING_SELECTOR}`) : null;
    if (directHeading && directHeading !== el) {
      const text = normalizeText(directHeading.textContent ?? '', 120);
      if (text) return text;
    }
    cur = parent;
  }
  return undefined;
}

function resolveCandidate(raw: Element, viewportArea: number): Element | null {
  if (raw.closest('[data-shipbox-root="true"]')) return null;
  const tag = raw.tagName.toLowerCase();
  if (IGNORED_TAGS.has(tag)) return null;

  let target: Element = raw;
  if (SVG_INNER_TAGS.has(tag) || PROMOTE_INLINE_TAGS.has(tag)) {
    const promoted = raw.closest(INTERACTIVE_SELECTOR);
    if (promoted && !promoted.closest('[data-shipbox-root="true"]')) {
      const rect = promoted.getBoundingClientRect();
      if (rect.width * rect.height < viewportArea * 0.8) {
        target = promoted;
      }
    } else if (SVG_INNER_TAGS.has(tag)) {
      const svgParent = raw.closest('svg');
      if (svgParent) target = svgParent;
    }
  }

  const rect = target.getBoundingClientRect();
  return rect.width * rect.height > viewportArea * 0.85 ? null : target;
}

export function buildElementAnchor(candidate: Element): ElementAnchor | null {
  const tag = candidate.tagName.toLowerCase();
  if (IGNORED_TAGS.has(tag)) return null;
  const text = extractVisibleText(candidate);
  const ariaLabel = normalizeText(candidate.getAttribute('aria-label') ?? '', 120) || undefined;
  const selector = buildCssSelector(candidate);
  const isInteractive = typeof candidate.matches === 'function' && candidate.matches(INTERACTIVE_SELECTOR);
  if (!text && !ariaLabel && !isInteractive) return null;
  const heading = findNearestHeading(candidate);
  return {
    tag,
    text,
    selector,
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(heading ? { heading } : {}),
  };
}

export function extractAnchorsForAnnotation(
  annotation: FeedbackAnnotation | undefined,
  viewport: FeedbackViewport,
  hideOverlayDuringProbe?: () => () => void,
): ElementAnchor[] {
  if (!annotation || typeof document === 'undefined' || typeof document.elementsFromPoint !== 'function') {
    return [];
  }

  const restore = hideOverlayDuringProbe?.();
  try {
    const points = buildSamplePoints(annotation, viewport);
    const viewportArea = Math.max(1, viewport.width * viewport.height);
    const seenElements = new Set<Element>();
    const seenKeys = new Set<string>();
    const anchors: ElementAnchor[] = [];

    for (const [px, py] of points) {
      if (anchors.length >= MAX_ANCHORS) break;
      const hits = document.elementsFromPoint(px, py);
      let pickedForPoint = 0;

      for (const hit of hits) {
        if (anchors.length >= MAX_ANCHORS || pickedForPoint >= 2) break;
        const candidate = resolveCandidate(hit, viewportArea);
        if (!candidate || seenElements.has(candidate)) continue;

        const anchor = buildElementAnchor(candidate);
        if (!anchor) continue;

        const key = `${anchor.selector}|${anchor.text}|${anchor.ariaLabel ?? ''}`;
        seenElements.add(candidate);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        anchors.push(anchor);
        pickedForPoint += 1;
      }
    }

    return anchors;
  } catch {
    return [];
  } finally {
    restore?.();
  }
}
