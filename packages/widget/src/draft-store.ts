import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import {
  type CartItem,
  currentPageLabel,
  currentRouteString,
  makeClientId,
  type UploadTarget,
} from './types-local.ts';

export function cartStorageKeyForScope(appId: string, scopeKey: string): string {
  return `shipbox_cart_v2:${appId}:${scopeKey}`;
}

export function loadStoredCart(storageKey: string): CartItem[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is CartItem => Boolean(x && typeof x === 'object' && 'id' in x && (x as CartItem).kind !== 'file'),
    );
  } catch {
    return [];
  }
}

export function saveStoredCart(storageKey: string, cart: readonly CartItem[]): void {
  const serializable = cart
    .filter(it => it.kind !== 'file')
    .map(({ file: _f, previewUrl: _p, ...rest }) => rest);
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(serializable));
  } catch {
    try {
      const lean = serializable.map(({ shotDataUrl: _s, ...rest }) => rest);
      window.localStorage.setItem(storageKey, JSON.stringify(lean));
    } catch {
    }
  }
}

export interface ReqText { readonly title: string; readonly body: string }

function loadReqText(storageKey: string): ReqText {
  try {
    const raw = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}') as Partial<ReqText> | null;
    return { title: String(raw?.title ?? ''), body: String(raw?.body ?? '') };
  } catch {
    return { title: '', body: '' };
  }
}

export function cloneCartSnapshot(items: readonly CartItem[]): CartItem[] {
  return items.map(it => ({
    ...it,
    rect: it.rect ? { ...it.rect } : undefined,
    viewport: it.viewport ? { ...it.viewport } : undefined,
    anchors: it.anchors ? [...it.anchors] : undefined,
  }));
}

export function registerItemPreviewUrls(owned: Set<string>, items: readonly CartItem[]): void {
  for (const it of items) {
    if (it.previewUrl) owned.add(it.previewUrl);
  }
}

export function revokeUnreachablePreviewUrls(
  owned: Set<string>,
  liveGroups: readonly (readonly CartItem[])[],
): void {
  if (owned.size === 0) return;
  const live = new Set<string>();
  for (const group of liveGroups) {
    for (const it of group) {
      if (it.previewUrl) live.add(it.previewUrl);
    }
  }
  for (const url of [...owned]) {
    if (!live.has(url)) {
      owned.delete(url);
      URL.revokeObjectURL(url);
    }
  }
}

export class DraftStore {
  private cartStorageKey: string;
  private cart: CartItem[];
  private fuStaged: CartItem[] = [];
  private reqStaged: CartItem[] = [];
  private undoStack: CartItem[][] = [];
  private redoStack: CartItem[][] = [];
  private readonly ownedPreviewUrls = new Set<string>();
  private followupOwnerThreadId: string | null = null;
  private pendingCartClientMsgId: string | null = null;
  private pendingFollowupClientMsgId: string | null = null;
  private pendingReqClientMsgId: string | null = null;

  constructor(
    private readonly appId: string,
    initialScopeKey: string,
    private readonly i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
  ) {
    this.cartStorageKey = cartStorageKeyForScope(appId, initialScopeKey);
    this.cart = loadStoredCart(this.cartStorageKey);
  }

  getCart(): CartItem[] { return this.cart; }
  getCartCount(): number { return this.cart.length; }
  getFollowupStaged(): CartItem[] { return this.fuStaged; }
  getReqStaged(): CartItem[] { return this.reqStaged; }
  getFollowupOwnerThreadId(): string | null { return this.followupOwnerThreadId; }
  setFollowupOwnerThreadId(threadId: string | null): void { this.followupOwnerThreadId = threadId; }
  getCartStorageKey(): string { return this.cartStorageKey; }
  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  invalidateCartIdempotency(): void {
    this.pendingCartClientMsgId = null;
  }

  invalidateFollowupIdempotency(): void {
    this.pendingFollowupClientMsgId = null;
  }

  invalidateReqIdempotency(): void {
    this.pendingReqClientMsgId = null;
  }

  getOrCreateCartClientMsgId(): string {
    return (this.pendingCartClientMsgId ??= makeClientId('sub'));
  }

  getOrCreateFollowupClientMsgId(): string {
    return (this.pendingFollowupClientMsgId ??= makeClientId('rep'));
  }

  getOrCreateReqClientMsgId(): string {
    return (this.pendingReqClientMsgId ??= makeClientId('req'));
  }

  reconcilePreviewUrls(): void {
    revokeUnreachablePreviewUrls(
      this.ownedPreviewUrls,
      [this.cart, this.fuStaged, this.reqStaged, ...this.undoStack, ...this.redoStack],
    );
  }

  private get reqTextKey(): string { return `${this.cartStorageKey}:req`; }
  getReqText(): ReqText { return loadReqText(this.reqTextKey); }
  saveReqText(title: string, body: string): void {
    try {
      if (title || body) window.localStorage.setItem(this.reqTextKey, JSON.stringify({ title, body }));
      else window.localStorage.removeItem(this.reqTextKey);
    } catch {}
  }

  /** The account changed while its text was being sent, so clear that account's copy, not the visible one. */
  removeSentReqText(cartStorageKey: string, title: string, body: string): void {
    const key = `${cartStorageKey}:req`;
    const stored = loadReqText(key);
    if (stored.title.trim() !== title || stored.body.trim() !== body) return;
    try { window.localStorage.removeItem(key); } catch {}
  }

  persistCart(): void { saveStoredCart(this.cartStorageKey, this.cart); }

  pushUndo(): void {
    this.undoStack.push(cloneCartSnapshot(this.cart));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
    this.reconcilePreviewUrls();
    this.invalidateCartIdempotency();
  }

  markCartMutated(): void {
    this.invalidateCartIdempotency();
    this.persistCart();
  }

  markFollowupMutated(): void { this.invalidateFollowupIdempotency(); }
  markReqMutated(): void { this.invalidateReqIdempotency(); }

  addTextItem(page?: CartItem['page']): CartItem {
    this.pushUndo();
    const item: CartItem = {
      id: makeClientId('txt'),
      kind: 'text', page,
      route: currentRouteString(),
      pageTitle: currentPageLabel(this.i18n),
      anchorLabel: this.i18n.strings.textIdeaLabel,
      note: '',
      ts: new Date().toTimeString().slice(0, 5),
    };
    this.cart.push(item);
    this.persistCart();
    return item;
  }

  addFileItems(created: readonly CartItem[], target: UploadTarget): void {
    if (created.length === 0) return;
    if (target === 'followup') {
      this.fuStaged.push(...created);
      registerItemPreviewUrls(this.ownedPreviewUrls, created);
      this.invalidateFollowupIdempotency();
    } else if (target === 'req') {
      this.reqStaged.push(...created);
      registerItemPreviewUrls(this.ownedPreviewUrls, created);
      this.invalidateReqIdempotency();
    } else {
      this.pushUndo();
      this.cart.push(...created);
      registerItemPreviewUrls(this.ownedPreviewUrls, created);
      this.persistCart();
    }
  }

  removeItemById(id: string, target: UploadTarget): boolean {
    const arr = target === 'followup' ? this.fuStaged : target === 'req' ? this.reqStaged : this.cart;
    const idx = arr.findIndex(x => x.id === id);
    if (idx === -1) return false;
    if (target === 'cart') this.pushUndo();
    else if (target === 'followup') this.invalidateFollowupIdempotency();
    else this.invalidateReqIdempotency();
    arr.splice(idx, 1);
    this.reconcilePreviewUrls();
    if (target === 'cart') this.persistCart();
    return true;
  }

  removeFollowupStagedAt(index: number): void {
    this.fuStaged.splice(index, 1);
    this.reconcilePreviewUrls();
    this.invalidateFollowupIdempotency();
  }

  removeReqStagedAt(index: number): void {
    this.reqStaged.splice(index, 1);
    this.reconcilePreviewUrls();
    this.invalidateReqIdempotency();
  }

  clearFollowupDraft(nextOwnerThreadId: string | null = null): void {
    this.fuStaged = [];
    this.reconcilePreviewUrls();
    this.followupOwnerThreadId = nextOwnerThreadId;
    this.invalidateFollowupIdempotency();
  }

  clearReqDraft(): void {
    this.reqStaged = [];
    this.reconcilePreviewUrls();
    this.invalidateReqIdempotency();
  }

  undo(): boolean {
    if (!this.undoStack.length) return false;
    this.redoStack.push(cloneCartSnapshot(this.cart));
    this.cart = this.undoStack.pop()!;
    this.invalidateCartIdempotency();
    this.persistCart();
    return true;
  }

  redo(): boolean {
    if (!this.redoStack.length) return false;
    this.undoStack.push(cloneCartSnapshot(this.cart));
    this.cart = this.redoStack.pop()!;
    this.invalidateCartIdempotency();
    this.persistCart();
    return true;
  }

  commitSentCartItems(sentIds: ReadonlySet<string>): void {
    this.cart = this.cart.filter(i => !sentIds.has(i.id));
    this.undoStack = [];
    this.redoStack = [];
    this.pendingCartClientMsgId = null;
    this.reconcilePreviewUrls();
    this.persistCart();
  }

  removeSentItemsFromStoredScope(storageKey: string, sentIds: ReadonlySet<string>): void {
    saveStoredCart(storageKey, loadStoredCart(storageKey).filter(i => !sentIds.has(i.id)));
  }

  commitSentFollowupItems(targetThreadId: string, sentIds: ReadonlySet<string>): boolean {
    if (this.followupOwnerThreadId !== targetThreadId) return false;
    this.fuStaged = this.fuStaged.filter(i => !sentIds.has(i.id));
    this.reconcilePreviewUrls();
    this.pendingFollowupClientMsgId = null;
    return true;
  }

  commitSentReqItems(sentIds: ReadonlySet<string>): void {
    this.reqStaged = this.reqStaged.filter(i => !sentIds.has(i.id));
    this.pendingReqClientMsgId = null;
    this.reconcilePreviewUrls();
  }

  switchScope(nextScopeKey: string): void {
    const nextKey = cartStorageKeyForScope(this.appId, nextScopeKey);
    if (nextKey !== this.cartStorageKey) {
      this.persistCart();
      this.cartStorageKey = nextKey;
      this.undoStack = [];
      this.redoStack = [];
      this.invalidateCartIdempotency();
      this.cart = loadStoredCart(this.cartStorageKey);
    }
    this.clearFollowupDraft(null);
    this.clearReqDraft();
    this.reconcilePreviewUrls();
  }

  dispose(): void {
    this.cart = [];
    this.fuStaged = [];
    this.reqStaged = [];
    this.undoStack = [];
    this.redoStack = [];
    this.followupOwnerThreadId = null;
    this.invalidateCartIdempotency();
    this.invalidateFollowupIdempotency();
    this.invalidateReqIdempotency();
    this.reconcilePreviewUrls();
  }
}
