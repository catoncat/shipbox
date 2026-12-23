// Synchronous DOM subset used by widget tests. Layout and pixels belong to the Chrome smoke test.
type Listener = (event: FakeEvent) => void;

export class FakeEvent {
  target: Events | null = null;
  currentTarget: Events | null = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(readonly type: string, readonly bubbles = true) {}

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

class Events {
  private readonly listeners = new Map<string, Set<Listener>>();
  parentNode: FakeNode | null = null;

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this;
    for (let cur: Events | null = this; cur; cur = cur.parentNode) {
      event.currentTarget = cur;
      const listeners = cur.listeners.get(event.type);
      if (listeners) for (const fn of [...listeners]) fn(event);
      if (!event.bubbles || event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }
}

class FakeNode extends Events {
  readonly childNodes: FakeNode[] = [];

  constructor(private text = '') {
    super();
  }

  get isConnected(): boolean {
    if (this instanceof FakeDocument) return true;
    if (this instanceof FakeShadowRoot) return this.host.isConnected;
    return this.parentNode?.isConnected ?? false;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  appendChild<T extends FakeNode>(node: T): T {
    node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  append(...nodes: (FakeNode | string)[]) {
    for (const item of nodes) this.appendChild(typeof item === 'string' ? new FakeNode(item) : item);
  }

  removeChild<T extends FakeNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  get textContent(): string {
    return this.text + this.childNodes.map(n => n.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    this.text = String(value);
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches = selectorMatcher(selector);
    const found: FakeElement[] = [];
    function visit(parent: FakeNode) {
      for (const child of parent.children) {
        if (matches(child)) found.push(child);
        visit(child);
      }
    }
    visit(this);
    return found;
  }
}

// Only tags, classes, attributes and descendants are needed in the widget's shadow tree.
function simpleMatcher(selector: string) {
  const tag = selector.match(/^[\w-]+/)?.[0]?.toUpperCase();
  const tokens = [...selector.matchAll(/\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)];
  return (el: FakeElement) => {
    if (tag && el.tagName !== tag) return false;
    return tokens.every(([, cls, name, value]) => {
      if (cls) return el.classList.contains(cls);
      return value === undefined ? el.hasAttribute(name!) : el.getAttribute(name!) === value;
    });
  };
}

function selectorMatcher(selector: string) {
  const alternatives = selector.split(',').map(part => part.trim().split(/\s+/).reverse().map(simpleMatcher));
  return (el: FakeElement) => alternatives.some(([self, ...ancestors]) => {
    if (!self!(el)) return false;
    let cur = el.parentNode;
    for (const matches of ancestors) {
      while (cur && !(cur instanceof FakeElement && matches(cur))) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'path', 'circle']);

function decodeBasicEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHtmlInto(parent: FakeElement, html: string, document: FakeDocument) {
  const stack = [parent];
  const tags = /<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  for (const [, closing, opening, attrs, selfClosing, text] of html.matchAll(tags)) {
    if (closing) {
      const index = stack.findLastIndex(el => el.tagName === closing.toUpperCase());
      if (index > 0) stack.length = index;
    } else if (opening) {
      const el = document.createElement(opening);
      const attributes = /([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      for (const [, key, double, single, bare] of (attrs ?? '').matchAll(attributes)) {
        el.setAttribute(key!, decodeBasicEntities(double ?? single ?? bare ?? ''));
      }
      stack.at(-1)!.appendChild(el);
      if (!selfClosing && !VOID_TAGS.has(opening.toLowerCase())) stack.push(el);
    } else if (text) {
      stack.at(-1)!.append(decodeBasicEntities(text));
    }
  }
}

class FakeClassList extends Set<string> {
  constructor(private readonly attrs: Map<string, string>) {
    super();
  }

  override add(...tokens: string[]) {
    for (const token of tokens) super.add(token);
    this.attrs.set('class', [...this].join(' '));
    return this;
  }

  remove(...tokens: string[]) {
    for (const token of tokens) this.delete(token);
    this.attrs.set('class', [...this].join(' '));
  }

  contains(token: string) {
    return this.has(token);
  }

  toggle(token: string, force = !this.has(token)) {
    if (force) this.add(token);
    else this.remove(token);
    return force;
  }
}

class FakeShadowRoot extends FakeNode {
  activeElement: FakeElement | null = null;
  constructor(readonly host: FakeElement) {
    super();
  }
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList(this.attributes);
  readonly dataset: Record<string, string> = {};
  shadowRoot: FakeShadowRoot | null = null;

  value = '';
  disabled = false;
  type = '';
  hidden = false;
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

  get src(): string {
    return this.attributes.get('src') ?? '';
  }

  set src(val: string) {
    this.attributes.set('src', String(val));
  }

  constructor(tagName: string, private readonly ownerDocument: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(val: string) {
    this.setAttribute('class', val);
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
      this.classList.clear();
      this.classList.add(...value.split(/\s+/).filter(Boolean));
    } else if (key.startsWith('data-')) {
      const prop = key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[prop] = value;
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
    if (key === 'class') this.classList.clear();
    if (key === 'disabled') this.disabled = false;
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.hasAttribute(name) : Boolean(force);
    if (next) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return next;
  }

  set innerHTML(html: string) {
    this.textContent = '';
    if (html) parseHtmlInto(this, html, this.ownerDocument);
  }

  attachShadow(_init: { mode: 'open' | 'closed' }): FakeShadowRoot {
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }

  closest(selector: string): FakeElement | null {
    const matches = selectorMatcher(selector);
    for (let el: FakeNode | null = this; el instanceof FakeElement; el = el.parentNode) {
      if (matches(el)) return el;
    }
    return null;
  }

  click() {
    if (!this.disabled) this.dispatchEvent(new FakeEvent('click'));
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
    return kind === '2d' ? { fillRect() {}, strokeRect() {}, drawImage() {} } : null;
  }

  toDataURL(): string {
    return 'data:image/png;base64,';
  }
}

class FakeScriptElement extends FakeElement {}

class FakeDocument extends FakeNode {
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

  createTextNode(text: string) {
    return new FakeNode(text);
  }
}

class FakeMutationObserver {
  observe(): void {}
  disconnect(): void {}
}

export function installDomEnv(fetchImpl: typeof fetch) {
  const doc = new FakeDocument();
  const storage = new Map<string, string>();
  const win = Object.assign(new Events(), {
    ShipboxFeedback: undefined as Window['ShipboxFeedback'],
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
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
    fetch: fetchImpl,
    setTimeout, clearTimeout, setInterval, clearInterval,
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });

  const globals = {
    window: win,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLScriptElement: FakeScriptElement,
    MutationObserver: FakeMutationObserver,
  };
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);

  return {
    document: doc,
    window: win,
    localStorage: storage,
    listenerCount: (type: string) => win.listenerCount(type),
    uninstall() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}
