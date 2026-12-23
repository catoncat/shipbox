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
  const ancestors: Element[] = [];
  return {
    filter(node: Node): boolean {
      if (!include(node)) return false;
      if (node instanceof Element && !(node instanceof HTMLIFrameElement)) ancestors.push(node);
      return true;
    },
    onCloneEachNode(clone: Node): void {
      if (!(clone instanceof Element) || clone instanceof HTMLHtmlElement || clone instanceof HTMLIFrameElement) return;
      const source = ancestors.pop();
      if (!source || !(clone instanceof HTMLElement)) return;
      // The screenshot library translates the table to emulate scrolling. Restore
      // the first sticky cell's actual offset inside its row in the cloned table.
      if (clone.style.position === 'sticky' && source instanceof HTMLTableCellElement
          && source.cellIndex === 0 && source.parentElement && clone.style.left === '0px'
          && (!clone.style.translate || clone.style.translate === 'none')) {
        const offset = source.getBoundingClientRect().left - source.parentElement.getBoundingClientRect().left;
        if (offset > 0 && ancestors.some(el => el.scrollLeft > 0)) clone.style.translate = `${offset}px`;
      }
      preserveSingleLine(source, clone.style);
    },
  };
}
