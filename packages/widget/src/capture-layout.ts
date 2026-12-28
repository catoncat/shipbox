const TABLE_HEIGHT_DISPLAYS = new Set([
  'table',
  'inline-table',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
]);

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
      if (node instanceof Element && node.tagName.toUpperCase() !== 'IFRAME') {
        ancestors.push({ el: node, pruned: false });
      }
      return true;
    },
    onCloneEachNode(clone: Node): void {
      if (!(clone instanceof Element)) return;
      const tag = clone.tagName.toUpperCase();
      if (tag === 'HTML' || tag === 'IFRAME') return;
      const entry = ancestors.pop();
      if (!entry) return;
      if (entry.pruned && ancestors.length > 0) {
        ancestors[ancestors.length - 1]!.pruned = true;
      }
      if (!(clone instanceof HTMLElement)) return;
      const source = entry.el;
      // Dropping offscreen rows leaves a table/tbody with its full pre-prune height,
      // which CSS table layout redistributes evenly across the remaining visible rows.
      if (entry.pruned && TABLE_HEIGHT_DISPLAYS.has(clone.style.display)) {
        clone.style.height = 'auto';
        clone.style.minHeight = 'auto';
      }
      // The screenshot library translates the table to emulate scrolling. Restore
      // the first sticky cell's actual offset inside its row in the cloned table.
      if (clone.style.position === 'sticky'
          && typeof HTMLTableCellElement !== 'undefined' && source instanceof HTMLTableCellElement
          && source.cellIndex === 0 && source.parentElement && clone.style.left === '0px'
          && (!clone.style.translate || clone.style.translate === 'none')) {
        const offset = source.getBoundingClientRect().left - source.parentElement.getBoundingClientRect().left;
        if (offset > 0 && ancestors.some(a => a.el.scrollLeft > 0)) clone.style.translate = `${offset}px`;
      }
      preserveSingleLine(source, clone.style);
    },
  };
}
