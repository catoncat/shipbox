export interface InstalledDomEnv {
  readonly document: FakeDocument;
  readonly window: FakeWindow;
  readonly localStorage: Map<string, string>;
  uninstall(): void;
}

type Listener = (event: FakeEvent) => void;

export class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  target: FakeNode | FakeWindow | null = null;
  currentTarget: FakeNode | FakeWindow | null = null;
  defaultPrevented = false;
  propagationStopped = false;
  isComposing = false;

  constructor(type: string, init?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

export class FakeNode {
  parentNode: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  protected readonly listeners = new Map<string, Set<Listener>>();

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeDocument) return true;
      if (cur instanceof FakeShadowRoot) {
        cur = cur.host;
        continue;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) {
      node.remove();
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  append(...nodes: (FakeNode | string)[]): void {
    for (const item of nodes) {
      if (typeof item === 'string') {
        this.appendChild(new FakeTextNode(item));
      } else {
        this.appendChild(item);
      }
    }
  }

  removeChild<T extends FakeNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) event.target = this;
    let cur: FakeNode | null = this;
    while (cur) {
      event.currentTarget = cur;
      const set = cur.listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) {
          fn(event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    if (value) {
      this.appendChild(new FakeTextNode(value));
    }
  }
}

export class FakeTextNode extends FakeNode {
  private data: string;

  constructor(data: string) {
    super();
    this.data = data;
  }

  override get textContent(): string {
    return this.data;
  }

  override set textContent(value: string) {
    this.data = String(value);
  }
}

function camelToKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

interface ParsedSimpleSelector {
  tag: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
}

function parseSimpleSelector(raw: string): ParsedSimpleSelector {
  let s = raw.trim();
  let tag: string | null = null;
  const classes: string[] = [];
  const attrs: { name: string; value: string | null }[] = [];

  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(s);
  if (tagMatch) {
    tag = tagMatch[0].toUpperCase();
    s = s.slice(tagMatch[0].length);
  }

  const tokenRe = /\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(s)) !== null) {
    if (match[1]) {
      classes.push(match[1]);
    } else if (match[2]) {
      const val = match[3] ?? match[4] ?? match[5] ?? null;
      attrs.push({ name: match[2].toLowerCase(), value: val });
    }
  }
  return { tag, classes, attrs };
}

function matchesSimple(el: FakeElement, sel: ParsedSimpleSelector): boolean {
  if (sel.tag && el.tagName !== sel.tag) return false;
  for (const cls of sel.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of sel.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.value !== null && el.getAttribute(attr.name) !== attr.value) return false;
  }
  return true;
}

function matchesChain(el: FakeElement, parts: ParsedSimpleSelector[]): boolean {
  if (parts.length === 0) return false;
  if (!matchesSimple(el, parts[parts.length - 1]!)) return false;
  let idx = parts.length - 2;
  let cur = el.parentNode;
  while (idx >= 0 && cur) {
    if (cur instanceof FakeElement && matchesSimple(cur, parts[idx]!)) {
      idx -= 1;
    }
    cur = cur.parentNode;
  }
  return idx < 0;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  const alts = selector.split(',').map((part) => part.trim()).filter(Boolean);
  for (const alt of alts) {
    const chain = alt.split(/\s+/).filter(Boolean).map(parseSimpleSelector);
    if (matchesChain(el, chain)) return true;
  }
  return false;
}

function queryAllInSubtree(root: FakeNode, selector: string): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode): void => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'path', 'circle']);

function decodeBasicEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHtmlInto(parent: FakeElement, html: string, ownerDocument: FakeDocument): void {
  const stack: FakeElement[] = [parent];
  const tokenRe = /<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(html)) !== null) {
    const closeTag = match[1];
    const openTag = match[2];
    const rawAttrs = match[3] ?? '';
    const selfClose = match[4] === '/';
    const text = match[5];

    if (closeTag) {
      const upper = closeTag.toUpperCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]!.tagName === upper) {
          stack.length = i;
          break;
        }
      }
    } else if (openTag) {
      const el = ownerDocument.createElement(openTag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const name = am[1]!;
        const val = decodeBasicEntities(am[2] ?? am[3] ?? am[4] ?? '');
        el.setAttribute(name, val);
      }
      stack[stack.length - 1]!.appendChild(el);
      if (!selfClose && !VOID_TAGS.has(openTag.toLowerCase())) {
        stack.push(el);
      }
    } else if (text) {
      stack[stack.length - 1]!.appendChild(new FakeTextNode(decodeBasicEntities(text)));
    }
  }
}

export class FakeClassList {
  private readonly items = new Set<string>();

  constructor(private readonly sync: (value: string) => void) {}

  resetFromString(raw: string): void {
    this.items.clear();
    for (const token of raw.split(/\s+/).filter(Boolean)) {
      this.items.add(token);
    }
  }

  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.items.add(t);
    this.sync(this.toString());
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.items.delete(t);
    this.sync(this.toString());
  }

  contains(token: string): boolean {
    return this.items.has(token);
  }

  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.items.has(token) : Boolean(force);
    if (next) this.items.add(token);
    else this.items.delete(token);
    this.sync(this.toString());
    return next;
  }

  toString(): string {
    return Array.from(this.items).join(' ');
  }
}

export class FakeShadowRoot extends FakeNode {
  activeElement: FakeElement | null = null;
  constructor(readonly host: FakeElement) {
    super();
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllInSubtree(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllInSubtree(this, selector);
  }
}

function createCanvas2dStub(): Record<string, unknown> {
  const noop = (): void => {};
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    drawImage: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    closePath: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
  };
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly classList: FakeClassList;
  readonly dataset: Record<string, string | undefined>;
  shadowRoot: FakeShadowRoot | null = null;

  value = '';
  disabled = false;
  type = '';
  files: File[] | null = null;
  rows = 0;
  placeholder = '';
  alt = '';
  href = '';
  download = '';
  width = 0;
  height = 0;
  scrollTop = 0;
  scrollHeight = 0;
  isContentEditable = false;
  clickCount = 0;

  get src(): string {
    return this.attributes.get('src') ?? '';
  }

  set src(val: string) {
    this.attributes.set('src', String(val));
  }

  get lang(): string {
    return this.attributes.get('lang') ?? '';
  }

  set lang(val: string) {
    this.attributes.set('lang', String(val));
  }

  constructor(
    tagName: string,
    private readonly ownerDocument: FakeDocument,
  ) {
    super();
    this.tagName = tagName.toUpperCase();
    this.classList = new FakeClassList((val) => {
      if (val) this.attributes.set('class', val);
      else this.attributes.delete('class');
    });
    this.dataset = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop !== 'string') return undefined;
          return this.attributes.get(`data-${camelToKebab(prop)}`);
        },
        set: (_t, prop, value) => {
          if (typeof prop === 'string') {
            if (value === undefined) this.attributes.delete(`data-${camelToKebab(prop)}`);
            else this.attributes.set(`data-${camelToKebab(prop)}`, String(value));
          }
          return true;
        },
      },
    );
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(val: string) {
    this.classList.resetFromString(val);
    if (val) this.attributes.set('class', this.classList.toString());
    else this.attributes.delete('class');
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attributes.set(key, String(value));
    if (key === 'class') {
      this.classList.resetFromString(value);
    } else if (key === 'disabled') {
      this.disabled = true;
    } else if (key === 'type') {
      this.type = value;
    } else if (key === 'style') {
      for (const decl of value.split(';')) {
        const idx = decl.indexOf(':');
        if (idx <= 0) continue;
        const prop = decl.slice(0, idx).trim().replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
        const val = decl.slice(idx + 1).trim();
        this.style[prop] = val;
      }
    }
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase();
    this.attributes.delete(key);
    if (key === 'class') this.classList.resetFromString('');
    if (key === 'disabled') this.disabled = false;
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.hasAttribute(name) : Boolean(force);
    if (next) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return next;
  }

  set innerHTML(html: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    if (html) {
      parseHtmlInto(this, html, this.ownerDocument);
    }
  }

  get innerHTML(): string {
    return this.textContent;
  }

  attachShadow(_init: { mode: 'open' | 'closed' }): FakeShadowRoot {
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllInSubtree(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllInSubtree(this, selector);
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur instanceof FakeElement) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  click(): void {
    if (this.disabled) return;
    this.clickCount += 1;
    this.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  }

  focus(): void {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeShadowRoot) {
        cur.activeElement = this;
        return;
      }
      cur = cur.parentNode;
    }
    this.ownerDocument.activeElement = this;
  }

  setSelectionRange(_start: number, _end: number): void {}

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  getContext(kind: string): Record<string, unknown> | null {
    return kind === '2d' ? createCanvas2dStub() : null;
  }

  toDataURL(): string {
    return 'data:image/png;base64,';
  }
}

export class FakeScriptElement extends FakeElement {}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  title = 'Test Page';
  readyState = 'complete';
  currentScript: FakeScriptElement | null = null;
  activeElement: FakeElement | null = null;

  constructor() {
    super();
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    if (tag.toLowerCase() === 'script') return new FakeScriptElement(tag, this);
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(text);
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllInSubtree(this.documentElement, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllInSubtree(this.documentElement, selector);
  }
}

class FakeMutationObserver {
  observe(): void {}
  disconnect(): void {}
}

export interface FakeWindow {
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
  location: {
    pathname: string;
    hash: string;
    href: string;
    origin: string;
    assign: (url: string) => void;
  };
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
    clear(): void;
  };
  fetch: typeof fetch;
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
  setInterval: typeof globalThis.setInterval;
  clearInterval: typeof globalThis.clearInterval;
  addEventListener: (type: string, fn: Listener, capture?: boolean) => void;
  removeEventListener: (type: string, fn: Listener, capture?: boolean) => void;
  dispatchEvent: (event: FakeEvent) => void;
  getComputedStyle: () => { backgroundColor: string };
  matchMedia: () => { matches: boolean; addEventListener: () => void; removeEventListener: () => void };
  ShipboxFeedback?: Window['ShipboxFeedback'];
}

export function installDomEnv(fetchImpl: typeof fetch): InstalledDomEnv {
  const saved = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    Node: (globalThis as Record<string, unknown>).Node,
    Element: (globalThis as Record<string, unknown>).Element,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLScriptElement: (globalThis as Record<string, unknown>).HTMLScriptElement,
    MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
  };

  const doc = new FakeDocument();
  const storage = new Map<string, string>();
  const winListeners = new Map<string, Set<Listener>>();

  const win: FakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    location: {
      pathname: '/dashboard',
      hash: '',
      href: 'http://localhost:3000/dashboard',
      origin: 'http://localhost:3000',
      assign(url: string) {
        this.pathname = url;
        this.href = `${this.origin}${url}`;
      },
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
      clear: () => {
        storage.clear();
      },
    },
    fetch: fetchImpl,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener(type: string, fn: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: FakeEvent) {
      const set = winListeners.get(event.type);
      if (!set) return;
      for (const fn of [...set]) fn(event);
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };

  Object.assign(globalThis, {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLScriptElement: FakeScriptElement,
    MutationObserver: FakeMutationObserver,
  });

  return {
    document: doc,
    window: win,
    localStorage: storage,
    uninstall() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = v;
      }
    },
  };
}
