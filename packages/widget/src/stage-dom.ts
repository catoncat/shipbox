import { escapeHtml, type WidgetI18n } from './i18n.ts';
import { applyBoxRectStyle } from './stage-geometry.ts';
import type { CartItem } from './types-local.ts';

export interface StageDomRefs {
  readonly stageEl: HTMLDivElement;
  readonly popEl: HTMLDivElement;
  readonly frozenBgCanvas: HTMLCanvasElement;
  readonly hoverTargetEl: HTMLDivElement;
  readonly hoverLabelEl: HTMLSpanElement;
  readonly boxesLayer: HTMLDivElement;
  readonly popAnchorEl: HTMLSpanElement;
  readonly popInput: HTMLTextAreaElement;
  readonly popDelBtn: HTMLButtonElement;
  readonly popSaveBtn: HTMLButtonElement;
  readonly popSendNowBtn: HTMLButtonElement;
}

export function createStageDom(i18n: WidgetI18n): StageDomRefs {
  const s = i18n.strings;
  const stageEl = document.createElement('div');
  stageEl.className = 'sb-stage';

  const frozenBgCanvas = document.createElement('canvas');
  frozenBgCanvas.className = 'sb-frozen-bg';

  const hoverTargetEl = document.createElement('div');
  hoverTargetEl.className = 'sb-hover-target';
  const pill = document.createElement('span');
  pill.className = 'sb-hover-pill';
  const hoverLabelEl = document.createElement('span');
  const hintEm = document.createElement('em');
  hintEm.textContent = s.stageHoverClickHint;
  pill.append(hoverLabelEl, hintEm);
  hoverTargetEl.appendChild(pill);

  const boxesLayer = document.createElement('div');
  boxesLayer.className = 'sb-boxes-layer';
  stageEl.append(frozenBgCanvas, hoverTargetEl, boxesLayer);

  const popEl = document.createElement('div');
  popEl.className = 'sb-pop';
  popEl.innerHTML =
    `<div class="sb-pop-top"><span class="sb-pop-anchor"></span><span class="sb-pop-key">${escapeHtml(s.stagePopHint)}</span></div>`
    + `<textarea rows="5" placeholder="${escapeHtml(s.stagePopPlaceholder)}"></textarea>`
    + '<div class="sb-pop-foot">'
    + `<div><button type="button" class="sb-link-btn danger" data-act="del">${escapeHtml(s.stagePopDelete)}</button></div>`
    + '<div class="sb-pop-actions">'
    + `<button type="button" class="sb-btn-soft" data-act="save">${escapeHtml(s.stagePopSave)}</button>`
    + `<button type="button" class="sb-btn-primary" style="padding:5px 12px;font-size:12px" data-act="send-now">${escapeHtml(s.stagePopSendNow)}</button>`
    + '</div>'
    + '</div>';

  return {
    stageEl,
    popEl,
    frozenBgCanvas,
    hoverTargetEl,
    hoverLabelEl,
    boxesLayer,
    popAnchorEl: popEl.querySelector('.sb-pop-anchor') as HTMLSpanElement,
    popInput: popEl.querySelector('textarea') as HTMLTextAreaElement,
    popDelBtn: popEl.querySelector('[data-act="del"]') as HTMLButtonElement,
    popSaveBtn: popEl.querySelector('[data-act="save"]') as HTMLButtonElement,
    popSendNowBtn: popEl.querySelector('[data-act="send-now"]') as HTMLButtonElement,
  };
}

export function createAnnotationBoxElement(opts: {
  readonly item: CartItem;
  readonly index: number;
  readonly isSelected: boolean;
  readonly isEditing: boolean;
  readonly i18n: WidgetI18n;
  readonly onDelete: () => void;
}): {
  readonly box: HTMLDivElement;
  readonly del: HTMLButtonElement;
  readonly rz: HTMLDivElement;
} {
  const { item, index, isSelected, isEditing, i18n } = opts;
  const box = document.createElement('div');
  box.className =
    'sb-box'
    + (isSelected ? ' selected' : '')
    + (item.note ? ' has-note' : '')
    + (isEditing ? ' editing' : '');
  applyBoxRectStyle(box, item.rect!);

  const num = document.createElement('span');
  num.className = 'sb-num';
  num.textContent = String(index + 1);

  const tip = document.createElement('span');
  tip.className = 'sb-tip';
  tip.textContent = item.note || i18n.strings.stageBoxAddNote;

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'sb-box-del';
  del.textContent = '×';
  del.setAttribute('aria-label', i18n.strings.stageBoxDeleteAria);
  del.addEventListener('pointerdown', (e) => e.stopPropagation());
  del.addEventListener('click', (e) => {
    e.stopPropagation();
    opts.onDelete();
  });

  const rz = document.createElement('div');
  rz.className = 'sb-resize-se';

  box.append(num, tip, del, rz);
  return { box, del, rz };
}
