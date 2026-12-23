const SHOW_DELAY_MS = 100;
const EDGE_MARGIN_PX = 8;
const GAP_PX = 8;

export interface TooltipController {
  readonly el: HTMLDivElement;
  hide(): void;
  destroy(): void;
}

export function installWidgetTooltip(shadow: ShadowRoot): TooltipController {
  const el = document.createElement('div');
  el.className = 'sb-tooltip';
  el.setAttribute('role', 'tooltip');
  shadow.appendChild(el);

  let activeTarget: HTMLElement | null = null;
  let showTimer: number | null = null;

  const clearTimer = (): void => {
    if (showTimer !== null) {
      window.clearTimeout(showTimer);
      showTimer = null;
    }
  };

  const hide = (): void => {
    clearTimer();
    activeTarget = null;
    el.classList.remove('show');
  };

  const positionAndShow = (target: HTMLElement): void => {
    if (!target.isConnected) {
      hide();
      return;
    }
    const text = target.getAttribute('data-tip')?.trim();
    if (!text) {
      hide();
      return;
    }
    el.textContent = text;
    el.style.left = '0px';
    el.style.top = '0px';
    el.classList.add('show');

    const tr = target.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = tr.left + tr.width / 2 - er.width / 2;
    left = Math.max(EDGE_MARGIN_PX, Math.min(vw - er.width - EDGE_MARGIN_PX, left));

    let top = tr.top - er.height - GAP_PX;
    if (top < EDGE_MARGIN_PX) {
      top = Math.min(vh - er.height - EDGE_MARGIN_PX, tr.bottom + GAP_PX);
    }

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  };

  const scheduleShow = (target: HTMLElement): void => {
    if (activeTarget === target && el.classList.contains('show')) return;
    clearTimer();
    activeTarget = target;
    showTimer = window.setTimeout(() => {
      showTimer = null;
      if (activeTarget === target) positionAndShow(target);
    }, SHOW_DELAY_MS);
  };

  const findTipTarget = (node: EventTarget | null): HTMLElement | null => {
    if (!(node instanceof Element)) return null;
    const hit = node.closest('[data-tip]');
    return hit instanceof HTMLElement ? hit : null;
  };

  const onPointerOver = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pe.pointerType === 'touch') return;
    const target = findTipTarget(pe.target);
    if (!target || target.hasAttribute('disabled')) {
      if (activeTarget && !target) hide();
      return;
    }
    scheduleShow(target);
  };

  const onPointerOut = (e: Event): void => {
    if (!activeTarget) return;
    const pe = e as PointerEvent;
    const next = findTipTarget(pe.relatedTarget);
    if (next === activeTarget) return;
    hide();
  };

  const onFocusIn = (e: Event): void => {
    const target = findTipTarget(e.target);
    if (target && !target.hasAttribute('disabled')) scheduleShow(target);
  };

  const onPointerDown = (): void => hide();
  const onScrollOrResize = (): void => { if (activeTarget) hide(); };

  shadow.addEventListener('pointerover', onPointerOver);
  shadow.addEventListener('pointerout', onPointerOut);
  shadow.addEventListener('focusin', onFocusIn);
  shadow.addEventListener('focusout', hide);
  shadow.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('scroll', onScrollOrResize, true);
  window.addEventListener('resize', onScrollOrResize);

  return {
    el,
    hide,
    destroy(): void {
      hide();
      shadow.removeEventListener('pointerover', onPointerOver);
      shadow.removeEventListener('pointerout', onPointerOut);
      shadow.removeEventListener('focusin', onFocusIn);
      shadow.removeEventListener('focusout', hide);
      shadow.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      el.remove();
    },
  };
}
