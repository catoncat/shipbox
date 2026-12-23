export const WIDGET_GUIDE_STYLES = `
/* Sheet Header Right Actions & Help Button */
.sb-head-actions {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
}
.sb-help-btn {
  border: 0; background: transparent; color: var(--sb-ink-2); width: 26px; height: 26px; border-radius: 50%;
  cursor: pointer; padding: 0; display: inline-grid; place-items: center; flex: none;
  transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease);
}
.sb-help-btn:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }
.sb-help-btn.active { background: var(--sb-accent-soft); color: var(--sb-accent); }

/* In-Drawer Guide Sub-page */
.sb-guide-head {
  padding: 10px 14px; border-bottom: 1px solid var(--sb-line); background: var(--sb-surface);
  display: flex; align-items: center; gap: 8px; flex: none;
}
.sb-guide-head-title {
  flex: 1; min-width: 0; font-size: 13.5px; font-weight: 600; color: var(--sb-ink);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.sb-guide-seg-bar {
  padding: 8px 14px; border-bottom: 1px solid var(--sb-line-soft); background: var(--sb-surface);
  display: flex; align-items: center; flex: none;
}
.sb-guide-seg-bar .sb-scope-seg { width: 100%; }
.sb-guide-seg-bar .sb-scope-btn { flex: 1; justify-content: center; height: 26px; font-size: 12px; }

.sb-guide-scroll { padding: 14px 16px 20px; display: flex; flex-direction: column; gap: 14px; }
.sb-guide-panel { display: none; flex-direction: column; gap: 14px; }
.sb-guide-panel.active { display: flex; }

/* 3-part visual formula strip */
.sb-guide-formula {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  padding: 10px 12px; border-radius: 9px; background: var(--sb-surface-2); border: 1px solid var(--sb-line);
}
.sb-guide-formula-step {
  flex: 1; text-align: center; font-size: 12px; font-weight: 600; color: var(--sb-ink);
  white-space: nowrap;
}
.sb-guide-formula-plus { font-size: 12px; color: var(--sb-faint); font-weight: 500; flex: none; }

/* Good vs Bad comparison rows */
.sb-guide-list {
  display: flex; flex-direction: column; border-top: 1px solid var(--sb-line);
}
.sb-guide-pair {
  padding: 10px 0; border-bottom: 1px solid var(--sb-line-soft);
  display: flex; flex-direction: column; gap: 5px;
}
.sb-guide-pair:last-child { border-bottom: 0; }
.sb-guide-line {
  display: flex; align-items: flex-start; gap: 7px; font-size: 12px; line-height: 1.48;
}
.sb-guide-line.bad { color: var(--sb-muted); }
.sb-guide-line.good { color: var(--sb-ink); font-weight: 500; }
.sb-guide-mark {
  width: 14px; height: 14px; flex: none; margin-top: 2px; display: inline-grid; place-items: center;
  font-size: 11px; font-weight: 700; line-height: 1;
}
.sb-guide-line.bad .sb-guide-mark { color: var(--sb-red); }
.sb-guide-line.good .sb-guide-mark { color: var(--sb-green); }

/* Channel quick map */
.sb-guide-section-title {
  font-size: 11px; font-weight: 600; color: var(--sb-muted); letter-spacing: 0.01em;
}
.sb-guide-routes {
  display: flex; flex-direction: column; border: 1px solid var(--sb-line); border-radius: 9px; overflow: hidden;
}
.sb-guide-route-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 11px; font-size: 12px; border-bottom: 1px solid var(--sb-line-soft);
}
.sb-guide-route-row:last-child { border-bottom: 0; }
.sb-guide-route-need { color: var(--sb-ink); font-weight: 500; }
.sb-guide-route-dest { color: var(--sb-ink-2); text-align: right; font-size: 11.5px; }

/* Triage cost ladder */
.sb-guide-bars { display: flex; flex-direction: column; gap: 11px; }
.sb-guide-bar-item { display: flex; flex-direction: column; gap: 4px; }
.sb-guide-bar-item.baseline {
  margin-top: 4px; padding-top: 10px; border-top: 1px dashed var(--sb-line-strong);
}
.sb-guide-bar-top {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px;
}
.sb-guide-bar-name { color: var(--sb-ink); font-weight: 500; min-width: 0; }
.sb-guide-bar-way { color: var(--sb-muted); font-size: 11px; margin-left: 5px; font-weight: 400; }
.sb-guide-bar-tag {
  flex: none; font-size: 11.5px; font-weight: 600; color: var(--sb-ink); white-space: nowrap;
}
.sb-guide-bar-tag.good { color: var(--sb-green); }
.sb-guide-bar-track {
  height: 5px; border-radius: 999px; background: var(--sb-surface-2); overflow: hidden;
}
.sb-guide-bar-fill { height: 100%; border-radius: 999px; min-width: 4px; }
.sb-guide-bar-fill.tier-zero { background: var(--sb-green); }
.sb-guide-bar-fill.tier-opt { background: var(--sb-accent); }
.sb-guide-bar-fill.tier-full { background: var(--sb-amber); }

.sb-guide-checks {
  margin: 0; padding: 10px 0 0; list-style: none; border-top: 1px solid var(--sb-line);
  display: flex; flex-direction: column; gap: 6px;
}
.sb-guide-checks li {
  display: flex; align-items: flex-start; gap: 7px; font-size: 11.5px; line-height: 1.45; color: var(--sb-ink-2);
}
.sb-guide-checks li::before {
  content: "✓"; color: var(--sb-green); font-weight: 700; flex: none;
}

.sb-guide-foot {
  padding: 10px 14px; border-top: 1px solid var(--sb-line); background: var(--sb-surface);
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex: none;
}
.sb-guide-foot-note { font-size: 11.5px; color: var(--sb-muted); line-height: 1.4; }
`;
