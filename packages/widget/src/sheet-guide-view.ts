import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { BACK_ICON_SVG } from './sheet-dom.ts';

export type GuideSubTab = 'tips' | 'triage';

export interface GuidePaneCallbacks {
  readonly onBack: () => void;
  readonly onGoCompose: () => void;
  readonly i18n?: WidgetI18n;
}

interface GuideCopy {
  readonly title: string;
  readonly backAria: string;
  readonly tabTips: string;
  readonly tabTriage: string;
  readonly formula: readonly [string, string, string];
  readonly pairs: readonly { readonly bad: string; readonly good: string }[];
  readonly routeHeading: string;
  readonly routes: readonly { readonly need: string; readonly dest: string }[];
  readonly bars: readonly {
    readonly name: string;
    readonly way: string;
    readonly tag: string;
    readonly pct: number;
    readonly tier: 'zero' | 'opt' | 'full';
    readonly baseline?: boolean;
  }[];
  readonly checks: readonly string[];
  readonly footNote: string;
  readonly footCta: string;
}

const ZH_GUIDE_COPY: GuideCopy = {
  title: '使用指南',
  backAria: '返回',
  tabTips: '怎么提更准',
  tabTriage: '分诊怎么省',
  formula: ['哪里不对', '想改成什么', '圈张截图'],
  pairs: [
    {
      bad: '只传一张截图，或只写“这里有问题”',
      good: '“列表有手机号却显示无电话，希望直接展示”',
    },
    {
      bad: '“把我们店的提成计算表加到公共首页”',
      good: '照常发出来，点导诊里的「帮我创建」，几分钟生成专属小应用',
    },
    {
      bad: '同一处小改动分三四条零碎发',
      good: '相关的几个小调整写在同一条，一次改完一起验收',
    },
  ],
  routeHeading: '发到哪最合适',
  routes: [
    { need: '报错 / 数据不对 / 按钮异常', dest: '待发送 · 圈出位置自动修' },
    { need: '个人看板 / 报表 / 小工具', dest: '待发送 · 点「帮我创建」做小应用' },
    { need: '跨模块大功能 / 新业务流程', dest: '需求收集 · 写清谁用，团队可补充' },
  ],
  bars: [
    { name: '测试消息 / 回“谢谢”', way: '直接忽略', tag: '几分钱', pct: 2, tier: 'zero' },
    { name: '已有按钮不会找', way: '看图指路', tag: '几毛钱', pct: 3, tier: 'zero' },
    { name: '专属看板 / 小工具', way: '应用内建小应用', tag: '几毛～几元', pct: 6, tier: 'zero' },
    { name: '小修 / 追问微调', way: '经济档 · 带交接清单', tag: '省八成+', pct: 15, tier: 'opt' },
    { name: '常规 Bug / 局部优化', way: '标准档按难度路由', tag: '省六成+', pct: 32, tier: 'opt' },
    { name: '复杂跨模块开发', way: '高配档留给难题', tag: '基准 100%', pct: 100, tier: 'full', baseline: true },
  ],
  checks: [
    '重复反馈自动合单，开工前可拼单、顺路直接带走',
    '人工接管后只跟进原窗口，绝不后台重复派单',
    '约 80% 常规小改走零成本规则快检，免二次复审',
  ],
  footNote: '问按钮在哪或回“谢谢”只花几毛钱，放心用',
  footCta: '去提一条',
};

const EN_GUIDE_COPY: GuideCopy = {
  title: 'Guide',
  backAria: 'Back',
  tabTips: 'Write better',
  tabTriage: 'How triage saves',
  formula: ['What is off', 'Desired result', 'Screenshot'],
  pairs: [
    {
      bad: 'Screenshot only or "this looks wrong"',
      good: '"Phone exists in detail drawer but list shows empty — display it"',
    },
    {
      bad: '"Build my store-specific commission sheet on the shared home page"',
      good: 'Send it as-is and click "Create app" in the reply for a personal mini-app',
    },
    {
      bad: 'Split 4 small tweaks on the same control into separate tickets',
      good: 'Group related tweaks into one note so they ship and verify together',
    },
  ],
  routeHeading: 'Where to send',
  routes: [
    { need: 'Bugs / wrong data / broken UI', dest: 'Drafts · annotate & auto-fix' },
    { need: 'Personal dashboard / tool', dest: 'Drafts · click "Create app"' },
    { need: 'Cross-module feature / workflow', dest: 'Requests · shared backlog' },
  ],
  bars: [
    { name: 'Test noise / "thanks"', way: 'Filtered out', tag: '< 1%', pct: 2, tier: 'zero' },
    { name: 'Existing button how-to', way: 'Direct reply', tag: '< 1%', pct: 3, tier: 'zero' },
    { name: 'Personal dashboard / tool', way: 'In-app mini-app', tag: '~2–5%', pct: 6, tier: 'zero' },
    { name: 'Small fix / follow-up tweak', way: 'Economy + handoff', tag: '~10–15%', pct: 15, tier: 'opt' },
    { name: 'Routine bug / local feature', way: 'Standard tier', tag: '~25–35%', pct: 32, tier: 'opt' },
    { name: 'Complex cross-module work', way: 'Heavy flagship tier', tag: '100% base', pct: 100, tier: 'full', baseline: true },
  ],
  checks: [
    'Duplicates merge automatically; compatible queued tweaks pair before coding',
    'Human-owned threads never spawn duplicate background workers',
    '~80% of routine diffs pass zero-token rule checks without a second AI review',
  ],
  footNote: 'Quick questions or "thanks" cost pennies — feel free to send.',
  footCta: 'Start feedback',
};

export const HELP_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.35"/>'
  + '<path d="M6.25 6.35C6.45 5.45 7.15 4.95 8.05 4.95C9.05 4.95 9.75 5.55 9.75 6.4C9.75 7.1 9.3 7.55 8.65 7.9C8.15 8.15 7.95 8.45 7.95 9.05" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>'
  + '<circle cx="8" cy="11.2" r="0.8" fill="currentColor"/></svg>';

export class GuidePaneController {
  readonly paneEl: HTMLDivElement;
  private activeSub: GuideSubTab = 'tips';
  private readonly subBtns: HTMLButtonElement[];
  private readonly panelTips: HTMLDivElement;
  private readonly panelTriage: HTMLDivElement;

  constructor(private readonly cb: GuidePaneCallbacks) {
    const i18n = cb.i18n ?? DEFAULT_WIDGET_I18N;
    const copy = i18n.locale === 'en' ? EN_GUIDE_COPY : ZH_GUIDE_COPY;

    this.paneEl = document.createElement('div');
    this.paneEl.className = 'sb-pane';
    this.paneEl.setAttribute('data-pane', 'guide');

    const pairsHtml = copy.pairs
      .map(
        (p) =>
          '<div class="sb-guide-pair">'
          + `<div class="sb-guide-line bad"><span class="sb-guide-mark" aria-hidden="true">✕</span><span>${escapeHtml(p.bad)}</span></div>`
          + `<div class="sb-guide-line good"><span class="sb-guide-mark" aria-hidden="true">✓</span><span>${escapeHtml(p.good)}</span></div>`
          + '</div>',
      )
      .join('');

    const routesHtml = copy.routes
      .map(
        (r) =>
          '<div class="sb-guide-route-row">'
          + `<span class="sb-guide-route-need">${escapeHtml(r.need)}</span>`
          + `<span class="sb-guide-route-dest">${escapeHtml(r.dest)}</span>`
          + '</div>',
      )
      .join('');

    const barsHtml = copy.bars
      .map(
        (b) =>
          `<div class="sb-guide-bar-item${b.baseline ? ' baseline' : ''}">`
          + '<div class="sb-guide-bar-top">'
          + `<span class="sb-guide-bar-name">${escapeHtml(b.name)}<span class="sb-guide-bar-way">${escapeHtml(b.way)}</span></span>`
          + `<span class="sb-guide-bar-tag${b.tier === 'zero' ? ' good' : ''}">${escapeHtml(b.tag)}</span>`
          + '</div>'
          + `<div class="sb-guide-bar-track"><div class="sb-guide-bar-fill tier-${b.tier}" style="width:${b.pct}%"></div></div>`
          + '</div>',
      )
      .join('');

    const checksHtml = copy.checks.map((line) => `<li><span>${escapeHtml(line)}</span></li>`).join('');

    this.paneEl.innerHTML =
      '<div class="sb-guide-head">'
      + `<button type="button" class="sb-back" data-act="guide-back" aria-label="${escapeHtml(copy.backAria)}">${BACK_ICON_SVG}</button>`
      + `<div class="sb-guide-head-title">${escapeHtml(copy.title)}</div>`
      + '</div>'
      + '<div class="sb-guide-seg-bar">'
      + '<div class="sb-scope-seg" role="tablist">'
      + `<button type="button" class="sb-scope-btn active" data-guide-sub="tips" role="tab" aria-selected="true">${escapeHtml(copy.tabTips)}</button>`
      + `<button type="button" class="sb-scope-btn" data-guide-sub="triage" role="tab" aria-selected="false">${escapeHtml(copy.tabTriage)}</button>`
      + '</div></div>'
      + '<div class="sb-scroll sb-guide-scroll">'
      + '<div class="sb-guide-panel active" data-guide-panel="tips">'
      + '<div class="sb-guide-formula">'
      + `<span class="sb-guide-formula-step">${escapeHtml(copy.formula[0])}</span>`
      + '<span class="sb-guide-formula-plus" aria-hidden="true">+</span>'
      + `<span class="sb-guide-formula-step">${escapeHtml(copy.formula[1])}</span>`
      + '<span class="sb-guide-formula-plus" aria-hidden="true">+</span>'
      + `<span class="sb-guide-formula-step">${escapeHtml(copy.formula[2])}</span>`
      + '</div>'
      + `<div class="sb-guide-list">${pairsHtml}</div>`
      + `<div class="sb-guide-section-title">${escapeHtml(copy.routeHeading)}</div>`
      + `<div class="sb-guide-routes">${routesHtml}</div>`
      + '</div>'
      + '<div class="sb-guide-panel" data-guide-panel="triage">'
      + `<div class="sb-guide-bars">${barsHtml}</div>`
      + `<ul class="sb-guide-checks">${checksHtml}</ul>`
      + '</div>'
      + '</div>'
      + '<div class="sb-guide-foot">'
      + `<span class="sb-guide-foot-note">${escapeHtml(copy.footNote)}</span>`
      + `<button type="button" class="sb-btn-primary sb-btn-compact" data-act="guide-compose">${escapeHtml(copy.footCta)}</button>`
      + '</div>';

    this.subBtns = Array.from(this.paneEl.querySelectorAll('[data-guide-sub]')) as HTMLButtonElement[];
    this.panelTips = this.paneEl.querySelector('[data-guide-panel="tips"]') as HTMLDivElement;
    this.panelTriage = this.paneEl.querySelector('[data-guide-panel="triage"]') as HTMLDivElement;

    (this.paneEl.querySelector('[data-act="guide-back"]') as HTMLButtonElement).addEventListener('click', () => this.cb.onBack());
    (this.paneEl.querySelector('[data-act="guide-compose"]') as HTMLButtonElement).addEventListener('click', () => this.cb.onGoCompose());
    for (const btn of this.subBtns) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.guideSub as GuideSubTab;
        if (next) this.setSubTab(next);
      });
    }
  }

  setSubTab(tab: GuideSubTab): void {
    this.activeSub = tab;
    for (const btn of this.subBtns) {
      const active = btn.dataset.guideSub === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    this.panelTips.classList.toggle('active', tab === 'tips');
    this.panelTriage.classList.toggle('active', tab === 'triage');
  }

  getSubTab(): GuideSubTab {
    return this.activeSub;
  }
}
