import type { WidgetApiClient } from './api-client.ts';
import { AudienceToggle } from './audience-toggle.ts';
import type { DraftStore } from './draft-store.ts';
import type { HistoryController } from './history-controller.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { renderThreadDetailView } from './sheet-detail-view.ts';
import { buildSheetInnerHtml } from './sheet-dom.ts';
import { GuidePaneController } from './sheet-guide-view.ts';
import {
  countHistoryBuckets,
  countHistoryKinds,
  matchesHistoryKind,
  renderHistoryView,
} from './sheet-history-view.ts';
import { RequirementPaneController, selectActiveRequirements } from './sheet-requirement-view.ts';
import { renderCartView, renderStagedChips } from './sheet-views.ts';
import { autoSizeTextarea } from './stage-geometry.ts';
import {
  type HistoryFilter,
  type HistoryKindFilter,
  type HistoryScope,
  isGroupViewScope,
  type ReleaseNoteInfo,
  type SheetTab,
  type UploadTarget,
} from './types-local.ts';

export interface SheetCallbacks {
  api: WidgetApiClient;
  drafts: DraftStore;
  history: HistoryController;
  isSubmitting: () => boolean;
  getViewerName?: () => string | undefined;
  /** Whether this reporter's submissions reach group viewers (drives the audience toggle). */
  hasGroupAudience?: () => boolean;
  onClose: () => void;
  onRemoveCartItem: (id: string) => void;
  onCartMutated: () => void;
  onAddMarkCurrentPage: () => void;
  onAddTextItem: () => void;
  onAddFiles: (files: FileList | File[], target: UploadTarget) => void;
  onSendCart: (overallNote: string) => void;
  onSendRequirement: (title: string, body: string) => void;
  onStartRequirementMark: () => void;
  onStartFollowupMark: (threadId: string, threadTitle: string) => void;
  onNavigateRoute: (route: string) => void;
  onOpenReleaseNote?: (releaseNoteId: string, threadId: string) => void;
  resolveReleaseNote?: (releaseNoteId: string) => ReleaseNoteInfo | null;
  hasReleaseNoteHandler?: () => boolean;
  readonly i18n?: WidgetI18n;
}

export class FeedbackSheetController {
  readonly backdropEl: HTMLDivElement;
  readonly sheetEl: HTMLElement;
  readonly lightboxEl: HTMLDivElement;
  private readonly i18n: WidgetI18n;

  private readonly tabCartBtn: HTMLButtonElement;
  private readonly tabReqBtn: HTMLButtonElement;
  private readonly tabHistBtn: HTMLButtonElement;
  private readonly helpBtn: HTMLButtonElement;
  private readonly tabCartNum: HTMLSpanElement;
  private readonly tabReqNum: HTMLSpanElement;
  private readonly tabHistNum: HTMLSpanElement;
  private readonly tabDot: HTMLSpanElement;
  private readonly paneCart: HTMLDivElement;
  private readonly reqPane: RequirementPaneController;
  private readonly guidePane: GuidePaneController;
  private readonly audience: AudienceToggle;
  private readonly paneHistory: HTMLDivElement;
  private readonly paneDetail: HTMLDivElement;
  private readonly cartListEl: HTMLDivElement;
  private readonly overallInput: HTMLInputElement;
  private readonly cartSendBtn: HTMLButtonElement;
  private readonly cartFileIn: HTMLInputElement;
  private readonly histScopeBarEl: HTMLDivElement;
  private readonly scopeSelfBtn: HTMLButtonElement;
  private readonly scopeTeamBtn: HTMLButtonElement;
  private readonly shopSelectEl: HTMLSelectElement;
  private readonly histKindBarEl: HTMLDivElement;
  private readonly histScopeSegEl: HTMLDivElement;
  private readonly kindBtns: HTMLButtonElement[];
  private readonly kindCntEls: Record<HistoryKindFilter, HTMLSpanElement>;
  private readonly histToolbarEl: HTMLDivElement;
  private readonly filterBtns: HTMLButtonElement[];
  private readonly filterCntEls: Record<HistoryFilter, HTMLSpanElement>;
  private readonly filterNeedsDot: HTMLSpanElement;
  private readonly sourceWrapEl: HTMLDivElement;
  private readonly sourceBtn: HTMLButtonElement;
  private readonly sourceLabelEl: HTMLSpanElement;
  private readonly sourceMenuEl: HTMLDivElement;
  private readonly sortBtn: HTMLButtonElement;
  private readonly sortLabelEl: HTMLSpanElement;
  private readonly historyScrollEl: HTMLDivElement;
  private readonly detailTitleEl: HTMLDivElement;
  private readonly detailSubEl: HTMLDivElement;
  private readonly detailTimelineEl: HTMLDivElement;
  private readonly fuStagedBar: HTMLDivElement;
  private readonly fuInput: HTMLTextAreaElement;
  private readonly fuSendBtn: HTMLButtonElement;
  private readonly fuFileIn: HTMLInputElement;
  private readonly lightboxImg: HTMLImageElement;

  private activePane: SheetTab = 'cart';
  private returnPane: 'history' | 'req' = 'history';
  private guideReturnPane: 'cart' | 'req' | 'history' | 'detail' = 'cart';
  private openState = false;
  private sourceMenuOpen = false;

  constructor(private readonly cb: SheetCallbacks) {
    this.i18n = cb.i18n ?? DEFAULT_WIDGET_I18N;
    const s = this.i18n.strings;
    this.backdropEl = document.createElement('div');
    this.backdropEl.className = 'sb-backdrop';

    this.sheetEl = document.createElement('aside');
    this.sheetEl.className = 'sb-sheet';
    this.sheetEl.setAttribute('aria-label', s.sheetAriaLabel);
    this.sheetEl.innerHTML = buildSheetInnerHtml(this.i18n);

    this.reqPane = new RequirementPaneController({
      drafts: this.cb.drafts,
      isSubmitting: this.cb.isSubmitting,
      onAddFiles: (files) => this.cb.onAddFiles(files, 'req'),
      onStartMark: () => this.cb.onStartRequirementMark(),
      onSubmit: (title, body) => this.cb.onSendRequirement(title, body),
      onOpenThread: (id) => {
        this.returnPane = 'req';
        void this.cb.history.openThreadDetail(id);
      },
      onOpenLightbox: (src) => this.openLightbox(src),
      i18n: this.i18n,
    });
    this.sheetEl.appendChild(this.reqPane.paneEl);
    this.guidePane = new GuidePaneController({
      onBack: () => this.showPane(this.guideReturnPane),
      onGoCompose: () => this.switchTab(this.guideReturnPane === 'req' ? 'req' : 'cart'),
      i18n: this.i18n,
    });
    this.sheetEl.appendChild(this.guidePane.paneEl);
    this.audience = new AudienceToggle(this.sheetEl, this.i18n, () => Boolean(this.cb.hasGroupAudience?.()));

    this.lightboxEl = document.createElement('div');
    this.lightboxEl.className = 'sb-lightbox';
    this.lightboxImg = document.createElement('img');
    this.lightboxImg.alt = s.lightboxAlt;
    this.lightboxEl.appendChild(this.lightboxImg);

    this.tabCartBtn = this.sheetEl.querySelector('[data-tab="cart"]') as HTMLButtonElement;
    this.tabReqBtn = this.sheetEl.querySelector('[data-tab="req"]') as HTMLButtonElement;
    this.tabHistBtn = this.sheetEl.querySelector('[data-tab="history"]') as HTMLButtonElement;
    this.helpBtn = this.sheetEl.querySelector('[data-act="guide"]') as HTMLButtonElement;
    this.tabCartNum = this.sheetEl.querySelector('[data-num="cart"]') as HTMLSpanElement;
    this.tabReqNum = this.sheetEl.querySelector('[data-num="req"]') as HTMLSpanElement;
    this.tabHistNum = this.sheetEl.querySelector('[data-num="hist"]') as HTMLSpanElement;
    this.tabDot = this.sheetEl.querySelector('[data-dot="hist"]') as HTMLSpanElement;
    this.paneCart = this.sheetEl.querySelector('[data-pane="cart"]') as HTMLDivElement;
    this.paneHistory = this.sheetEl.querySelector('[data-pane="history"]') as HTMLDivElement;
    this.paneDetail = this.sheetEl.querySelector('[data-pane="detail"]') as HTMLDivElement;
    this.cartListEl = this.sheetEl.querySelector('[data-role="cart-list"]') as HTMLDivElement;
    this.overallInput = this.sheetEl.querySelector('[data-role="overall"]') as HTMLInputElement;
    this.cartSendBtn = this.sheetEl.querySelector('[data-role="cart-send"]') as HTMLButtonElement;
    this.cartFileIn = this.sheetEl.querySelector('[data-role="cart-file"]') as HTMLInputElement;
    this.histScopeBarEl = this.sheetEl.querySelector('[data-role="hist-scope-bar"]') as HTMLDivElement;
    this.scopeSelfBtn = this.sheetEl.querySelector('[data-scope="self"]') as HTMLButtonElement;
    this.scopeTeamBtn = this.sheetEl.querySelector('[data-scope="team"]') as HTMLButtonElement;
    this.shopSelectEl = this.sheetEl.querySelector('[data-role="shop-filter"]') as HTMLSelectElement;
    this.histKindBarEl = this.sheetEl.querySelector('[data-role="hist-kind-bar"]') as HTMLDivElement;
    this.histScopeSegEl = this.sheetEl.querySelector('[data-role="hist-scope-seg"]') as HTMLDivElement;
    this.kindBtns = Array.from(this.sheetEl.querySelectorAll('[data-kind-filter]')) as HTMLButtonElement[];
    this.kindCntEls = {
      all: this.sheetEl.querySelector('[data-kcnt="all"]') as HTMLSpanElement,
      feedback: this.sheetEl.querySelector('[data-kcnt="feedback"]') as HTMLSpanElement,
      requirement: this.sheetEl.querySelector('[data-kcnt="requirement"]') as HTMLSpanElement,
    };
    this.histToolbarEl = this.sheetEl.querySelector('[data-role="hist-toolbar"]') as HTMLDivElement;
    this.filterBtns = Array.from(this.sheetEl.querySelectorAll('[data-filter]')) as HTMLButtonElement[];
    this.filterCntEls = {
      all: this.sheetEl.querySelector('[data-fcnt="all"]') as HTMLSpanElement,
      active: this.sheetEl.querySelector('[data-fcnt="active"]') as HTMLSpanElement,
      needs_info: this.sheetEl.querySelector('[data-fcnt="needs_info"]') as HTMLSpanElement,
      closed: this.sheetEl.querySelector('[data-fcnt="closed"]') as HTMLSpanElement,
    };
    this.filterNeedsDot = this.sheetEl.querySelector('[data-fdot="needs_info"]') as HTMLSpanElement;
    this.sourceWrapEl = this.sheetEl.querySelector('[data-role="hist-source-wrap"]') as HTMLDivElement;
    this.sourceBtn = this.sheetEl.querySelector('[data-act="hist-source"]') as HTMLButtonElement;
    this.sourceLabelEl = this.sheetEl.querySelector('[data-role="hist-source-label"]') as HTMLSpanElement;
    this.sourceMenuEl = this.sheetEl.querySelector('[data-role="hist-source-menu"]') as HTMLDivElement;
    this.sortBtn = this.sheetEl.querySelector('[data-act="hist-sort"]') as HTMLButtonElement;
    this.sortLabelEl = this.sheetEl.querySelector('[data-role="hist-sort-label"]') as HTMLSpanElement;
    this.historyScrollEl = this.sheetEl.querySelector('[data-role="hist-list"]') as HTMLDivElement;
    this.detailTitleEl = this.sheetEl.querySelector('.sb-detail-title') as HTMLDivElement;
    this.detailSubEl = this.sheetEl.querySelector('.sb-detail-sub') as HTMLDivElement;
    this.detailTimelineEl = this.sheetEl.querySelector('.sb-timeline') as HTMLDivElement;
    this.fuStagedBar = this.sheetEl.querySelector('.sb-staged-bar') as HTMLDivElement;
    this.fuInput = this.sheetEl.querySelector('.sb-composer-box textarea') as HTMLTextAreaElement;
    this.fuSendBtn = this.sheetEl.querySelector('[data-role="fu-send"]') as HTMLButtonElement;
    this.fuFileIn = this.sheetEl.querySelector('[data-role="fu-file-in"]') as HTMLInputElement;

    this.bindEvents();
  }

  isOpen(): boolean { return this.openState; }
  isLightboxOpen(): boolean { return this.lightboxEl.classList.contains('show'); }
  getActivePane(): SheetTab { return this.activePane; }

  closeLightbox(): void {
    this.lightboxEl.classList.remove('show');
    this.lightboxImg.removeAttribute('src');
  }

  openLightbox(src: string): void {
    this.lightboxImg.src = src;
    this.lightboxEl.classList.add('show');
  }

  open(pane: SheetTab): void {
    this.openState = true;
    this.backdropEl.classList.add('show');
    this.sheetEl.classList.add('show');
    this.showPane(pane);
  }

  close(): void {
    this.openState = false;
    this.closeSourceMenu();
    this.closeLightbox();
    this.backdropEl.classList.remove('show');
    this.sheetEl.classList.remove('show');
  }

  private closeSourceMenu(): void {
    if (!this.sourceMenuOpen) return;
    this.sourceMenuOpen = false;
    this.sourceMenuEl.classList.remove('show');
    this.sourceBtn.setAttribute('aria-expanded', 'false');
  }

  private toggleSourceMenu(): void {
    this.sourceMenuOpen = !this.sourceMenuOpen;
    this.sourceMenuEl.classList.toggle('show', this.sourceMenuOpen);
    this.sourceBtn.setAttribute('aria-expanded', String(this.sourceMenuOpen));
  }

  showPane(pane: SheetTab): void {
    if (pane === 'guide' && this.activePane !== 'guide') {
      this.guideReturnPane = this.activePane;
    }
    this.activePane = pane;
    this.closeSourceMenu();
    if (pane === 'history' || pane === 'req') this.returnPane = pane;
    const isCart = pane === 'cart';
    const isReqTab = pane === 'req' || (pane === 'detail' && this.returnPane === 'req');
    const isHistTab = pane === 'history' || (pane === 'detail' && this.returnPane === 'history');
    const isGuide = pane === 'guide';
    this.tabCartBtn.classList.toggle('active', isCart);
    this.tabReqBtn.classList.toggle('active', isReqTab);
    this.tabHistBtn.classList.toggle('active', isHistTab);
    this.helpBtn.classList.toggle('active', isGuide);
    this.tabCartBtn.setAttribute('aria-selected', String(isCart));
    this.tabReqBtn.setAttribute('aria-selected', String(isReqTab));
    this.tabHistBtn.setAttribute('aria-selected', String(isHistTab));
    this.helpBtn.setAttribute('aria-pressed', String(isGuide));
    this.paneCart.classList.toggle('active', isCart);
    this.reqPane.paneEl.classList.toggle('active', pane === 'req');
    this.paneHistory.classList.toggle('active', pane === 'history');
    this.paneDetail.classList.toggle('active', pane === 'detail');
    this.guidePane.paneEl.classList.toggle('active', isGuide);
    this.syncCounts();
    if (isCart) this.renderCart();
    if (pane === 'req') this.renderRequirements();
    if (pane === 'history') this.renderHistory();
    if (pane === 'detail') this.renderDetail();
  }

  setReturnPane(pane: 'history' | 'req'): void {
    this.returnPane = pane;
  }

  focusRequirementInput(highlightInvalid = false): void {
    this.reqPane.focusBody(highlightInvalid);
  }

  clearRequirementInputsIfUnchanged(expectedTitle: string, expectedBody: string): void {
    this.reqPane.clearInputsIfUnchanged(expectedTitle, expectedBody);
  }

  renderRequirementStaged(): void {
    this.reqPane.renderStaged();
  }

  renderRequirements(): void {
    this.reqPane.render(this.cb.history.state);
  }

  openRequirementsHistory(): void {
    this.cb.history.setActiveThread(null);
    this.cb.history.state.filter = 'all';
    this.cb.history.state.kindFilter = 'requirement';
    this.returnPane = 'history';
    this.showPane('history');
    void this.cb.history.refresh(true);
  }

  getOverallNote(): string {
    return this.overallInput.value.trim();
  }

  clearOverallInput(): void {
    this.overallInput.value = '';
  }

  clearOverallInputIfUnchanged(expectedTrimmed: string): void {
    if (this.overallInput.value.trim() === expectedTrimmed) {
      this.overallInput.value = '';
    }
  }
  clearFollowupInput(): void {
    this.fuInput.value = '';
    if (this.fuInput.style) this.fuInput.style.height = '';
  }

  /** Puts a tapped answer in the reply box to edit and send. Another tap swaps the answer and keeps typed text. */
  private fillFollowup(text: string, options: readonly string[]): void {
    const input = this.fuInput;
    const lines = input.value.trimEnd() ? input.value.trimEnd().split('\n') : [];
    const picked = lines.findIndex(line => options.includes(line.trim()));
    lines.splice(picked < 0 ? lines.length : picked, 1, text);
    input.value = lines.join('\n');
    this.syncFollowupHeight();
    this.cb.drafts.invalidateFollowupIdempotency();
    input.focus();
    input.setSelectionRange?.(input.value.length, input.value.length);
  }

  private syncFollowupHeight(): void {
    const vh = Math.max(1, window.innerHeight || 793);
    autoSizeTextarea(this.fuInput, Math.min(240, Math.max(112, Math.floor(vh * 0.34))));
  }

  resetForIdentitySwitch(): void {
    this.closeLightbox();
    this.clearOverallInput();
    this.clearFollowupInput();
    this.reqPane.loadText();
    this.renderFollowupStaged();
    this.reqPane.renderStaged();
    this.returnPane = 'history';
    if (!this.openState) return;
    if (this.activePane === 'detail') this.showPane('history');
    else if (this.activePane === 'guide') return;
    else if (this.activePane === 'history') this.renderHistory();
    else if (this.activePane === 'req') this.renderRequirements();
    else this.renderCart();
  }

  private switchTab(tab: 'cart' | 'req' | 'history'): void {
    this.cb.history.setActiveThread(null);
    this.showPane(tab);
    if (tab === 'history') void this.cb.history.refresh(true);
    else if (tab === 'req') {
      void this.cb.history.refresh(!this.cb.history.isInitialLoadInFlight());
      if (this.cb.history.state.viewScope !== 'self') {
        void this.cb.history.refreshTeam(this.cb.history.state.teamItems.length === 0);
      }
    }
  }

  focusLastCartNote(): void {
    const areas = this.cartListEl.querySelectorAll('textarea');
    areas[areas.length - 1]?.focus();
  }

  highlightAndFocusCartNote(itemId: string | null): void {
    const areas = Array.from(this.cartListEl.querySelectorAll('textarea')) as HTMLTextAreaElement[];
    for (const a of areas) a.classList.remove('sb-invalid');
    const target = (itemId ? areas.find(a => a.getAttribute('data-item-id') === itemId) : undefined) ?? areas[0];
    if (target) {
      target.classList.add('sb-invalid');
      target.focus();
      return;
    }
    this.overallInput.focus();
  }

  private syncHistoryToolbar(): void {
    const s = this.i18n.strings;
    const hist = this.cb.history.state;
    const canTeam = hist.viewScope === 'all' || isGroupViewScope(hist.viewScope);
    this.histScopeSegEl.style.display = canTeam ? 'inline-flex' : 'none';
    if (canTeam) {
      this.scopeTeamBtn.textContent = isGroupViewScope(hist.viewScope) ? s.historyScopeGroup : s.historyScopeTeam;
      this.scopeSelfBtn.classList.toggle('active', hist.scope === 'self');
      this.scopeTeamBtn.classList.toggle('active', hist.scope === 'team');
      this.scopeSelfBtn.setAttribute('aria-selected', String(hist.scope === 'self'));
      this.scopeTeamBtn.setAttribute('aria-selected', String(hist.scope === 'team'));
      const shops = hist.scope === 'team' ? this.cb.history.getTeamShops() : [];
      if (hist.scope === 'team' && shops.length > 1) {
        const expected = ['all', ...shops];
        const currentOpts = Array.from(this.shopSelectEl.querySelectorAll('option')).map(o => o.value);
        if (currentOpts.length !== expected.length || currentOpts.some((v, i) => v !== expected[i])) {
          this.shopSelectEl.innerHTML = '';
          const allOpt = document.createElement('option');
          allOpt.value = 'all';
          allOpt.textContent = s.historyAllGroups;
          this.shopSelectEl.appendChild(allOpt);
          for (const g of shops) {
            const opt = document.createElement('option');
            opt.value = g;
            opt.textContent = g;
            this.shopSelectEl.appendChild(opt);
          }
        }
        this.shopSelectEl.value = hist.shopFilter;
        this.shopSelectEl.style.display = 'block';
      } else {
        this.shopSelectEl.style.display = 'none';
      }
    }
    const activeItems = this.cb.history.getActiveListItems();
    const availableSources = this.cb.history.getAvailableSources();
    const effectiveSource = this.cb.history.getEffectiveSourceFilter();
    const showSourceFilter = availableSources.length > 1;
    this.sourceWrapEl.style.display = showSourceFilter ? 'inline-flex' : 'none';
    if (!showSourceFilter) {
      this.closeSourceMenu();
    } else {
      const activeLabel = effectiveSource !== 'all' ? (this.i18n.formatSource(effectiveSource) || effectiveSource) : '';
      this.sourceLabelEl.textContent = activeLabel;
      this.sourceBtn.classList.toggle('active', effectiveSource !== 'all');
      this.sourceMenuEl.innerHTML = '';
      const totalSourcesCount = availableSources.reduce((sum, item) => sum + item.count, 0);
      const options = [
        { key: 'all', label: s.historyAllSources, count: totalSourcesCount },
        ...availableSources.map(item => ({ key: item.key, label: this.i18n.formatSource(item.key) || item.key, count: item.count })),
      ];
      for (const opt of options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sb-source-opt${opt.key === effectiveSource ? ' active' : ''}`;
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(opt.key === effectiveSource));
        const check = document.createElement('span');
        check.className = 'sb-source-check';
        check.textContent = opt.key === effectiveSource ? '✓' : '';
        const text = document.createElement('span');
        text.className = 'sb-source-opt-label';
        text.textContent = opt.label;
        const cnt = document.createElement('span');
        cnt.className = 'sb-source-opt-cnt';
        cnt.textContent = String(opt.count);
        btn.append(check, text, cnt);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.closeSourceMenu();
          this.cb.history.setSourceFilter(opt.key);
        });
        this.sourceMenuEl.appendChild(btn);
      }
    }
    const showKindBar = activeItems.length > 0 || hist.kindFilter !== 'all' || effectiveSource !== 'all';
    // Scope, kind and group filters share one row; it disappears only when none applies.
    this.histKindBarEl.style.display = showKindBar ? 'inline-flex' : 'none';
    this.histScopeBarEl.style.display = canTeam || showKindBar ? 'flex' : 'none';
    const kindCounts = countHistoryKinds(activeItems);
    for (const btn of this.kindBtns) {
      const k = btn.dataset.kindFilter as HistoryKindFilter;
      btn.classList.toggle('active', k === hist.kindFilter);
      btn.setAttribute('aria-selected', String(k === hist.kindFilter));
      const cnt = kindCounts[k];
      this.kindCntEls[k].textContent = cnt > 0 ? ` ${cnt}` : '';
    }
    const kindScopedItems = hist.kindFilter === 'all'
      ? activeItems
      : activeItems.filter(it => matchesHistoryKind(it.kind, hist.kindFilter));
    this.histToolbarEl.style.display = kindScopedItems.length > 0 || showSourceFilter ? 'flex' : 'none';
    const counts = countHistoryBuckets(kindScopedItems);
    for (const btn of this.filterBtns) {
      const f = btn.dataset.filter as HistoryFilter;
      btn.classList.toggle('active', f === hist.filter);
      btn.setAttribute('aria-selected', String(f === hist.filter));
      const cnt = counts[f];
      this.filterCntEls[f].textContent = cnt > 0 ? String(cnt) : '';
    }
    this.filterNeedsDot.classList.toggle('show', counts.needs_info > 0);
    this.sortLabelEl.textContent = hist.sort === 'created' ? s.historySortCreated : s.historySortUpdated;
    this.sortBtn.classList.toggle('alt', hist.sort === 'created');
  }

  syncCounts(): void {
    const s = this.i18n.strings;
    const cart = this.cb.drafts.getCart();
    const hist = this.cb.history.state;
    const activeReqCount = selectActiveRequirements(
      hist.items,
      hist.viewScope !== 'self' ? hist.teamItems : [],
      99,
    ).length;
    this.tabCartNum.textContent = String(cart.length);
    this.tabReqNum.textContent = activeReqCount > 0 ? String(activeReqCount) : '';
    this.tabHistNum.textContent = hist.scope === 'team'
      ? (hist.teamLoading && hist.teamItems.length === 0 ? '' : String(hist.teamItems.length))
      : String(hist.items.length);
    this.tabDot.classList.toggle('show', hist.unreadCount > 0);
    const busy = this.cb.isSubmitting();
    this.cartSendBtn.disabled = busy || cart.length === 0;
    this.cartSendBtn.textContent = busy ? s.actionSending : this.i18n.formatCartSend(cart.length);
    this.fuSendBtn.disabled = busy;
    this.fuSendBtn.textContent = busy ? s.actionSending : s.actionSend;
    this.reqPane.syncBusy();
    this.audience.sync();
    this.syncHistoryToolbar();
  }

  /** This submission should be visible only to the reporter and admins. */
  isAdminsOnly(): boolean {
    return this.audience.isAdminsOnly();
  }

  resetAudience(): void {
    this.audience.reset();
  }

  renderCart(): void {
    renderCartView(this.cartListEl, this.cb.drafts.getCart(), {
      onOpenLightbox: (src) => this.openLightbox(src),
      onNoteChange: () => this.cb.onCartMutated(),
      onRemove: (id) => this.cb.onRemoveCartItem(id),
      onAddMarkCurrentPage: () => this.cb.onAddMarkCurrentPage(),
      i18n: this.i18n,
    });
    this.syncCounts();
  }

  renderHistory(): void {
    const hist = this.cb.history.state;
    this.syncHistoryToolbar();
    renderHistoryView(
      this.historyScrollEl,
      this.cb.api,
      hist,
      { filter: hist.filter, kindFilter: hist.kindFilter, sort: hist.sort },
      {
        onOpenThread: (id) => {
          this.returnPane = 'history';
          void this.cb.history.openThreadDetail(id);
        },
        onRetry: () => void (hist.scope === 'team' ? this.cb.history.refreshTeam(true) : this.cb.history.refresh(true)),
        onResetFilter: () => this.cb.history.resetFilters(),
        onMarkAllRead: () => void this.cb.history.markAllRead(),
        i18n: this.i18n,
        markAdminsOnly: Boolean(this.cb.hasGroupAudience?.()),
      },
    );
    this.syncCounts();
  }

  renderFollowupStaged(): void {
    renderStagedChips(this.fuStagedBar, this.cb.drafts.getFollowupStaged(), {
      onRemoveAt: (idx) => {
        this.cb.drafts.removeFollowupStagedAt(idx);
        this.renderFollowupStaged();
      },
      onOpenLightbox: (src) => this.openLightbox(src),
      i18n: this.i18n,
    });
  }

  renderDetail(): void {
    const s = this.i18n.strings;
    const hist = this.cb.history.state;
    if (hist.detailLoading && !hist.activeThread) {
      this.detailTitleEl.textContent = s.loadingTitle;
      this.detailSubEl.textContent = '';
      this.detailTimelineEl.innerHTML = `<div class="sb-empty">${escapeHtml(s.detailLoading)}</div>`;
      return;
    }
    if (!hist.activeThread) {
      this.showPane('history');
      return;
    }
    renderThreadDetailView(
      { titleEl: this.detailTitleEl, subEl: this.detailSubEl, timelineEl: this.detailTimelineEl },
      this.cb.api,
      hist.activeThread,
      {
        onNavigateRoute: (route) => this.cb.onNavigateRoute(route),
        onOpenLightbox: (src) => this.openLightbox(src),
        onAction: (text, actionFor) => void this.cb.history.sendFollowupReply(text, actionFor),
        onQuickReply: (text, options) => this.fillFollowup(text, options),
        onViewInRequirements: () => this.openRequirementsHistory(),
        onOpenReleaseNote: this.cb.hasReleaseNoteHandler?.()
          ? (noteId, threadId) => this.cb.onOpenReleaseNote?.(noteId, threadId)
          : undefined,
        resolveReleaseNote: this.cb.resolveReleaseNote,
        viewerName: this.cb.getViewerName?.(),
        i18n: this.i18n,
      },
    );
    this.fuInput.placeholder = hist.activeThread.kind === 'requirement'
      ? s.detailReplyReqPlaceholder
      : hist.activeThread.isMine === false
        ? s.detailReplyTeamPlaceholder
        : s.detailReplyPlaceholder;
    this.renderFollowupStaged();
    this.syncCounts();
  }

  private bindEvents(): void {
    this.backdropEl.addEventListener('click', () => this.cb.onClose());
    this.lightboxEl.addEventListener('click', () => this.closeLightbox());
    (this.sheetEl.querySelector('.sb-close-x') as HTMLButtonElement).addEventListener('click', () => this.cb.onClose());
    (this.sheetEl.querySelector('.sb-back') as HTMLButtonElement).addEventListener('click', () => this.switchTab(this.returnPane));

    this.tabCartBtn.addEventListener('click', () => this.switchTab('cart'));
    this.tabReqBtn.addEventListener('click', () => this.switchTab('req'));
    this.tabHistBtn.addEventListener('click', () => this.switchTab('history'));
    this.helpBtn.addEventListener('click', () => {
      if (this.activePane === 'guide') this.showPane(this.guideReturnPane);
      else this.showPane('guide');
    });

    this.scopeSelfBtn.addEventListener('click', () => this.cb.history.setScope('self' as HistoryScope));
    this.scopeTeamBtn.addEventListener('click', () => this.cb.history.setScope('team' as HistoryScope));
    this.shopSelectEl.addEventListener('change', () => this.cb.history.setShopFilter(this.shopSelectEl.value));
    this.sourceBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleSourceMenu();
    });
    this.sheetEl.addEventListener('click', (e) => {
      if (this.sourceMenuOpen && !this.sourceWrapEl.contains(e.target as Node)) {
        this.closeSourceMenu();
      }
    });
    this.sheetEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.sourceMenuOpen) {
        e.stopPropagation();
        this.closeSourceMenu();
      }
    });
    for (const btn of this.kindBtns) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.kindFilter as HistoryKindFilter;
        if (next) this.cb.history.setKindFilter(next);
      });
    }
    for (const btn of this.filterBtns) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.filter as HistoryFilter;
        if (next) this.cb.history.setFilter(next);
      });
    }
    this.sortBtn.addEventListener('click', () => this.cb.history.toggleSort());

    (this.sheetEl.querySelector('[data-act="mark"]') as HTMLButtonElement).addEventListener('click', () => this.cb.onAddMarkCurrentPage());
    (this.sheetEl.querySelector('[data-act="file"]') as HTMLButtonElement).addEventListener('click', () => this.cartFileIn.click());
    this.cartFileIn.addEventListener('change', () => {
      if (this.cartFileIn.files?.length) {
        if (this.activePane === 'history') this.showPane('cart');
        this.cb.onAddFiles(this.cartFileIn.files, 'cart');
      }
      this.cartFileIn.value = '';
    });
    (this.sheetEl.querySelector('[data-act="text"]') as HTMLButtonElement).addEventListener('click', () => this.cb.onAddTextItem());

    (this.sheetEl.querySelector('[data-act="hist-mark"]') as HTMLButtonElement).addEventListener('click', () => this.cb.onAddMarkCurrentPage());
    (this.sheetEl.querySelector('[data-act="hist-file"]') as HTMLButtonElement).addEventListener('click', () => this.cartFileIn.click());
    (this.sheetEl.querySelector('[data-act="hist-text"]') as HTMLButtonElement).addEventListener('click', () => {
      this.showPane('cart');
      this.cb.onAddTextItem();
    });

    this.overallInput.addEventListener('input', () => this.cb.drafts.invalidateCartIdempotency());
    this.cartSendBtn.addEventListener('click', () => this.cb.onSendCart(this.overallInput.value.trim()));

    (this.sheetEl.querySelector('[data-act="fu-mark"]') as HTMLButtonElement).addEventListener('click', () => {
      const active = this.cb.history.state.activeThread;
      if (active) this.cb.onStartFollowupMark(active.id, active.title);
    });
    (this.sheetEl.querySelector('[data-act="fu-file"]') as HTMLButtonElement).addEventListener('click', () => this.fuFileIn.click());
    this.fuFileIn.addEventListener('change', () => {
      if (this.fuFileIn.files?.length) this.cb.onAddFiles(this.fuFileIn.files, 'followup');
      this.fuFileIn.value = '';
    });
    this.fuSendBtn.addEventListener('click', () => void this.cb.history.sendFollowupReply(this.fuInput.value.trim()));
    this.fuInput.addEventListener('input', () => {
      this.syncFollowupHeight();
      this.cb.drafts.invalidateFollowupIdempotency();
    });
    this.fuInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.cb.history.sendFollowupReply(this.fuInput.value.trim());
      }
    });

    this.sheetEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.sheetEl.classList.add('drag-over');
    });
    this.sheetEl.addEventListener('dragleave', () => this.sheetEl.classList.remove('drag-over'));
    this.sheetEl.addEventListener('drop', (e) => {
      e.preventDefault();
      this.sheetEl.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) {
        if (this.activePane === 'history' || this.activePane === 'guide') this.showPane('cart');
        const target: UploadTarget = this.activePane === 'detail'
          ? 'followup'
          : this.activePane === 'req'
            ? 'req'
            : 'cart';
        this.cb.onAddFiles(e.dataTransfer.files, target);
      }
    });
  }
}
