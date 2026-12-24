import type { ReporterThreadSummary } from '../../core/src/types.ts';
import type { DraftStore } from './draft-store.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { AUDIENCE_BUTTON_HTML } from './audience-toggle.ts';
import { CLIP_ICON_SVG, MARK_ICON_SVG } from './sheet-dom.ts';
import { getStatusLabel, renderStagedChips } from './sheet-views.ts';
import { autoSizeTextarea } from './stage-geometry.ts';
import { formatRelativeActionTime, type HistoryState, UPLOAD_ACCEPT_ATTR } from './types-local.ts';

const ACTIVE_REQ_LIMIT = 12;

function parseTs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function isActiveRequirement(item: ReporterThreadSummary): boolean {
  return (
    item.kind === 'requirement'
    && (item.status === 'open' || item.status === 'in_progress' || item.status === 'needs_info')
  );
}

export function selectActiveRequirements(
  selfItems: readonly ReporterThreadSummary[],
  teamItems: readonly ReporterThreadSummary[],
  limit = ACTIVE_REQ_LIMIT,
): ReporterThreadSummary[] {
  const byId = new Map<string, ReporterThreadSummary>();
  for (const it of selfItems) {
    if (isActiveRequirement(it)) byId.set(it.id, it);
  }
  for (const it of teamItems) {
    if (!isActiveRequirement(it)) continue;
    const prev = byId.get(it.id);
    if (!prev || parseTs(it.updatedAt) >= parseTs(prev.updatedAt)) {
      byId.set(it.id, it);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => (parseTs(b.updatedAt) - parseTs(a.updatedAt)) || (parseTs(b.createdAt) - parseTs(a.createdAt)))
    .slice(0, limit);
}

export interface RequirementPaneCallbacks {
  readonly drafts: DraftStore;
  readonly isSubmitting: () => boolean;
  readonly onAddFiles: (files: FileList | File[]) => void;
  readonly onStartMark: () => void;
  readonly onSubmit: (title: string, body: string) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenLightbox: (src: string) => void;
  readonly i18n?: WidgetI18n;
}

export class RequirementPaneController {
  readonly paneEl: HTMLDivElement;
  private readonly i18n: WidgetI18n;
  private readonly titleIn: HTMLInputElement;
  private readonly bodyIn: HTMLTextAreaElement;
  private readonly stagedBar: HTMLDivElement;
  private readonly fileIn: HTMLInputElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly existingCountEl: HTMLSpanElement;
  private readonly existingListEl: HTMLDivElement;

  constructor(private readonly cb: RequirementPaneCallbacks) {
    this.i18n = cb.i18n ?? DEFAULT_WIDGET_I18N;
    const s = this.i18n.strings;
    this.paneEl = document.createElement('div');
    this.paneEl.className = 'sb-pane';
    this.paneEl.setAttribute('data-pane', 'req');
    this.paneEl.innerHTML =
      '<div class="sb-scroll sb-req-scroll">'
      + '<div class="sb-req-banner" role="note">'
      + '<span class="sb-req-banner-dot" aria-hidden="true"></span>'
      + `<span>${escapeHtml(s.reqBanner)}</span>`
      + '</div>'
      + `<div class="sb-req-section-head"><span>${escapeHtml(s.reqNewHeading)}</span></div>`
      + '<div class="sb-req-composer">'
      + '<div class="sb-staged-bar" data-role="req-staged"></div>'
      + '<div class="sb-composer-box sb-req-box">'
      + `<input type="text" class="sb-req-title-in" data-role="req-title" maxlength="72" placeholder="${escapeHtml(s.reqTitlePlaceholder)}" />`
      + `<textarea rows="4" class="sb-req-body-in" data-role="req-body" placeholder="${escapeHtml(s.reqBodyPlaceholder)}"></textarea>`
      + '<div class="sb-composer-bar">'
      + '<div class="sb-foot-left">'
      + `<button type="button" class="sb-link-btn" data-act="req-file">${CLIP_ICON_SVG}<span>${escapeHtml(s.actionAttachFile)}</span></button>`
      + `<button type="button" class="sb-link-btn" data-act="req-mark">${MARK_ICON_SVG}<span>${escapeHtml(s.reqMarkPage)}</span></button>`
      + '</div>'
      + '<div class="sb-send-group">' + AUDIENCE_BUTTON_HTML
      + `<button type="button" class="sb-btn-primary sb-btn-compact" data-role="req-send">${escapeHtml(s.reqSubmit)}</button>`
      + '</div></div></div>'
      + `<input type="file" data-role="req-file" multiple accept="${UPLOAD_ACCEPT_ATTR}" style="display:none" />`
      + '</div>'
      + '<div class="sb-req-section-head sb-req-existing-head">'
      + `<span>${escapeHtml(s.reqExistingHeading)}</span>`
      + '<span class="sb-sec-cnt" data-role="req-existing-cnt"></span>'
      + '</div>'
      + '<div class="sb-req-list" data-role="req-list"></div>'
      + '</div>';

    this.titleIn = this.paneEl.querySelector('[data-role="req-title"]') as HTMLInputElement;
    this.bodyIn = this.paneEl.querySelector('[data-role="req-body"]') as HTMLTextAreaElement;
    this.stagedBar = this.paneEl.querySelector('[data-role="req-staged"]') as HTMLDivElement;
    this.fileIn = this.paneEl.querySelector('[data-role="req-file"]') as HTMLInputElement;
    this.sendBtn = this.paneEl.querySelector('[data-role="req-send"]') as HTMLButtonElement;
    this.existingCountEl = this.paneEl.querySelector('[data-role="req-existing-cnt"]') as HTMLSpanElement;
    this.existingListEl = this.paneEl.querySelector('[data-role="req-list"]') as HTMLDivElement;

    this.bindEvents();
    this.loadText();
  }

  private saveText(): void {
    this.cb.drafts.saveReqText(this.titleIn.value, this.bodyIn.value);
  }

  /** Shows the text the current reporter left unsent. */
  loadText(): void {
    const { title, body } = this.cb.drafts.getReqText();
    this.titleIn.value = title;
    this.bodyIn.value = body;
    this.titleIn.classList.remove('sb-invalid');
    this.bodyIn.classList.remove('sb-invalid');
  }

  private bindEvents(): void {
    this.titleIn.addEventListener('input', () => {
      this.titleIn.classList.remove('sb-invalid');
      this.saveText();
      this.cb.drafts.invalidateReqIdempotency();
    });
    this.bodyIn.addEventListener('input', () => {
      this.bodyIn.classList.remove('sb-invalid');
      this.syncBodyHeight();
      this.saveText();
      this.cb.drafts.invalidateReqIdempotency();
    });
    this.bodyIn.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        this.cb.onSubmit(this.titleIn.value, this.bodyIn.value);
      }
    });
    (this.paneEl.querySelector('[data-act="req-file"]') as HTMLButtonElement).addEventListener('click', () => {
      this.fileIn.click();
    });
    this.fileIn.addEventListener('change', () => {
      if (this.fileIn.files?.length) this.cb.onAddFiles(this.fileIn.files);
      this.fileIn.value = '';
    });
    (this.paneEl.querySelector('[data-act="req-mark"]') as HTMLButtonElement).addEventListener('click', () => {
      this.cb.onStartMark();
    });
    this.sendBtn.addEventListener('click', () => {
      this.cb.onSubmit(this.titleIn.value, this.bodyIn.value);
    });
  }

  private syncBodyHeight(): void {
    const vh = Math.max(1, window.innerHeight || 793);
    autoSizeTextarea(this.bodyIn, Math.min(220, Math.max(96, Math.floor(vh * 0.3))));
  }

  focusBody(highlightInvalid = false): void {
    if (highlightInvalid) this.bodyIn.classList.add('sb-invalid');
    this.bodyIn.focus();
  }

  clearInputsIfUnchanged(expectedTitle: string, expectedBody: string): void {
    if (this.titleIn.value.trim() === expectedTitle) this.titleIn.value = '';
    if (this.bodyIn.value.trim() === expectedBody) {
      this.bodyIn.value = '';
      if (this.bodyIn.style) this.bodyIn.style.height = '';
    }
    this.saveText();
  }

  syncBusy(): void {
    const busy = this.cb.isSubmitting();
    this.sendBtn.disabled = busy;
    this.sendBtn.textContent = busy ? this.i18n.strings.reqSubmitting : this.i18n.strings.reqSubmit;
  }

  renderStaged(): void {
    renderStagedChips(this.stagedBar, this.cb.drafts.getReqStaged(), {
      onRemoveAt: (idx) => {
        this.cb.drafts.removeReqStagedAt(idx);
        this.renderStaged();
      },
      onOpenLightbox: (src) => this.cb.onOpenLightbox(src),
      i18n: this.i18n,
    });
  }

  render(hist: HistoryState): void {
    const s = this.i18n.strings;
    this.renderStaged();
    this.syncBusy();
    this.syncBodyHeight();
    const useTeam = hist.viewScope !== 'self';
    const active = selectActiveRequirements(hist.items, useTeam ? hist.teamItems : [], ACTIVE_REQ_LIMIT);
    this.existingCountEl.textContent = active.length > 0 ? String(active.length) : '';
    this.existingListEl.innerHTML = '';

    const isLoading = (hist.loading && hist.items.length === 0)
      || (useTeam && hist.teamLoading && hist.teamItems.length === 0 && active.length === 0);
    if (isLoading) {
      const el = document.createElement('div');
      el.className = 'sb-req-empty';
      el.textContent = s.reqLoading;
      this.existingListEl.appendChild(el);
      return;
    }

    if (active.length === 0) {
      const el = document.createElement('div');
      el.className = 'sb-req-empty';
      el.textContent = s.reqEmpty;
      this.existingListEl.appendChild(el);
      return;
    }

    for (const item of active) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sb-req-row';
      row.setAttribute('data-req-id', item.id);

      const title = document.createElement('div');
      title.className = 'sb-req-row-title';
      title.textContent = item.title;

      const meta = document.createElement('div');
      meta.className = 'sb-hist-meta';
      const dot = document.createElement('span');
      dot.className = `sb-status-dot ${item.status}`;
      const statusEl = document.createElement('span');
      statusEl.className = 'sb-hist-status';
      statusEl.textContent = getStatusLabel(item.status, 'requirement', undefined, this.i18n);
      meta.append(dot, statusEl);

      const contribCount = item.contributors?.length ?? 0;
      const parts: string[] = [];
      if (contribCount > 1) {
        parts.push(this.i18n.formatReqContributors(contribCount));
      } else if (item.isMine === false && item.author) {
        parts.push(item.author);
      }
      if (item.messageCount > 0) {
        parts.push(this.i18n.formatMessageCount(item.messageCount));
      }
      const updated = formatRelativeActionTime(item.updatedAt, 'updated', this.i18n);
      if (updated) parts.push(updated);

      for (const part of parts) {
        const sep = document.createElement('span');
        sep.className = 'sb-meta-sep';
        sep.textContent = '·';
        const span = document.createElement('span');
        span.className = 'sb-hist-time';
        span.textContent = part;
        meta.append(sep, span);
      }

      row.append(title, meta);
      row.addEventListener('click', () => this.cb.onOpenThread(item.id));
      this.existingListEl.appendChild(row);
    }
  }
}
