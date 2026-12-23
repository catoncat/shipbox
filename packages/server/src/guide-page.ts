const GUIDE_PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>反馈分诊与提需求指南</title>
  <style>
    :root {
      --bg: #f8f8f6;
      --surface: #ffffff;
      --tint: #f3f3ef;
      --ink: #111110;
      --ink-2: #4c4b47;
      --muted: #76756f;
      --line: rgba(17, 17, 16, 0.085);
      --line-strong: rgba(17, 17, 16, 0.16);
      --c-zero: #1baf7a;
      --c-opt: #2a78d6;
      --c-opt-soft: rgba(42, 120, 214, 0.16);
      --c-full: #eb6834;
      --c-full-soft: rgba(235, 104, 52, 0.16);
      --c-good-ink: #006300;
      --c-good-bg: #f2f9f5;
      --c-good-line: rgba(0, 99, 0, 0.13);
      --c-bad: #c04447;
      --h2: 1.1875rem;
      --body: 0.9375rem;
      --sm: 0.8125rem;
      --xs: 0.75rem;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html {
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body { margin: 0; font-size: var(--body); line-height: 1.6; }
    .nowrap { white-space: nowrap; }

    .wrap { max-width: 920px; margin: 0 auto; padding: 38px 20px 52px; }

    /* Header */
    .head {
      display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between;
      gap: 20px 28px; padding-bottom: 24px; border-bottom: 1px solid var(--line);
    }
    .head-main { max-width: 500px; }
    h1 {
      margin: 0 0 6px; font-size: clamp(1.65rem, 3.4vw, 2.1rem); font-weight: 700;
      line-height: 1.18; text-wrap: balance;
    }
    .sub { margin: 0; font-size: var(--body); color: var(--ink-2); text-wrap: pretty; }
    .metrics { display: grid; grid-template-columns: repeat(3, auto); align-items: stretch; }
    .metric {
      display: flex; flex-direction: column; justify-content: center;
      padding: 0 18px; border-left: 1px solid var(--line);
    }
    .metric:first-child { padding-left: 0; border-left: 0; }
    .metric:last-child { padding-right: 0; }
    .metric-val {
      font-size: 1.35rem; font-weight: 700; line-height: 1.18; white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .metric-val.good { color: var(--c-good-ink); }
    .metric-key { font-size: var(--xs); color: var(--muted); margin-top: 3px; white-space: nowrap; }

    section { margin-top: 34px; }
    .sec-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 10px 14px; margin-bottom: 12px;
    }
    h2 { margin: 0; font-size: var(--h2); font-weight: 700; text-wrap: balance; }

    .frame {
      background: var(--surface); border: 1px solid var(--line); border-radius: 14px; overflow: hidden;
    }

    /* Section 1: Scenario Switcher */
    .tabs {
      display: grid; grid-template-columns: repeat(6, minmax(0, 1fr));
      background: var(--tint); border-bottom: 1px solid var(--line);
    }
    .tab {
      appearance: none; border: 0; border-right: 1px solid var(--line); background: transparent;
      padding: 11px 6px; font-family: inherit; font-size: var(--sm); font-weight: 500;
      color: var(--ink-2); cursor: pointer; position: relative; white-space: nowrap;
      transition: background-color 140ms ease-out, color 140ms ease-out;
    }
    .tab:last-child { border-right: 0; }
    .tab:hover { color: var(--ink); background: rgba(255, 255, 255, 0.55); }
    .tab[aria-selected="true"] { background: var(--surface); color: var(--ink); font-weight: 600; }
    .tab[aria-selected="true"]::after {
      content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--c-opt);
    }
    .tab:focus-visible { outline: 2px solid var(--c-opt); outline-offset: -2px; }

    .stage {
      display: grid; grid-template-columns: 1.25fr 1fr; gap: 26px; padding: 24px 26px; align-items: center;
      transition: opacity 130ms ease-out;
    }
    .stage.updating { opacity: 0.4; }
    .quote {
      background: var(--tint); border-radius: 4px 12px 12px 12px; padding: 11px 15px;
      font-size: var(--body); font-weight: 500; color: var(--ink); line-height: 1.5; text-wrap: pretty;
    }
    .route-row {
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 11px 0 8px 4px;
      font-size: var(--sm); color: var(--muted); font-weight: 600;
    }
    .tier-pill {
      display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
      background: var(--tint); color: var(--ink-2); font-size: var(--xs); font-weight: 600;
    }
    .tier-dot { width: 7px; height: 7px; border-radius: 2px; flex: none; }
    .verdict-title { margin: 0 0 4px; font-size: var(--body); font-weight: 700; color: var(--ink); }
    .verdict-desc { margin: 0; font-size: var(--sm); color: var(--ink-2); line-height: 1.58; text-wrap: pretty; }

    .cost-box {
      background: var(--c-good-bg); border: 1px solid var(--c-good-line); border-radius: 12px;
      padding: 18px 20px; display: flex; flex-direction: column; gap: 14px;
    }
    .cost-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
    .cost-big {
      font-size: 1.75rem; font-weight: 700; line-height: 1.1; color: var(--ink);
      white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .cost-save {
      font-size: var(--xs); font-weight: 700; color: var(--c-good-ink);
      background: rgba(0, 99, 0, 0.08); padding: 3px 8px; border-radius: 999px; white-space: nowrap;
    }
    .cmp-list { display: flex; flex-direction: column; gap: 10px; }
    .cmp-row { display: flex; flex-direction: column; gap: 5px; }
    .cmp-meta {
      display: flex; justify-content: space-between; gap: 10px; font-size: var(--sm);
      color: var(--ink-2); font-variant-numeric: tabular-nums;
    }
    .cmp-meta strong { color: var(--ink); font-weight: 600; white-space: nowrap; }
    .track { height: 7px; border-radius: 999px; background: rgba(17, 17, 16, 0.08); overflow: hidden; }
    .fill {
      height: 100%; width: 100%; border-radius: 999px; transform-origin: left center;
      transition: transform 180ms ease-out;
    }

    /* Section 2: Cost Ladder & Table */
    .seg {
      display: inline-flex; background: var(--tint); border: 1px solid var(--line); border-radius: 8px; padding: 2px;
    }
    .seg button {
      appearance: none; border: 0; background: transparent; padding: 4px 11px; border-radius: 6px;
      font-family: inherit; font-size: var(--sm); font-weight: 500; color: var(--ink-2); cursor: pointer;
    }
    .seg button[aria-pressed="true"] {
      background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(17, 17, 16, 0.08);
    }

    .chart-body { padding: 20px 24px 22px; position: relative; }
    .band-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 8px 14px; margin-bottom: 10px; font-size: var(--sm); color: var(--ink-2);
    }
    .band-title { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; color: var(--ink); }
    .band-note { font-size: var(--xs); color: var(--muted); }
    .swatch { width: 9px; height: 9px; border-radius: 2px; flex: none; display: inline-block; }

    /* Band A: Zero-code strip (replaces microscopic 4px nubs) */
    .zero-strip {
      display: grid; grid-template-columns: repeat(5, minmax(0, 1fr));
      border: 1px solid var(--line); border-radius: 10px; overflow: hidden; margin-bottom: 22px;
    }
    .z-cell {
      padding: 11px 12px; border-right: 1px solid var(--line); background: var(--surface);
      display: flex; flex-direction: column; gap: 3px; cursor: pointer;
      transition: background-color 140ms ease-out;
    }
    .z-cell:last-child { border-right: 0; }
    .z-cell:hover, .z-cell:focus-visible { background: var(--c-good-bg); outline: none; }
    .z-val {
      font-size: 0.95rem; font-weight: 700; color: var(--c-good-ink); white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .z-meta { display: flex; flex-direction: column; gap: 2px; }
    .z-name { font-size: var(--xs); font-weight: 600; color: var(--ink); line-height: 1.35; }
    .z-sub { font-size: var(--xs); color: var(--muted); line-height: 1.35; }

    /* Band B: True-scale code-change range bars */
    .legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: var(--xs); color: var(--ink-2); }
    .legend-it { display: inline-flex; align-items: center; gap: 6px; }
    .bars { display: flex; flex-direction: column; gap: 6px; }
    .bar-row {
      display: grid; grid-template-columns: 272px 1fr 112px; align-items: center; gap: 14px;
      padding: 8px 8px; margin: 0 -8px; border-radius: 8px; cursor: pointer;
      transition: background-color 140ms ease-out;
    }
    .bar-row:hover, .bar-row:focus-visible { background: var(--tint); outline: none; }
    .bar-row.extra {
      margin-top: 4px; padding-top: 12px; border-top: 1px dashed var(--line-strong); border-radius: 0 0 8px 8px;
    }
    .bar-label { display: flex; flex-direction: column; gap: 1px; }
    .bar-name { font-size: var(--sm); font-weight: 600; color: var(--ink); line-height: 1.35; }
    .bar-sub { font-size: var(--xs); color: var(--muted); line-height: 1.35; }
    .bar-lane { position: relative; height: 18px; display: flex; align-items: center; }
    .bar-grid {
      position: absolute; inset: 0; border-left: 1px solid var(--line-strong); pointer-events: none;
      background-image: linear-gradient(
        to right,
        transparent calc(25% - 1px), rgba(17, 17, 16, 0.06) 25%, transparent 25%,
        transparent calc(50% - 1px), rgba(17, 17, 16, 0.06) 50%, transparent 50%,
        transparent calc(75% - 1px), rgba(17, 17, 16, 0.06) 75%, transparent 75%,
        transparent calc(100% - 1px), rgba(17, 17, 16, 0.08) 100%
      );
    }
    .bar-lead { position: absolute; left: 0; height: 8px; border-radius: 0 4px 4px 0; }
    .bar-range { position: absolute; height: 10px; border-radius: 4px; }
    .bar-range.has-tail { border-radius: 4px 0 0 4px; }
    .bar-tail {
      position: absolute; right: 0; width: 10%; height: 10px; border-radius: 0 4px 4px 0;
      background: repeating-linear-gradient(90deg, var(--c-full) 0 4px, transparent 4px 7px);
    }
    .bar-val {
      text-align: right; font-size: var(--sm); font-weight: 700; color: var(--ink);
      white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .axis {
      display: grid; grid-template-columns: 272px 1fr 112px; gap: 14px; margin-top: 6px;
      font-size: var(--xs); color: var(--muted); font-variant-numeric: tabular-nums;
    }
    .ticks { display: flex; justify-content: space-between; }

    .tip {
      position: absolute; z-index: 20; pointer-events: none; background: #141413; color: #ffffff;
      border-radius: 8px; padding: 9px 12px; font-size: var(--xs); line-height: 1.55; max-width: 290px;
      box-shadow: 0 10px 24px rgba(17, 17, 16, 0.18); opacity: 0; transform: translateY(4px);
      transition: opacity 120ms ease-out, transform 120ms ease-out;
    }
    .tip.show { opacity: 1; transform: translateY(0); }
    .tip strong { display: block; margin-bottom: 2px; font-size: var(--sm); }

    .tbl-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: var(--sm); font-variant-numeric: tabular-nums; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); }
    th { color: var(--muted); font-weight: 600; font-size: var(--xs); }
    th.num, td.num { text-align: right; white-space: nowrap; }
    .dot { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 7px; vertical-align: middle; }
    .hidden { display: none; }

    .guards {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid var(--line); background: var(--tint);
    }
    .guard {
      padding: 13px 18px; border-right: 1px solid var(--line); font-size: var(--xs); color: var(--ink-2);
      display: flex; flex-direction: column; gap: 2px;
    }
    .guard:last-child { border-right: 0; }
    .guard strong { font-size: var(--sm); color: var(--ink); font-weight: 600; }

    /* Section 3: How to Ask */
    .formula { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: var(--xs); }
    .f-chip {
      padding: 3px 9px; border-radius: 999px; background: var(--surface); border: 1px solid var(--line-strong);
      color: var(--ink); font-weight: 600; white-space: nowrap;
    }
    .f-plus { color: var(--muted); font-weight: 600; }

    .pairs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .pair {
      padding: 18px 20px; border-right: 1px solid var(--line);
      display: flex; flex-direction: column; gap: 11px;
    }
    .pair:last-child { border-right: 0; }
    .pair-tag { font-size: var(--xs); font-weight: 600; color: var(--muted); }
    .ex { display: flex; align-items: flex-start; gap: 8px; font-size: var(--sm); line-height: 1.5; text-wrap: pretty; }
    .ex.bad { color: var(--muted); }
    .ex.good { color: var(--ink); font-weight: 500; }
    .mark { flex: none; font-weight: 700; width: 14px; }
    .ex.bad .mark { color: var(--c-bad); }
    .ex.good .mark { color: var(--c-good-ink); }

    .channels {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid var(--line); background: var(--tint);
    }
    .ch {
      padding: 14px 18px; border-right: 1px solid var(--line);
      display: flex; flex-direction: column; gap: 4px;
    }
    .ch:last-child { border-right: 0; }
    .ch-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .ch-need { font-size: var(--sm); font-weight: 600; color: var(--ink); }
    .ch-badge {
      flex: none; padding: 1px 7px; border-radius: 5px; background: var(--surface);
      border: 1px solid var(--line-strong); font-size: var(--xs); font-weight: 600; color: var(--ink-2); white-space: nowrap;
    }
    .ch-badge.good { color: var(--c-good-ink); border-color: var(--c-good-line); background: var(--c-good-bg); }
    .ch-dest { font-size: var(--xs); color: var(--ink-2); line-height: 1.48; text-wrap: pretty; }

    footer {
      margin-top: 22px; font-size: var(--xs); color: var(--muted);
      display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px;
    }

    @media (max-width: 820px) {
      .tabs { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .tab:nth-child(3) { border-right: 0; }
      .tab:nth-child(-n+3) { border-bottom: 1px solid var(--line); }
      .zero-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .z-cell { border-bottom: 1px solid var(--line); }
      .z-cell:nth-child(2n) { border-right: 0; }
      .z-cell:last-child {
        grid-column: 1 / -1; border-right: 0; border-bottom: 0;
        flex-direction: row; align-items: baseline; justify-content: space-between; gap: 10px;
      }
      .z-cell:last-child .z-meta { display: flex; flex-direction: column; gap: 1px; }
      .z-cell:last-child .z-val { order: 2; }
      .stage, .guards, .pairs, .channels { grid-template-columns: 1fr; }
      .guard, .pair, .ch { border-right: 0; border-bottom: 1px solid var(--line); }
      .guard:last-child, .pair:last-child, .ch:last-child { border-bottom: 0; }
    }
    @media (max-width: 620px) {
      .wrap { padding: 24px 14px 40px; }
      .metrics { width: 100%; grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .metric { padding: 0 10px; }
      .metric-val { font-size: 1.1rem; }
      .stage { padding: 18px 16px; gap: 18px; }
      .chart-body { padding: 16px; }
      .bar-row { grid-template-columns: 1fr 98px; gap: 6px 10px; }
      .bar-lane { grid-column: 1 / -1; order: 3; }
      .axis { grid-template-columns: 1fr; }
      .axis > span:first-child, .axis > span:last-child { display: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; }
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="head">
      <div class="head-main">
        <h1>反馈分诊与提需求指南</h1>
        <p class="sub">先分诊再分流，按难度匹配算力，能不动主代码的绝不硬改。</p>
      </div>
      <div class="metrics">
        <div class="metric">
          <span class="metric-val good">¥0.05～0.5</span>
          <span class="metric-key">拦截 · 看图指路</span>
        </div>
        <div class="metric">
          <span class="metric-val good">¥0.5～3</span>
          <span class="metric-key">应用内小应用</span>
        </div>
        <div class="metric">
          <span class="metric-val">¥8～35</span>
          <span class="metric-key">经济档 · 标准档</span>
        </div>
      </div>
    </header>

    <section aria-labelledby="h-sim">
      <div class="sec-head">
        <h2 id="h-sim">真实场景分流</h2>
      </div>
      <div class="frame">
        <div class="tabs" role="tablist">
          <button class="tab" role="tab" aria-selected="true" data-k="miniapp">专属小应用</button>
          <button class="tab" role="tab" aria-selected="false" data-k="thanks">回“谢谢”</button>
          <button class="tab" role="tab" aria-selected="false" data-k="howto">找不到按钮</button>
          <button class="tab" role="tab" aria-selected="false" data-k="economy">局部小修</button>
          <button class="tab" role="tab" aria-selected="false" data-k="standard">常规 Bug/优化</button>
          <button class="tab" role="tab" aria-selected="false" data-k="reopen">追问微调</button>
        </div>
        <div class="stage" id="stage" role="tabpanel">
          <div>
            <div class="quote" id="sQuote"></div>
            <div class="route-row">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
              <span id="sRoute"></span>
              <span class="tier-pill"><span class="tier-dot" id="sTierDot"></span><span id="sTier"></span></span>
            </div>
            <p class="verdict-title" id="sTitle"></p>
            <p class="verdict-desc" id="sDesc"></p>
          </div>
          <div class="cost-box">
            <div class="cost-top">
              <span class="cost-big" id="sCost"></span>
              <span class="cost-save" id="sSave"></span>
            </div>
            <div class="cmp-list">
              <div class="cmp-row">
                <div class="cmp-meta"><span>分诊优化后</span><strong id="sNowPct"></strong></div>
                <div class="track"><div class="fill" id="sBarNow"></div></div>
              </div>
              <div class="cmp-row">
                <div class="cmp-meta"><span>直接派高配主力</span><strong>单轮 ¥50～100</strong></div>
                <div class="track"><div class="fill" style="transform:scaleX(1);background:var(--c-full)"></div></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-chart">
      <div class="sec-head">
        <h2 id="h-chart">不同反馈大概花多少钱</h2>
        <div class="seg" role="group" aria-label="视图切换">
          <button type="button" id="vChart" aria-pressed="true">费用阶梯</button>
          <button type="button" id="vTable" aria-pressed="false">明细表</button>
        </div>
      </div>
      <div class="frame">
        <div class="chart-body" id="chartBody">
          <div id="chartView">
            <div class="band-head">
              <span class="band-title"><span class="swatch" style="background:var(--c-zero)"></span>不动主代码（¥0.05～¥3）</span>
              <span class="band-note">能拦截、指路或做小应用的，零主代码改动</span>
            </div>
            <div class="zero-strip" id="zeroStrip"></div>

            <div class="band-head">
              <span class="band-title">真正改代码 · 按难度分 3 档</span>
              <div class="legend">
                <span class="legend-it"><span class="swatch" style="background:var(--c-opt)"></span>经济 / 标准档</span>
                <span class="legend-it"><span class="swatch" style="background:var(--c-full)"></span>复杂高配 / 多轮大改</span>
              </div>
            </div>
            <div class="bars" id="bars"></div>
            <div class="axis" aria-hidden="true">
              <span></span>
              <div class="ticks"><span>¥0</span><span>¥25</span><span>¥50</span><span>¥75</span><span>¥100+</span></div>
              <span></span>
            </div>
          </div>
          <div class="tbl-wrap hidden" id="tblWrap">
            <table>
              <thead>
                <tr><th>反馈类型</th><th>处理方式</th><th class="num">大概花费</th><th class="num">较单轮高配</th></tr>
              </thead>
              <tbody id="tbody"></tbody>
            </table>
          </div>
          <div class="tip" id="tip" role="tooltip"></div>
        </div>
        <div class="guards">
          <div class="guard"><strong>合单拼单</strong>重复自动合并，开工前顺路拼单</div>
          <div class="guard"><strong>人工不抢单</strong>交人工后只跟原窗口，绝不重派</div>
          <div class="guard"><strong>明细可追溯</strong>常规免二次复审，高单自动写明原因</div>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-tips">
      <div class="sec-head">
        <h2 id="h-tips">怎么提，改得最快最准</h2>
        <div class="formula" aria-label="提需求公式">
          <span class="f-chip">哪里不对</span><span class="f-plus">+</span><span class="f-chip">想改成什么</span><span class="f-plus">+</span><span class="f-chip">圈张截图</span>
        </div>
      </div>
      <div class="frame">
        <div class="pairs">
          <div class="pair">
            <span class="pair-tag">报问题</span>
            <div class="ex bad"><span class="mark">✕</span><span>只传截图，或只写“这里不对”</span></div>
            <div class="ex good"><span class="mark">✓</span><span>“列表漏显手机号，希望直接展示”</span></div>
          </div>
          <div class="pair">
            <span class="pair-tag">要看板 / 报表</span>
            <div class="ex bad"><span class="mark">✕</span><span>“把我们店的提成计算表加到全员首页”</span></div>
            <div class="ex good"><span class="mark">✓</span><span>照常发出，点<span class="nowrap">「帮我创建」</span>一键生成个人小应用</span></div>
          </div>
          <div class="pair">
            <span class="pair-tag">多处小微调</span>
            <div class="ex bad"><span class="mark">✕</span><span>同一页面的三四处微调分几条零碎发</span></div>
            <div class="ex good"><span class="mark">✓</span><span>同类小改合发一条，一次改完一起验收</span></div>
          </div>
        </div>
        <div class="channels">
          <div class="ch">
            <div class="ch-top"><span class="ch-need">报错 · 数据不对 · 按钮异常</span><span class="ch-badge">待发送</span></div>
            <span class="ch-dest">框选截图直接发，自动分档排查并修复上线</span>
          </div>
          <div class="ch">
            <div class="ch-top"><span class="ch-need">个人看板 · 报表 · 小工具</span><span class="ch-badge good">帮我创建</span></div>
            <span class="ch-dest">点回复一键生成，¥0.5～3 做好还能随时改</span>
          </div>
          <div class="ch">
            <div class="ch-top"><span class="ch-need">跨模块大功能 · 新流程</span><span class="ch-badge">需求收集</span></div>
            <span class="ch-dest">写清谁用与场景，团队一起补充再排期</span>
          </div>
        </div>
      </div>
    </section>

    <footer>
      <span>问按钮在哪或回“谢谢”只花几分到几毛，放心使用反馈入口</span>
      <span>把高配算力留给真正复杂的硬骨头，每一笔投入都清晰可查</span>
    </footer>
  </main>

  <script>
    const SCENARIOS = {
      miniapp: {
        quote: "“帮我做一个看自己门店达成进度和奖励的专属小看板”",
        route: "导流到应用内建小应用",
        tier: "不动主代码",
        title: "不动主系统代码，几分钟生成专属小应用",
        desc: "导诊直接给出方案卡，点「帮我创建」即可沿用你的权限搭好；全员共用也能一键转平台开发。",
        cost: "¥0.5～3",
        save: "省 95%+",
        nowPct: "约 ¥0.5～3",
        ratio: 0.04,
        color: "var(--c-zero)"
      },
      thanks: {
        quote: "“收到谢谢！已经好了” / “测试一下”",
        route: "导诊直接拦截",
        tier: "不动主代码",
        title: "识别为寒暄或测试，不唤醒开发 AI",
        desc: "几分钱完成判断并结束流程，开发消耗为 ¥0，已自动拦截 57 次无效触发。",
        cost: "约 ¥0.05",
        save: "省 99%+",
        nowPct: "约 ¥0.05（开发 ¥0）",
        ratio: 0.02,
        color: "var(--c-zero)"
      },
      howto: {
        quote: "“我只想看网络渠道客户，不想看全部”",
        route: "导诊看图指路",
        tier: "不动主代码",
        title: "页面本来就有筛选按钮，直接回复怎么点",
        desc: "看一眼截图即可指出按钮位置，几秒钟解决疑问，不用改一行代码。",
        cost: "约 ¥0.34",
        save: "省 99%+",
        nowPct: "约 ¥0.34（开发 ¥0）",
        ratio: 0.025,
        color: "var(--c-zero)"
      },
      economy: {
        quote: "“列表有手机号却显示无电话” / “默认选项改成全部”",
        route: "派轻量经济档修复",
        tier: "经济档",
        title: "边界锁死的小改动，绝不杀鸡用牛刀",
        desc: "改文案、调默认项、补静态映射等明确小改，自动走轻量经济档修好上线（实测 ¥10～15）。",
        cost: "¥10～15",
        save: "省七八成",
        nowPct: "约 ¥10～15",
        ratio: 0.16,
        color: "var(--c-opt)"
      },
      standard: {
        quote: "“预约列表加显示追踪人” / “排查某筛选条件没生效”",
        route: "派常规标准档处理",
        tier: "标准档",
        title: "常规修 Bug 与局部功能优化，不再一刀切进高配",
        desc: "按实际复杂度路由，大多数常规 Bug 排查和局部功能改进走标准档即可稳稳交付（实测均价约 ¥18～30）。",
        cost: "¥15～35",
        save: "省六成+",
        nowPct: "约 ¥15～35",
        ratio: 0.34,
        color: "var(--c-opt)"
      },
      reopen: {
        quote: "“刚上线的统计口径，顺手再补两家合作医院”",
        route: "附交接清单 · 追问降档直改",
        tier: "经济档",
        title: "递上历史改动清单并重新降档，不沿用原高配",
        desc: "续跑不再死继首轮高配模型，而是结合上次改动清单按本次追问范围重评降档（实测低至 ¥8.37）。",
        cost: "¥8～15",
        save: "省八成+",
        nowPct: "约 ¥8～15",
        ratio: 0.14,
        color: "var(--c-opt)"
      }
    };

    const ZERO_ITEMS = [
      { name: "测试 / 回“谢谢”", sub: "直接拦截", val: "约 ¥0.05", way: "导诊拦截", saveText: "省 99%+", detail: "识别为测试或礼貌道谢后直接结束，开发费用为 ¥0。" },
      { name: "顺路搭车", sub: "并入在途窗口", val: "约 ¥0.3", way: "追加在途窗口", saveText: "省 99%", detail: "同一页面刚好有人在改，花 ¥0.1～0.4 直接递进去顺手带走，不另开新单。" },
      { name: "已有按钮不会找", sub: "看图指路", val: "约 ¥0.34", way: "直接图文答复", saveText: "省 99%+", detail: "系统已有对应功能时直接指出按钮位置，零代码改动。" },
      { name: "大需求未拍板", sub: "先转人定方向", val: "不到 ¥1", way: "转人工评审", saveText: "避免返工", detail: "跨模块大规划不到 ¥1 先交给负责人定顺序，避免盲改后整单返工。" },
      { name: "专属看板 / 工具", sub: "应用内小应用", val: "¥0.5～3", way: "应用内小应用", saveText: "省 95%+", detail: "不动主代码，简单小应用不到 ¥1，复杂一点 ¥2～3，做好还能随时聊着改。" }
    ];

    const CODE_TIERS = [
      { name: "轻量经济档", sub: "改文案 · 调默认项 · 追问微调", low: 8, high: 15, val: "¥8～15", way: "经济档 / 交接清单", saveText: "省七八成", color: "var(--c-opt)", soft: "var(--c-opt-soft)", detail: "边界清晰的小改及上线后小追问自动走经济档并附历史改动清单，实测 ¥8.37～14.35。" },
      { name: "常规标准档", sub: "常规修 Bug · 列表增字段 · 局部优化", low: 15, high: 35, val: "¥15～35", way: "标准档（默认主力）", saveText: "省六成+", color: "var(--c-opt)", soft: "var(--c-opt-soft)", detail: "不再按“新功能”一刀切上高配；绝大多数常规排查与局部改进由标准档稳稳交付。" },
      { name: "复杂高配档（单轮）", sub: "跨模块改造 · 疑难 Bug · 核心权限", low: 50, high: 100, val: "单轮 ¥50～100", way: "高配档（单轮）", saveText: "高配基准", color: "var(--c-full)", soft: "var(--c-full-soft)", detail: "涉及多模块联动、复杂财务/权限口径或疑难排查时自动升级高配档，把算力留给难题。" },
      { name: "多轮大改 / 人工深度定制", sub: "跨轮迭代 · 打包多项大功能", low: 0, high: 90, tail: true, extra: true, val: "¥150+", way: "多轮累计 / 人工深度", saveText: "明细标原因", color: "var(--c-full)", soft: "var(--c-full-soft)", detail: "大型功能多轮迭代或人工深度开发会累计超过 ¥150；更新日志悬停明细会自动写明轮次、会话数与打包项数。" }
    ];

    const tabs = Array.from(document.querySelectorAll(".tab"));
    const stage = document.getElementById("stage");
    function setScenario(key) {
      const s = SCENARIOS[key];
      if (!s) return;
      stage.classList.add("updating");
      window.setTimeout(() => {
        document.getElementById("sQuote").textContent = s.quote;
        document.getElementById("sRoute").textContent = s.route;
        document.getElementById("sTier").textContent = s.tier;
        document.getElementById("sTierDot").style.background = s.color;
        document.getElementById("sTitle").textContent = s.title;
        document.getElementById("sDesc").textContent = s.desc;
        document.getElementById("sCost").textContent = s.cost;
        document.getElementById("sSave").textContent = s.save;
        document.getElementById("sNowPct").textContent = s.nowPct;
        const bar = document.getElementById("sBarNow");
        bar.style.transform = "scaleX(" + s.ratio + ")";
        bar.style.background = s.color;
        stage.classList.remove("updating");
      }, 65);
    }
    tabs.forEach(t => t.addEventListener("click", () => {
      tabs.forEach(x => x.setAttribute("aria-selected", String(x === t)));
      setScenario(t.dataset.k);
    }));
    setScenario("miniapp");

    const chartBody = document.getElementById("chartBody");
    const tip = document.getElementById("tip");
    function bindTip(el, title, detail) {
      const show = (e) => {
        tip.innerHTML = "<strong>" + title + "</strong>" + detail;
        const cr = chartBody.getBoundingClientRect();
        const rr = el.getBoundingClientRect();
        const rawX = e.clientX ? (e.clientX - cr.left + 12) : (rr.left - cr.left + 16);
        tip.style.left = Math.min(Math.max(rawX, 10), Math.max(10, cr.width - 300)) + "px";
        const top = rr.top - cr.top - 78;
        tip.style.top = (top > 6 ? top : rr.bottom - cr.top + 8) + "px";
        tip.classList.add("show");
      };
      const hide = () => tip.classList.remove("show");
      el.addEventListener("mouseenter", show);
      el.addEventListener("mousemove", show);
      el.addEventListener("mouseleave", hide);
      el.addEventListener("focus", show);
      el.addEventListener("blur", hide);
    }

    const zeroStrip = document.getElementById("zeroStrip");
    const barsEl = document.getElementById("bars");
    const tbody = document.getElementById("tbody");

    ZERO_ITEMS.forEach(item => {
      const cell = document.createElement("div");
      cell.className = "z-cell";
      cell.tabIndex = 0;
      cell.innerHTML =
        '<span class="z-val">' + item.val + '</span>' +
        '<div class="z-meta"><span class="z-name">' + item.name + '</span>' +
        '<span class="z-sub">' + item.sub + '</span></div>';
      bindTip(cell, item.name + " · " + item.val, item.detail);
      zeroStrip.appendChild(cell);

      const tr = document.createElement("tr");
      tr.innerHTML = '<td><span class="dot" style="background:var(--c-zero)"></span>' + item.name + '</td><td>' + item.way + '</td><td class="num">' + item.val + '</td><td class="num">' + item.saveText + '</td>';
      tbody.appendChild(tr);
    });

    CODE_TIERS.forEach(item => {
      const row = document.createElement("div");
      row.className = "bar-row" + (item.extra ? " extra" : "");
      row.tabIndex = 0;
      const leadHtml = item.low > 0
        ? '<div class="bar-lead" style="width:' + item.low + '%;background:' + item.soft + '"></div>'
        : "";
      const rangeHtml = '<div class="bar-range' + (item.tail ? ' has-tail' : '') + '" style="left:' + item.low + '%;width:' + (item.high - item.low) + '%;background:' + item.color + '"></div>';
      const tailHtml = item.tail ? '<div class="bar-tail"></div>' : "";
      row.innerHTML =
        '<div class="bar-label"><span class="bar-name">' + item.name + '</span><span class="bar-sub">' + item.sub + '</span></div>' +
        '<div class="bar-lane"><div class="bar-grid"></div>' + leadHtml + rangeHtml + tailHtml + '</div>' +
        '<div class="bar-val">' + item.val + '</div>';
      bindTip(row, item.name + " · " + item.val, item.detail);
      barsEl.appendChild(row);

      const tr = document.createElement("tr");
      tr.innerHTML = '<td><span class="dot" style="background:' + item.color + '"></span>' + item.name + '</td><td>' + item.way + '</td><td class="num">' + item.val + '</td><td class="num">' + item.saveText + '</td>';
      tbody.appendChild(tr);
    });

    const vChart = document.getElementById("vChart");
    const vTable = document.getElementById("vTable");
    const chartView = document.getElementById("chartView");
    const tblWrap = document.getElementById("tblWrap");
    vChart.addEventListener("click", () => {
      vChart.setAttribute("aria-pressed", "true");
      vTable.setAttribute("aria-pressed", "false");
      chartView.classList.remove("hidden");
      tblWrap.classList.add("hidden");
    });
    vTable.addEventListener("click", () => {
      vChart.setAttribute("aria-pressed", "false");
      vTable.setAttribute("aria-pressed", "true");
      chartView.classList.add("hidden");
      tblWrap.classList.remove("hidden");
      tip.classList.remove("show");
    });
  </script>
</body>
</html>
`;

export function renderTriageGuideHtml(): string {
  return GUIDE_PAGE_HTML;
}
