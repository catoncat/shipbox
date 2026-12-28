const TABLE_HEIGHT_DISPLAYS = new Set([
  'table',
  'inline-table',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
]);

function isTag(el: Element, tag: string): boolean {
  return el.tagName.toUpperCase() === tag;
}

function appendRowSpacer(
  doc: Document | null,
  source: Element,
  target: Element,
  height: number,
  wrapInRow: boolean,
  preserveColumns: boolean,
): void {
  if (!doc || !(height > 0)) return;
  const row = wrapInRow ? doc.createElement('tr') : target;
  const sourceRow = wrapInRow ? source.querySelector?.('tr') ?? null : source;
  const sourceCells = preserveColumns && sourceRow ? Array.from(sourceRow.children) : [];
  if (sourceCells.length > 0) {
    sourceCells.forEach((srcCell, idx) => {
      const cell = doc.createElement('td');
      const w = typeof srcCell.getBoundingClientRect === 'function' ? srcCell.getBoundingClientRect().width : 0;
      const wCss = w > 0 ? `width:${w}px;` : '';
      const hCss = idx === 0 ? `height:${height}px;` : '';
      cell.style.cssText = `${wCss}${hCss}padding:0;border:0;box-sizing:border-box;`;
      row.appendChild(cell);
    });
  } else {
    const cell = doc.createElement('td');
    cell.style.cssText = `height:${height}px;padding:0;border:0;box-sizing:border-box;`;
    row.appendChild(cell);
  }
  if (wrapInRow) target.appendChild(row);
}

function preserveSingleLine(source: Element, style: CSSStyleDeclaration): void {
  if (style.flexWrap !== 'wrap' || !style.display.includes('flex')) return;
  const vertical = style.flexDirection.startsWith('column');
  let start = -Infinity;
  let end = Infinity;
  for (const child of source.children) {
    const rect = child.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    start = Math.max(start, vertical ? rect.left : rect.top);
    end = Math.min(end, vertical ? rect.right : rect.bottom);
    if (start >= end) return;
  }
  if (Number.isFinite(start)) style.flexWrap = 'nowrap';
}

const TOP_LAYER_Z_BASE = 2147483640;

function isOpenTopLayer(el: Element): boolean {
  if (typeof el.matches !== 'function') return false;
  try {
    return el.matches(':popover-open') || el.matches('dialog:modal');
  } catch {
    return false;
  }
}

function isOpaqueBackdropColor(color: string): boolean {
  const normalized = color.replace(/\s+/g, '').toLowerCase();
  return Boolean(normalized) && normalized !== 'transparent' && normalized !== 'rgba(0,0,0,0)';
}

export function captureLayout(include: (node: Node) => boolean) {
  const ancestors: Array<{ el: Element; pruned: boolean }> = [];
  const topLayerClones: Array<{ clone: HTMLElement; backdropBg: string | null; zIndex: number }> = [];
  return {
    filter(node: Node): boolean {
      if (!include(node)) {
        const top = ancestors[ancestors.length - 1];
        if (
          top
          && !top.pruned
          && node instanceof Element
          && node.getAttribute('data-shipbox-root') !== 'true'
          && typeof node.getBoundingClientRect === 'function'
          && node.getBoundingClientRect().height > 0
        ) {
          top.pruned = true;
        }
        return false;
      }
      if (node instanceof Element && !isTag(node, 'IFRAME')) {
        ancestors.push({ el: node, pruned: false });
      }
      return true;
    },
    onCloneEachNode(clone: Node): void {
      if (!(clone instanceof Element) || isTag(clone, 'HTML') || isTag(clone, 'IFRAME')) return;
      const entry = ancestors.pop();
      if (!entry) return;
      if (entry.pruned && ancestors.length > 0) {
        ancestors[ancestors.length - 1]!.pruned = true;
      }
      if (!(clone instanceof HTMLElement)) return;
      const source = entry.el;
      // An empty layout-shell <tr>/<thead> above the viewport collapses to 0px in table layout,
      // shifting scrolled rows off-screen under restoreScrollPosition.
      if (entry.pruned && clone.childElementCount === 0 && typeof source.getBoundingClientRect === 'function') {
        const display = clone.style.display;
        if (display === 'table-row') {
          appendRowSpacer(
            clone.ownerDocument,
            source,
            clone,
            source.getBoundingClientRect().height,
            false,
            !source.previousElementSibling,
          );
        } else if (display === 'table-header-group' || display === 'table-footer-group') {
          appendRowSpacer(
            clone.ownerDocument,
            source,
            clone,
            source.getBoundingClientRect().height,
            true,
            display === 'table-header-group',
          );
        }
      }
      // Dropping offscreen rows leaves a table/tbody with its full pre-prune height,
      // which CSS table layout redistributes evenly across the remaining visible rows.
      if (entry.pruned && TABLE_HEIGHT_DISPLAYS.has(clone.style.display)) {
        clone.style.height = 'auto';
        clone.style.minHeight = 'auto';
      }
      // The screenshot library translates the table to emulate scrolling. Restore
      // the first sticky cell's actual offset inside its row in the cloned table.
      if (clone.style.position === 'sticky'
          && (isTag(source, 'TD') || isTag(source, 'TH'))
          && (source as HTMLTableCellElement).cellIndex === 0
          && source.parentElement && clone.style.left === '0px'
          && (!clone.style.translate || clone.style.translate === 'none')) {
        const offset = source.getBoundingClientRect().left - source.parentElement.getBoundingClientRect().left;
        if (offset > 0 && ancestors.some(a => a.el.scrollLeft > 0)) clone.style.translate = `${offset}px`;
      }
      preserveSingleLine(source, clone.style);

      // Inside an SVG <foreignObject> clone, open popovers and modal dialogs lose browser
      // Top Layer promotion and get painted behind sibling fixed/z-indexed UI (like tab bars).
      // Pin them to their real viewport rect and hoist them to the end of cloned <body>.
      if (isOpenTopLayer(source) && typeof source.getBoundingClientRect === 'function') {
        const rect = source.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const zIndex = TOP_LAYER_Z_BASE + topLayerClones.length * 2;
          clone.removeAttribute('popover');
          clone.style.position = 'fixed';
          clone.style.left = `${rect.left}px`;
          clone.style.top = `${rect.top}px`;
          clone.style.width = `${rect.width}px`;
          clone.style.height = `${rect.height}px`;
          clone.style.right = 'auto';
          clone.style.bottom = 'auto';
          clone.style.margin = '0';
          clone.style.transform = 'none';
          clone.style.translate = 'none';
          clone.style.setProperty?.('position-area', 'none');
          clone.style.zIndex = String(zIndex);
          let backdropBg: string | null = null;
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const bg = window.getComputedStyle(source, '::backdrop').backgroundColor;
            if (isOpaqueBackdropColor(bg)) backdropBg = bg;
          }
          topLayerClones.push({ clone, backdropBg, zIndex });
        }
      }

      if (isTag(clone, 'BODY') && topLayerClones.length > 0) {
        const doc = clone.ownerDocument;
        for (const item of topLayerClones) {
          if (item.backdropBg && doc) {
            const scrim = doc.createElement('div');
            scrim.style.cssText =
              `position:fixed;inset:0;margin:0;padding:0;border:0;pointer-events:none;`
              + `background:${item.backdropBg};z-index:${item.zIndex - 1};`;
            clone.appendChild(scrim);
          }
          clone.appendChild(item.clone);
        }
        topLayerClones.length = 0;
      }
    },
  };
}
