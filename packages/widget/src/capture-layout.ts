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

export function captureLayout(include: (node: Node) => boolean) {
  const ancestors: Array<{ el: Element; pruned: boolean }> = [];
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
    },
  };
}
