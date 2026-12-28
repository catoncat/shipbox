/**
 * Curated visual CSS longhand properties for `modern-screenshot` (`includeStyleProperties`).
 *
 * By default (`includeStyleProperties: null`), `modern-screenshot` reads every entry of
 * `window.getComputedStyle(el)` (~410 browser properties plus every `--*` CSS custom property
 * inherited from `:root`, often 500+ reads × 3 for `el`, `::before`, `::after`) and serializes
 * custom properties onto inline `style="..."` inside the `<foreignObject>` SVG.
 *
 * Because computed style values already have all `var(--*)` references resolved by the browser,
 * restricting diffing to supported visual longhands eliminates ~80% of C++ style reads and keeps
 * `--*` custom variables out of the serialized SVG XML.
 */
const VISUAL_STYLE_CANDIDATES: readonly string[] = [
  // Box model & positioning
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'float', 'clear',
  'box-sizing', 'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height', 'aspect-ratio',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'overflow-x', 'overflow-y', 'scrollbar-width', 'visibility', 'opacity', 'clip-path',

  // Flexbox & CSS Grid
  'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'order',
  'grid-template-columns', 'grid-template-rows', 'grid-template-areas',
  'grid-auto-flow', 'grid-auto-columns', 'grid-auto-rows',
  'grid-column-start', 'grid-column-end', 'grid-row-start', 'grid-row-end',
  'align-items', 'align-self', 'align-content',
  'justify-items', 'justify-self', 'justify-content',
  'row-gap', 'column-gap',

  // Backgrounds, borders, outlines & visual effects
  'background-color', 'background-image', 'background-position', 'background-position-x', 'background-position-y',
  'background-size', 'background-repeat', 'background-origin', 'background-clip',
  'border-top-width', 'border-top-style', 'border-top-color',
  'border-right-width', 'border-right-style', 'border-right-color',
  'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
  'border-left-width', 'border-left-style', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius',
  'border-bottom-right-radius', 'border-bottom-left-radius',
  'border-collapse', '-webkit-border-horizontal-spacing', '-webkit-border-vertical-spacing', 'table-layout',
  'outline-width', 'outline-style', 'outline-color', 'outline-offset',
  'box-shadow', 'filter', 'backdrop-filter', '-webkit-backdrop-filter', 'mix-blend-mode',
  'mask-image', 'mask-clip', 'mask-composite', 'mask-mode', 'mask-origin',
  'mask-position', 'mask-repeat', 'mask-size', 'mask-type', 'appearance',
  'transform', 'transform-origin', 'translate', 'rotate', 'scale', 'zoom',

  // Typography & content flow
  'color', '-webkit-text-fill-color', 'font-family', 'font-size', 'font-weight', 'font-style',
  'font-variant-numeric', 'font-kerning', 'line-height', 'letter-spacing',
  'text-align', 'text-indent', 'text-transform', 'text-overflow',
  'text-decoration-line', 'text-decoration-style', 'text-decoration-color', 'text-shadow',
  'white-space', 'white-space-collapse', 'text-wrap', 'text-wrap-mode', 'text-wrap-style',
  'word-break', 'overflow-wrap', 'vertical-align', 'direction', 'writing-mode',
  'list-style-type', 'list-style-position',

  // Replaced elements & inline SVG paint
  'object-fit', 'object-position',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity',
  'stop-color', 'stop-opacity', 'vector-effect',
];

const VISUAL_CANDIDATE_SET = new Set<string>(VISUAL_STYLE_CANDIDATES);
let cachedVisualProps: string[] | null = null;
let cachedDocRef: Document | null = null;

/**
 * Resolves the exact visual longhand property names present in the active browser's
 * `CSSStyleDeclaration` iteration so every key aligns 1:1 with `modern-screenshot`'s
 * sandbox `defaultComputedStyles` map.
 */
export function resolveVisualStyleProperties(): string[] {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement) {
    return [...VISUAL_STYLE_CANDIDATES];
  }
  if (cachedVisualProps && cachedDocRef === document) return cachedVisualProps;
  try {
    const cs = window.getComputedStyle(document.documentElement);
    const len = typeof cs?.length === 'number' ? cs.length : 0;
    if (len > 0 && typeof cs.item === 'function') {
      const supported: string[] = [];
      for (let i = 0; i < len; i += 1) {
        const name = cs.item(i);
        if (name && VISUAL_CANDIDATE_SET.has(name)) supported.push(name);
      }
      if (supported.length >= 40) {
        cachedVisualProps = supported;
        cachedDocRef = document;
        return supported;
      }
    }
  } catch {
    // Fall through to static list in shimmed test environments.
  }
  return [...VISUAL_STYLE_CANDIDATES];
}

function ruleListHasFontFace(rules: CSSRuleList | undefined | null, depth = 0): boolean {
  if (!rules || depth > 5) return false;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    if (rule.constructor?.name === 'CSSFontFaceRule' || rule.type === 5) return true;
    const nested = (rule as CSSGroupingRule).cssRules;
    if (nested && ruleListHasFontFace(nested, depth + 1)) return true;
  }
  return false;
}

function hasLoadedFontSetEntries(): boolean {
  const fonts = (document as Document & { fonts?: Iterable<{ status?: string }> }).fonts;
  if (!fonts || typeof fonts[Symbol.iterator] !== 'function') return false;
  try {
    for (const font of fonts) {
      if (font?.status === 'loaded') return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Returns `true` only when `@font-face` rules exist in `document.styleSheets` (including nested
 * `@layer` / `@media` / `@supports`), falling back to `document.fonts` only if a cross-origin
 * stylesheet blocks `cssRules` inspection. System-font apps skip `modern-screenshot`'s entire
 * stylesheet font crawl and per-character `fontFamilies` subsetting pass.
 */
export function hasCustomWebFontFaces(): boolean {
  if (typeof document === 'undefined') return false;
  const sheets = document.styleSheets;
  if (!sheets || typeof sheets.length !== 'number') return hasLoadedFontSetEntries();
  let blockedByCrossOrigin = false;
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    if (!sheet) continue;
    try {
      if (ruleListHasFontFace(sheet.cssRules, 0)) return true;
    } catch {
      blockedByCrossOrigin = true;
    }
  }
  return blockedByCrossOrigin ? hasLoadedFontSetEntries() : false;
}
