import { WIDGET_GUIDE_STYLES } from './styles-guide.ts';
import { WIDGET_REQUIREMENT_STYLES } from './styles-requirement.ts';
import { WIDGET_THEME_TOKENS } from './styles-tokens.ts';

export const WIDGET_STYLES = WIDGET_THEME_TOKENS + WIDGET_GUIDE_STYLES + `

/* Only active widget surfaces opt out of host window-drag regions so hidden overlays never block PWA titlebar dragging. */
:is(.sb-launcher:not(.hidden), .sb-dock.show, .sb-countdown.show, .sb-stage.show, .sb-pop.show, .sb-backdrop.show, .sb-sheet.show, .sb-lightbox.show, .sb-toast.show, .sb-notif.show, .sb-tooltip.show),
:is(.sb-launcher:not(.hidden), .sb-dock.show, .sb-countdown.show, .sb-stage.show, .sb-pop.show, .sb-backdrop.show, .sb-sheet.show, .sb-lightbox.show, .sb-toast.show, .sb-notif.show, .sb-tooltip.show) * {
  -webkit-app-region: no-drag;
  app-region: no-drag;
}

/* 1. Idle Floating HUD Capsule */
.sb-launcher {
  position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
  border: 1px solid var(--sb-bar-line); background: var(--sb-bar-bg);
  backdrop-filter: saturate(180%) blur(20px); -webkit-backdrop-filter: saturate(180%) blur(20px);
  color: #f5f5f7; border-radius: 999px; padding: 3px; font-family: inherit;
  box-shadow: var(--sb-shadow-bar); display: inline-flex; align-items: center; gap: 2px;
  transition: transform 0.16s var(--sb-ease), opacity 0.16s var(--sb-ease), visibility 0s;
}
.sb-launcher[data-position="bottom-left"] { right: auto; left: 20px; }
.sb-launcher:hover { transform: translateY(-1px); }
.sb-launcher.hidden { opacity: 0; visibility: hidden; pointer-events: none; transform: translateY(8px); transition: transform 0.16s var(--sb-ease), opacity 0.16s var(--sb-ease), visibility 0s linear 0.16s; }
.sb-launcher-btn {
  border: 0; background: transparent; color: rgba(245, 245, 247, 0.9); font-family: inherit;
  font-size: 12px; font-weight: 500; height: 28px; padding: 0 10px; border-radius: 999px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease);
}
.sb-launcher-btn:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
.sb-launcher-sep { width: 1px; height: 14px; background: rgba(255, 255, 255, 0.15); flex-shrink: 0; }
.sb-dot-blue { width: 6px; height: 6px; border-radius: 50%; background: var(--sb-accent); display: none; flex-shrink: 0; }
.sb-dot-blue.show { display: inline-block; }

/* 2. Floating Top HUD Dock */
.sb-dock {
  position: fixed; left: 50%; top: var(--shipbox-dock-top, 14px); transform: translate(-50%, -14px); opacity: 0; visibility: hidden; pointer-events: none;
  z-index: 2147483160; background: var(--sb-bar-bg);
  backdrop-filter: saturate(180%) blur(20px); -webkit-backdrop-filter: saturate(180%) blur(20px);
  color: #f5f5f7; border: 1px solid var(--sb-bar-line); border-radius: 999px; padding: 4px;
  box-shadow: var(--sb-shadow-bar); display: inline-flex; align-items: center; flex-wrap: nowrap; gap: 3px;
  transition: transform 0.2s var(--sb-ease), opacity 0.18s var(--sb-ease), visibility 0s linear 0.18s; max-width: calc(100vw - 16px);
}
.sb-dock button, .sb-dock span { white-space: nowrap; flex-shrink: 0; }
.sb-dock .sb-target-label { flex-shrink: 1; min-width: 0; }
.sb-dock.show { opacity: 1; visibility: visible; pointer-events: auto; transform: translate(-50%, 0); transition: transform 0.2s var(--sb-ease), opacity 0.18s var(--sb-ease), visibility 0s; }

.sb-target-label {
  font-size: 12px; color: #a7c7e7; padding: 0 7px 0 9px; max-width: 170px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: none;
}
.sb-target-label.show { display: inline-block; }

.sb-seg { display: inline-flex; background: rgba(255, 255, 255, 0.10); border-radius: 999px; padding: 2px; gap: 1px; }
.sb-seg-btn {
  border: 0; background: transparent; color: rgba(245, 245, 247, 0.72); font-family: inherit;
  font-size: 12px; font-weight: 500; height: 26px; padding: 0 11px; border-radius: 999px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 4px; transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease);
}
.sb-seg-btn:hover { color: #ffffff; }
.sb-seg-btn.active { background: rgba(243, 242, 239, 0.94); color: #161616; font-weight: 600; }
.sb-seg-btn.active.mark-active { background: var(--sb-mark); color: #ffffff; }

.sb-dock-sep { width: 1px; height: 15px; background: rgba(255, 255, 255, 0.15); margin: 0 2px; }
.sb-dock-btn {
  border: 0; background: transparent; color: rgba(245, 245, 247, 0.86); font-family: inherit;
  font-size: 12px; font-weight: 500; height: 28px; padding: 0 9px; border-radius: 999px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease);
}
.sb-dock-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
.sb-dock-btn.icon-only { width: 28px; padding: 0; }
.sb-dock-btn.cancel { padding: 0 10px 0 8px; color: rgba(245, 245, 247, 0.94); }
.sb-dock-btn.primary-blue { background: #f3f2ef; color: #141413; font-weight: 600; padding: 0 12px; }
.sb-dock-btn.primary-blue:hover { background: #dcd9d2; color: #141413; }
.sb-dock-btn:disabled { opacity: 0.32; cursor: default; }
.sb-dock-count {
  min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px;
  background: var(--sb-mark); color: #ffffff; font-size: 11px; font-weight: 600; display: inline-grid; place-items: center;
}

/* 3. Countdown HUD */
.sb-countdown {
  position: fixed; top: 16px; right: 20px; z-index: 2147483300; display: none; pointer-events: none;
  background: var(--sb-bar-bg); color: #f5f5f7; border: 1px solid var(--sb-bar-line);
  border-radius: 999px; padding: 6px 13px 6px 7px; box-shadow: var(--sb-shadow-bar);
  align-items: center; gap: 8px; font-size: 12px;
}
.sb-countdown.show { display: flex; }
.sb-countdown .num { width: 21px; height: 21px; border-radius: 50%; background: var(--sb-mark); display: grid; place-items: center; font-weight: 700; }

/* 4. Annotation Stage & Frozen Frame */
.sb-stage {
  position: fixed; inset: 0; z-index: 2147483100; display: none; user-select: none; cursor: crosshair;
  box-shadow: inset 0 0 0 2px rgba(220, 76, 79, 0.65); touch-action: none;
}
.sb-stage.show { display: block; }
.sb-stage.pop-open { cursor: default; }
.sb-frozen-bg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; display: block; }
.sb-boxes-layer { position: absolute; inset: 0; pointer-events: none; }
.sb-box {
  position: absolute; border: 2px solid var(--sb-mark); background: var(--sb-red-soft); border-radius: 6px;
  box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.92); cursor: move; pointer-events: auto;
}
.sb-box:hover, .sb-box.selected { background: var(--sb-red-active); }
.sb-box.selected { box-shadow: 0 0 0 2px #ffffff, 0 0 0 4px rgba(220, 76, 79, 0.28); z-index: 2; }
.sb-box-preview { position: absolute; border: 2px dashed var(--sb-mark); background: var(--sb-red-soft); border-radius: 6px; pointer-events: none; }
.sb-hover-target {
  position: absolute; border: 1.5px dashed rgba(229, 72, 77, 0.86); background: rgba(229, 72, 77, 0.06);
  border-radius: 6px; pointer-events: none; display: none; z-index: 1;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72);
  transition: left 0.06s linear, top 0.06s linear, width 0.06s linear, height 0.06s linear;
}
.sb-hover-target.show { display: block; }
.sb-stage.pop-open .sb-hover-target { display: none; }
.sb-hover-pill {
  position: absolute; left: -1px; top: -24px; height: 20px; padding: 0 7px; border-radius: 5px;
  background: var(--sb-bar-bg); color: #f5f5f7; font-size: 11px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 5px; max-width: 260px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2); pointer-events: none;
}
.sb-hover-pill.below { top: auto; bottom: -24px; }
.sb-hover-pill em { font-style: normal; color: #fca5a5; font-size: 10.5px; flex-shrink: 0; }
.sb-num {
  position: absolute; left: -10px; top: -10px; min-width: 21px; height: 21px; padding: 0 6px;
  border-radius: 999px; background: var(--sb-mark); color: #ffffff; border: 2px solid #ffffff;
  font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.22); pointer-events: none;
}
.sb-tip {
  position: absolute; left: 0; top: calc(100% + 7px); background: var(--sb-bar-bg); color: #f5f5f7;
  font-size: 12px; padding: 3px 8px; border-radius: 6px; max-width: 220px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0; pointer-events: none;
  transition: opacity 0.12s var(--sb-ease);
}
.sb-box.has-note:not(.editing) .sb-tip, .sb-box:hover:not(.editing) .sb-tip { opacity: 0.94; }
.sb-box-del {
  position: absolute; right: -9px; top: -9px; width: 20px; height: 20px; border-radius: 50%;
  border: 1.5px solid #ffffff; background: #1c1c1e; color: #ffffff; font-size: 12px; display: grid; place-items: center;
  cursor: pointer; opacity: 0; transition: opacity 0.12s var(--sb-ease); padding: 0; line-height: 1;
}
.sb-box:hover .sb-box-del, .sb-box.selected .sb-box-del { opacity: 1; }
.sb-box-del:hover { background: var(--sb-mark); }
.sb-resize-se {
  position: absolute; right: -5px; bottom: -5px; width: 12px; height: 12px;
  background: #ffffff; border: 2px solid var(--sb-mark); border-radius: 3px; cursor: nwse-resize; opacity: 0;
}
.sb-box:hover .sb-resize-se, .sb-box.selected .sb-resize-se { opacity: 1; }

/* Note Popover */
.sb-pop {
  position: fixed; z-index: 2147483170; width: min(340px, calc(100vw - 24px)); display: none;
  background: var(--sb-surface); color: var(--sb-ink); border-radius: 10px; padding: 11px 12px;
  box-shadow: var(--sb-shadow-pop);
}
.sb-pop.show { display: block; }
.sb-pop-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; font-size: 11.5px; color: var(--sb-muted); }
.sb-pop-anchor { color: var(--sb-ink-2); font-weight: 500; max-width: 224px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-pop textarea {
  width: 100%; min-height: 112px; max-height: min(280px, 40vh); border: 1px solid var(--sb-line); border-radius: 7px; padding: 8px 10px;
  font-size: 13px; font-family: inherit; resize: vertical; overflow-y: auto; outline: none; line-height: 1.5;
  color: var(--sb-ink); background: var(--sb-surface-2);
}
.sb-pop textarea:focus { background: var(--sb-surface); border-color: var(--sb-accent); box-shadow: 0 0 0 2.5px var(--sb-accent-soft); }
.sb-pop textarea.sb-invalid { border-color: var(--sb-mark); box-shadow: 0 0 0 2.5px var(--sb-red-soft); }
.sb-pop-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; }
.sb-pop-actions { display: inline-flex; align-items: center; gap: 6px; }
.sb-btn-soft {
  border: 1px solid var(--sb-line); background: var(--sb-surface-2); color: var(--sb-ink);
  border-radius: 7px; padding: 5px 10px; font-size: 12px; font-weight: 500; font-family: inherit;
  cursor: pointer; transition: background 0.14s var(--sb-ease), border-color 0.14s var(--sb-ease);
}
.sb-btn-soft:hover { background: var(--sb-surface-hover, var(--sb-surface)); border-color: var(--sb-line-strong, var(--sb-line)); }

/* 5. Native macOS Side Sheet */
.sb-backdrop {
  position: fixed; inset: 0; z-index: 2147483200; background: var(--sb-backdrop);
  opacity: 0; visibility: hidden; pointer-events: none; transition: opacity 0.2s var(--sb-ease), visibility 0s linear 0.2s;
}
.sb-backdrop.show { opacity: 1; visibility: visible; pointer-events: auto; transition: opacity 0.2s var(--sb-ease), visibility 0s; }

.sb-sheet {
  position: fixed; top: var(--shipbox-sheet-top, 10px); right: var(--shipbox-sheet-right, 10px); bottom: var(--shipbox-sheet-bottom, 10px);
  width: min(444px, calc(100vw - 20px)); z-index: 2147483210;
  background: var(--sb-surface); color: var(--sb-ink); border-radius: 12px;
  box-shadow: var(--sb-shadow-sheet); display: flex; flex-direction: column; overflow: hidden;
  transform: translateX(calc(100% + 24px)); visibility: hidden; transition: transform 0.24s var(--sb-ease), visibility 0s linear 0.24s;
}
.sb-sheet.show { transform: translateX(0); visibility: visible; transition: transform 0.24s var(--sb-ease), visibility 0s; }
.sb-sheet.drag-over { outline: 2px dashed var(--sb-accent); outline-offset: -6px; }

.sb-sheet-head {
  padding: 0 14px; height: 48px; border-bottom: 1px solid var(--sb-line); flex: none;
  display: flex; justify-content: space-between; align-items: center; gap: 10px; background: var(--sb-surface);
}
.sb-tab-bar {
  display: inline-flex; align-items: center; gap: 2px; padding: 2px;
  border-radius: 8px; background: var(--sb-surface-2); border: 0.5px solid var(--sb-line);
}
.sb-tab {
  border: 0; background: transparent; height: 26px; padding: 0 11px; border-radius: 6px;
  cursor: pointer; font-family: inherit; font-size: 12.5px; font-weight: 500; color: var(--sb-ink-2);
  display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease), box-shadow 0.14s var(--sb-ease);
}
.sb-tab:hover:not(.active) { color: var(--sb-ink); background: var(--sb-surface-hover); }
.sb-tab.active { background: var(--sb-surface-pill); color: var(--sb-ink); font-weight: 600; box-shadow: var(--sb-seg-shadow); }
.sb-tab-num { font-size: 11.5px; color: var(--sb-muted); font-weight: 500; }
.sb-tab-num:empty { display: none; }
.sb-tab.active .sb-tab-num { color: var(--sb-ink-2); }
.sb-close-x {
  border: 0; background: transparent; color: var(--sb-ink-2); width: 26px; height: 26px; border-radius: 50%;
  cursor: pointer; padding: 0; display: inline-grid; place-items: center; flex: none;
  transition: background 0.14s var(--sb-ease), color 0.14s var(--sb-ease);
}
.sb-close-x:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }

.sb-pane { flex: 1; display: none; flex-direction: column; min-height: 0; }
.sb-pane.active { display: flex; }
.sb-scroll { flex: 1; overflow-y: auto; overscroll-behavior: contain; }
.sb-scroll::-webkit-scrollbar, .sb-timeline::-webkit-scrollbar { width: 6px; }
.sb-scroll::-webkit-scrollbar-thumb, .sb-timeline::-webkit-scrollbar-thumb { background: var(--sb-line-strong); border-radius: 999px; }

/* Cart View */
.sb-cart-row {
  position: relative; display: grid; grid-template-columns: 68px 1fr; gap: 12px; padding: 12px 16px;
  align-items: start; transition: background 0.12s var(--sb-ease);
}
.sb-cart-row::after {
  content: ""; position: absolute; left: 16px; right: 16px; bottom: 0; height: 1px; background: var(--sb-line); pointer-events: none;
}
.sb-cart-row:hover { background: var(--sb-surface-2); }
.sb-cart-body { min-width: 0; }
.sb-thumb {
  width: 68px; height: 48px; border-radius: 6px; border: 1px solid var(--sb-line); background: var(--sb-surface-2);
  overflow: hidden; cursor: pointer; display: grid; place-items: center; flex: none;
}
.sb-thumb img, .sb-thumb canvas { width: 100%; height: 100%; object-fit: cover; display: block; }
.sb-thumb-icon { color: var(--sb-ink-2); display: inline-flex; }
.sb-file-ext { font-size: 10.5px; font-weight: 600; color: var(--sb-ink-2); letter-spacing: 0.04em; }
.sb-cart-note {
  width: 100%; min-height: 78px; max-height: 240px; border: 0; background: transparent; padding: 0; margin: 0; outline: none; resize: vertical; overflow-y: auto;
  font-size: 13px; line-height: 1.5; color: var(--sb-ink); font-family: inherit;
}
.sb-cart-note::placeholder { color: var(--sb-faint); }
.sb-cart-note.sb-invalid {
  border-color: var(--sb-mark) !important;
  box-shadow: 0 0 0 2.5px var(--sb-red-active) !important;
  background: var(--sb-surface) !important;
}
.sb-row-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 4px; font-size: 11.5px; color: var(--sb-muted); }
.sb-row-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.sb-link-btn {
  border: 0; background: transparent; color: var(--sb-ink-2); font-size: 12px; font-weight: 500; cursor: pointer;
  height: 28px; padding: 0 8px; font-family: inherit; border-radius: 6px; white-space: nowrap;
  display: inline-flex; align-items: center; gap: 5px;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-link-btn:hover { color: var(--sb-ink); background: var(--sb-surface-hover); }
.sb-send-group { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.sb-audience {
  border: 0; background: transparent; color: var(--sb-muted); font-size: 11.5px; font-weight: 500; cursor: pointer;
  height: 26px; padding: 0 7px; font-family: inherit; border-radius: 6px; white-space: nowrap;
  display: inline-flex; align-items: center; gap: 4px;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-audience[hidden] { display: none; }
.sb-audience:hover { color: var(--sb-ink); background: var(--sb-surface-hover); }
.sb-audience.on { color: var(--sb-ink); }
.sb-row-lock { display: inline-flex; align-items: center; color: var(--sb-muted); flex-shrink: 0; margin-right: 4px; vertical-align: -1px; }
.sb-link-btn.danger { height: 22px; padding: 0 6px; font-size: 11.5px; color: var(--sb-muted); }
.sb-link-btn.danger:hover { color: var(--sb-red); background: var(--sb-red-soft); }

.sb-empty {
  min-height: 100%; padding: 32px 28px 64px; text-align: center; color: var(--sb-muted); font-size: 12.5px; line-height: 1.6;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
}
.sb-empty-compact { min-height: 220px; padding: 32px 24px; }
.sb-empty-icon { color: var(--sb-faint); margin-bottom: 6px; display: inline-flex; }
.sb-empty strong { color: var(--sb-ink); font-size: 13.5px; font-weight: 600; }
.sb-empty-action { margin-top: 10px; }
.sb-reset-filter { margin-top: 6px; color: var(--sb-ink-2); }
.sb-reset-filter:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }

.sb-sheet-foot {
  padding: 10px 14px 12px; border-top: 1px solid var(--sb-line); background: var(--sb-surface);
  display: flex; flex-direction: column; gap: 9px; flex: none;
}
.sb-summary-in {
  width: 100%; height: 34px; border: 1px solid var(--sb-line); border-radius: 7px; padding: 0 10px;
  font-size: 12.5px; font-family: inherit; outline: none; color: var(--sb-ink); background: var(--sb-surface-2);
  transition: border-color 0.14s var(--sb-ease), box-shadow 0.14s var(--sb-ease), background 0.14s var(--sb-ease);
}
.sb-summary-in::placeholder { color: var(--sb-muted); }
.sb-summary-in:focus { background: var(--sb-surface); border-color: var(--sb-accent); box-shadow: 0 0 0 2.5px var(--sb-accent-soft); }
.sb-foot-actions { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.sb-foot-left { display: flex; gap: 2px; align-items: center; flex-wrap: nowrap; min-width: 0; }
.sb-btn-primary {
  border: 0; background: var(--sb-primary-bg); color: var(--sb-primary-fg); border-radius: 7px; height: 28px; padding: 0 12px;
  font-size: 12.5px; font-weight: 500; cursor: pointer; font-family: inherit; white-space: nowrap;
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; flex: none;
  transition: background 0.14s var(--sb-ease), opacity 0.14s var(--sb-ease);
}
.sb-btn-primary:hover:not(:disabled) { background: var(--sb-primary-hover); }
.sb-btn-primary:disabled { opacity: 0.34; cursor: default; }
.sb-btn-secondary {
  border: 1px solid var(--sb-line-strong); background: var(--sb-surface-2); color: var(--sb-ink); border-radius: 7px;
  height: 28px; padding: 0 12px; font-size: 12px; font-weight: 500; cursor: pointer; font-family: inherit;
  white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  transition: background 0.14s var(--sb-ease), border-color 0.14s var(--sb-ease);
}
.sb-btn-secondary:hover { background: var(--sb-surface-hover); }
.sb-btn-compact { height: 26px; padding: 0 11px; font-size: 12px; }

/* History Scope, Filter & Sort Bar + Apple Mail Rows */
.sb-scope-bar {
  padding: 6px 10px 6px 14px; border-bottom: 1px solid var(--sb-line-soft); background: var(--sb-surface);
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none;
}
.sb-scope-seg {
  display: inline-flex; align-items: center; gap: 2px; padding: 2px;
  border-radius: 7px; background: var(--sb-surface-2); border: 0.5px solid var(--sb-line);
}
.sb-scope-btn {
  border: 0; background: transparent; height: 22px; padding: 0 10px; border-radius: 5px;
  font-family: inherit; font-size: 11.5px; font-weight: 500; color: var(--sb-ink-2); cursor: pointer;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-scope-btn:hover:not(.active) { color: var(--sb-ink); background: var(--sb-surface-hover); }
.sb-scope-btn.active { background: var(--sb-surface-pill); color: var(--sb-ink); font-weight: 600; box-shadow: var(--sb-seg-shadow); }
.sb-filter-left {
  display: flex; align-items: center; gap: 6px; min-width: 0; flex: 0 1 auto;
  overflow-x: auto; scrollbar-width: none;
}
.sb-filter-left::-webkit-scrollbar { display: none; }
.sb-filter-left .sb-scope-seg { flex: none; }
.sb-filter-left .sb-scope-btn { padding: 0 8px; }
/* Group filter: a compact text trigger at the row end, never a row of its own. */
.sb-shop-select {
  appearance: none; -webkit-appearance: none; color-scheme: inherit;
  flex: 0 1 auto; min-width: 64px; max-width: 112px; height: 24px;
  padding: 0 18px 0 7px; border: 0; border-radius: 6px; color: var(--sb-ink-2);
  background: transparent var(--sb-chevron) no-repeat right 4px center / 11px 11px;
  font-family: inherit; font-size: 11.5px; font-weight: 500; line-height: 24px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; outline: none; cursor: pointer;
  transition: background-color 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-shop-select:hover { background-color: var(--sb-surface-2); color: var(--sb-ink); }
.sb-shop-select:focus-visible { box-shadow: 0 0 0 2px var(--sb-accent-border); color: var(--sb-ink); }
.sb-shop-select option { color: var(--sb-ink); background: var(--sb-surface); }
.sb-hist-author { color: var(--sb-ink-2); font-weight: 500; white-space: nowrap; }
.sb-author-chip {
  font-size: 11px; color: var(--sb-ink-2); background: var(--sb-surface-2);
  border: 0.5px solid var(--sb-line); border-radius: 4px; padding: 1px 6px; white-space: nowrap;
}
.sb-hist-toolbar {
  padding: 7px 14px; border-bottom: 1px solid var(--sb-line); background: var(--sb-surface);
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none;
}
.sb-filter-bar { display: inline-flex; align-items: center; gap: 2px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.sb-filter-bar::-webkit-scrollbar { display: none; }
.sb-filter-pill {
  border: 0; background: transparent; height: 24px; padding: 0 8px; border-radius: 6px;
  font-family: inherit; font-size: 12px; font-weight: 500; color: var(--sb-ink-2); cursor: pointer;
  display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex: none;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-filter-pill:hover { background: var(--sb-surface-2); color: var(--sb-ink); }
.sb-filter-pill.active { background: var(--sb-surface-hover); color: var(--sb-ink); font-weight: 600; }
.sb-filter-cnt { font-size: 11px; color: var(--sb-muted); font-weight: 500; }
.sb-filter-cnt:empty { display: none; }
.sb-filter-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--sb-accent); display: none; flex: none; }
.sb-filter-dot.show { display: inline-block; }

.sb-toolbar-actions {
  display: inline-flex; align-items: center; gap: 2px; flex: none;
}
.sb-source-wrap {
  position: relative; display: inline-flex; align-items: center; flex: none;
}
.sb-source-btn {
  border: 0; background: transparent; height: 24px; min-width: 24px; padding: 0 6px; border-radius: 6px;
  font-family: inherit; font-size: 11.5px; font-weight: 500; color: var(--sb-ink-2); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap; flex: none;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-source-btn:hover { background: var(--sb-surface-2); color: var(--sb-ink); }
.sb-source-btn.active { background: var(--sb-accent-soft); color: var(--sb-accent); font-weight: 600; padding: 0 8px; }
.sb-source-label:empty { display: none; }
.sb-source-menu {
  position: absolute; top: calc(100% + 4px); right: 0; min-width: 148px; padding: 4px;
  border-radius: 9px; background: var(--sb-surface); border: 1px solid var(--sb-line-strong);
  box-shadow: var(--sb-shadow-pop); display: none; flex-direction: column; gap: 1px; z-index: 40;
}
.sb-source-menu.show { display: flex; }
.sb-source-opt {
  border: 0; background: transparent; width: 100%; height: 28px; padding: 0 8px; border-radius: 6px;
  font-family: inherit; font-size: 12px; font-weight: 500; color: var(--sb-ink-2); cursor: pointer;
  display: flex; align-items: center; gap: 6px; text-align: left;
  transition: background 0.1s var(--sb-ease), color 0.1s var(--sb-ease);
}
.sb-source-opt:hover { background: var(--sb-surface-2); color: var(--sb-ink); }
.sb-source-opt.active { color: var(--sb-accent); font-weight: 600; }
.sb-source-check { width: 12px; flex: none; font-size: 11px; text-align: center; }
.sb-source-opt-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-source-opt-cnt { flex: none; font-size: 11px; color: var(--sb-muted); font-variant-numeric: tabular-nums; }

.sb-sort-btn {
  border: 0; background: transparent; height: 24px; padding: 0 7px; border-radius: 6px;
  font-family: inherit; font-size: 11.5px; font-weight: 500; color: var(--sb-ink-2); cursor: pointer;
  display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; flex: none;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-sort-btn:hover { background: var(--sb-surface-2); color: var(--sb-ink); }
.sb-sort-btn.alt { color: var(--sb-accent); }

.sb-sec-head {
  padding: 10px 16px 4px; font-size: 11px; font-weight: 600; color: var(--sb-muted);
  display: flex; justify-content: space-between; align-items: center;
}
.sb-sec-head:not(:first-child) { padding-top: 14px; }
.sb-sec-head.action-needed { color: var(--sb-ink-2); }
.sb-sec-cnt { font-weight: 500; color: var(--sb-faint); }

.sb-unread-bar {
  display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 0 16px;
  font-size: 12px; color: var(--sb-muted);
}
.sb-hist-row {
  position: relative; display: flex; align-items: flex-start; gap: 12px; padding: 11px 16px;
  cursor: pointer; transition: background 0.12s var(--sb-ease);
}
.sb-hist-row::after {
  content: ""; position: absolute; left: 16px; right: 16px; bottom: 0; height: 1px; background: var(--sb-line-soft); pointer-events: none;
}
.sb-hist-row:last-child::after, .sb-hist-row:has(+ .sb-sec-head)::after { display: none; }
.sb-hist-row:hover { background: var(--sb-surface-2); }
.sb-hist-row.needs-you::before {
  content: ""; position: absolute; left: 0; top: 10px; bottom: 10px; width: 2px;
  border-radius: 0 2px 2px 0; background: var(--sb-accent-border);
}
.sb-hist-body { flex: 1; min-width: 0; }
.sb-hist-title {
  font-size: 13px; font-weight: 600; color: var(--sb-ink); line-height: 1.4;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word;
}
.sb-hist-row.closed-row .sb-hist-title { font-weight: 500; color: var(--sb-ink-2); }
.sb-hist-row.unread-row .sb-hist-title { font-weight: 600; color: var(--sb-ink); }
.sb-unread-dot {
  display: inline-block; width: 6px; height: 6px; border-radius: 50%;
  background: var(--sb-accent); margin-right: 6px; vertical-align: 1.5px; flex: none;
}
.sb-hist-excerpt {
  margin-top: 3px; font-size: 12px; color: var(--sb-ink-2); line-height: 1.42;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sb-hist-meta {
  margin-top: 5px; font-size: 11.5px; color: var(--sb-muted); line-height: 1.3;
  display: flex; align-items: center; gap: 5px; min-width: 0;
}
.sb-status-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; display: inline-block; }
.sb-status-dot.needs_info { background: var(--sb-accent); }
.sb-status-dot.in_progress { background: var(--sb-amber); }
.sb-status-dot.open { background: var(--sb-faint); }
.sb-status-dot.resolved { background: var(--sb-green); }
.sb-status-dot.wontfix { background: var(--sb-faint); }
.sb-hist-status { flex: none; white-space: nowrap; }
.sb-hist-status.needs_info { color: var(--sb-accent); font-weight: 500; }
.sb-hist-status.needs_info.is-team { color: var(--sb-ink-2); font-weight: 500; }
.sb-meta-sep { flex: none; color: var(--sb-faint); }
.sb-hist-page { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-hist-time { flex: none; white-space: nowrap; }
.sb-hist-thumb {
  width: 56px; height: 40px; border-radius: 6px; border: 1px solid var(--sb-line); background: var(--sb-surface-2);
  overflow: hidden; flex: none; margin-top: 1px; display: grid; place-items: center;
}
.sb-hist-thumb img, .sb-hist-thumb canvas { width: 100%; height: 100%; object-fit: cover; display: block; }
:host([data-theme="dark"]) .sb-hist-thumb img { filter: brightness(0.9); }

/* Thread Detail View */
.sb-detail-head {
  padding: 11px 14px; border-bottom: 1px solid var(--sb-line); flex: none;
  display: flex; align-items: flex-start; gap: 8px; background: var(--sb-surface);
}
.sb-detail-head-main { min-width: 0; flex: 1; }
.sb-back {
  border: 0; background: transparent; color: var(--sb-ink-2); width: 26px; height: 26px; border-radius: 6px;
  cursor: pointer; padding: 0; display: inline-grid; place-items: center; flex: none; margin-top: -2px;
  transition: background 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-back:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }
.sb-detail-title { font-size: 14.5px; font-weight: 600; color: var(--sb-ink); line-height: 1.35; word-break: break-word; }
.sb-detail-sub { margin-top: 4px; font-size: 12px; color: var(--sb-muted); display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.sb-route-jump {
  border: 0; background: transparent; padding: 0; font-family: inherit; font-size: 12px;
  color: var(--sb-ink-2); cursor: pointer; transition: color 0.12s var(--sb-ease);
}
.sb-route-jump:hover { color: var(--sb-accent); }

.sb-timeline { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 16px; overscroll-behavior: contain; }
.sb-entry { display: flex; flex-direction: column; gap: 5px; }
.sb-entry-head { display: flex; justify-content: space-between; align-items: baseline; font-size: 11.5px; color: var(--sb-muted); }
.sb-entry-head strong { color: var(--sb-ink); font-size: 12.5px; font-weight: 600; }
.sb-entry-body { font-size: 13px; line-height: 1.55; color: var(--sb-ink); white-space: pre-wrap; word-break: break-word; }
.sb-entry.agent { padding-left: 11px; border-left: 2px solid var(--sb-accent); }
.sb-entry.agent .sb-entry-head strong { color: var(--sb-accent); }
.sb-entry.system {
  padding: 10px 12px; border-radius: 8px; background: var(--sb-surface-2); border: 1px solid var(--sb-line); gap: 4px;
}
.sb-sys-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.sb-sys-title { display: inline-flex; align-items: center; gap: 6px; }
.sb-sys-title strong { font-size: 12.5px; font-weight: 600; color: var(--sb-ink); }
.sb-sys-time { font-size: 11.5px; color: var(--sb-muted); }
.sb-sys-body { font-size: 12.5px; line-height: 1.5; color: var(--sb-ink-2); white-space: pre-wrap; word-break: break-word; }
.sb-release-link {
  width: 100%; text-align: left; font-family: inherit; padding: 9px 12px; border-radius: 8px;
  border: 1px solid var(--sb-accent-border); background: var(--sb-accent-soft); cursor: pointer;
  display: flex; flex-direction: column; gap: 3px;
  transition: background 0.12s var(--sb-ease), border-color 0.12s var(--sb-ease);
}
.sb-release-link:hover { background: var(--sb-surface-2); border-color: var(--sb-accent); }
.sb-release-link-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 11.5px; font-weight: 600; color: var(--sb-accent);
}
.sb-release-link-arrow { font-size: 12px; flex: none; }
.sb-release-link-title {
  font-size: 12.5px; font-weight: 500; color: var(--sb-ink); line-height: 1.45;
  word-break: break-word;
}

.sb-ev-grid { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; align-items: flex-start; }
.sb-ev-shot {
  width: 136px; border: 1px solid var(--sb-line); border-radius: 7px; overflow: hidden;
  background: var(--sb-surface); cursor: pointer; padding: 0; text-align: left; font-family: inherit;
  transition: border-color 0.12s var(--sb-ease);
}
.sb-ev-shot:hover { border-color: var(--sb-line-strong); }
.sb-ev-preview { width: 136px; height: 86px; background: var(--sb-surface-2); overflow: hidden; display: grid; place-items: center; }
.sb-ev-preview img, .sb-ev-preview canvas { width: 100%; height: 100%; object-fit: cover; display: block; }
.sb-ev-shot > span { display: block; padding: 4px 7px; font-size: 11px; color: var(--sb-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-top: 1px solid var(--sb-line); }
.sb-ev-file {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; border-radius: 7px;
  border: 1px solid var(--sb-line); background: var(--sb-surface-2); font-size: 12px; color: var(--sb-ink-2);
  cursor: pointer; font-family: inherit; transition: border-color 0.12s var(--sb-ease), color 0.12s var(--sb-ease);
}
.sb-ev-file:hover { border-color: var(--sb-line-strong); color: var(--sb-ink); }
.sb-ev-note {
  padding: 6px 10px; border-radius: 7px; border: 1px solid var(--sb-line); background: var(--sb-surface-2);
  font-size: 12px; color: var(--sb-ink-2); line-height: 1.45; max-width: 100%; white-space: pre-wrap; word-break: break-word;
}

.sb-quick-replies { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.sb-qr-btn {
  border: 1px solid var(--sb-line-strong); background: var(--sb-surface); color: var(--sb-ink); border-radius: 7px;
  padding: 5px 10px; font-size: 12px; font-weight: 500; cursor: pointer; font-family: inherit;
  transition: background 0.12s var(--sb-ease), border-color 0.12s var(--sb-ease), color 0.12s var(--sb-ease); text-align: left;
}
.sb-qr-btn:hover { background: var(--sb-accent-soft); border-color: var(--sb-accent-border); color: var(--sb-accent); }

.sb-composer-wrap { padding: 10px 14px 12px; border-top: 1px solid var(--sb-line); background: var(--sb-surface); flex: none; }
.sb-staged-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.sb-staged-bar:empty { margin-bottom: 0; }
.sb-staged-item {
  display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px;
  background: var(--sb-surface-2); border: 1px solid var(--sb-line); padding: 2px 4px 2px 8px; border-radius: 6px; color: var(--sb-ink-2);
}
.sb-staged-item.has-thumb { padding: 3px 5px 3px 3px; }
.sb-staged-thumb {
  width: 30px; height: 22px; border-radius: 4px; object-fit: cover; display: block; flex: none;
  border: 1px solid var(--sb-line); cursor: pointer;
}
.sb-staged-label { max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-staged-rm {
  border: 0; background: transparent; color: var(--sb-muted); cursor: pointer; font-size: 13px;
  width: 18px; height: 18px; border-radius: 4px; display: inline-grid; place-items: center; padding: 0;
}
.sb-staged-rm:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }
.sb-composer-box {
  border: 1px solid var(--sb-line); border-radius: 9px; padding: 8px 10px 7px; background: var(--sb-surface-2);
  transition: border-color 0.14s var(--sb-ease), box-shadow 0.14s var(--sb-ease), background 0.14s var(--sb-ease);
}
.sb-composer-box:focus-within { background: var(--sb-surface); border-color: var(--sb-accent); box-shadow: 0 0 0 2.5px var(--sb-accent-soft); }
.sb-composer-box textarea {
  width: 100%; min-height: 84px; max-height: min(240px, 34vh); border: 0; outline: none; resize: vertical; overflow-y: auto; font-size: 13px; line-height: 1.5;
  font-family: inherit; color: var(--sb-ink); background: transparent;
}
.sb-composer-box textarea::placeholder { color: var(--sb-muted); }
.sb-composer-bar { display: flex; justify-content: space-between; align-items: center; margin-top: 5px; gap: 8px; }

/* Lightbox, Toast & Tooltip */
.sb-lightbox {
  position: fixed; inset: 0; z-index: 2147483400; background: rgba(0, 0, 0, 0.78);
  display: none; place-items: center; padding: 24px; cursor: zoom-out;
}
.sb-lightbox.show { display: grid; }
.sb-lightbox img {
  max-width: min(1160px, 94vw); max-height: 88vh; border-radius: 10px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45); background: var(--sb-surface-2);
}
.sb-toast {
  position: fixed; top: 16px; left: 50%; transform: translate(-50%, -14px); z-index: 2147483500;
  background: var(--sb-bar-bg); color: #f5f5f7; border: 1px solid var(--sb-bar-line);
  padding: 7px 14px; border-radius: 999px; font-size: 12px; font-weight: 500;
  max-width: min(360px, calc(100vw - 28px)); text-align: center; line-height: 1.4;
  box-shadow: var(--sb-shadow-bar); opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 0.18s var(--sb-ease), transform 0.18s var(--sb-ease), visibility 0s linear 0.18s;
}
.sb-toast.show { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 0.18s var(--sb-ease), transform 0.18s var(--sb-ease), visibility 0s; }
.sb-dock.show ~ .sb-toast { top: calc(var(--shipbox-dock-top, 14px) + 48px); }
.sb-tooltip {
  position: fixed; left: 0; top: 0; z-index: 2147483550; pointer-events: none;
  background: rgba(28, 28, 30, 0.96); color: #f5f5f7; font-size: 11.5px; font-weight: 500; line-height: 1.4;
  padding: 5px 9px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28); max-width: min(260px, calc(100vw - 16px));
  opacity: 0; visibility: hidden; transform: translateY(3px); transition: opacity 0.12s var(--sb-ease), transform 0.12s var(--sb-ease), visibility 0s linear 0.12s;
}
.sb-tooltip.show { opacity: 1; visibility: visible; transform: translateY(0); transition: opacity 0.12s var(--sb-ease), transform 0.12s var(--sb-ease), visibility 0s; }
.sb-notif {
  position: fixed; right: 20px; bottom: var(--shipbox-notif-bottom, 68px); z-index: 2147483050;
  width: min(320px, calc(100vw - 28px));
  background: var(--sb-surface); color: var(--sb-ink);
  border: 1px solid var(--sb-line); border-radius: 12px;
  padding: 11px 13px 10px; cursor: pointer;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14), 0 2px 6px rgba(0, 0, 0, 0.06);
  opacity: 0; visibility: hidden; transform: translateY(10px) scale(0.98); pointer-events: none;
  transition: opacity 0.2s var(--sb-ease), transform 0.2s var(--sb-ease), border-color 0.14s var(--sb-ease), visibility 0s linear 0.2s;
}
.sb-notif[data-position="bottom-left"] { right: auto; left: 20px; }
.sb-notif[data-mode="menu"] { bottom: var(--shipbox-notif-bottom, 20px); }
.sb-notif.show { opacity: 1; visibility: visible; transform: translateY(0) scale(1); pointer-events: auto; transition: opacity 0.2s var(--sb-ease), transform 0.2s var(--sb-ease), border-color 0.14s var(--sb-ease), visibility 0s; }
.sb-notif:hover { border-color: var(--sb-accent); }
.sb-notif-head { display: flex; align-items: center; gap: 6px; margin-bottom: 5px; }
.sb-notif-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--sb-accent); flex-shrink: 0; }
.sb-notif-dot.needs_info { background: var(--sb-amber); }
.sb-notif-dot.resolved { background: var(--sb-green); }
.sb-notif-dot.wontfix { background: var(--sb-muted); }
.sb-notif-badge { font-size: 11.5px; font-weight: 600; color: var(--sb-ink); }
.sb-delivery { padding: 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; background: var(--sb-surface); border: 1px solid var(--sb-line); border-radius: 12px; }
.sb-delivery strong, .sb-delivery div { flex-basis: 100%; overflow-wrap: anywhere; }
.sb-delivery div { color: var(--sb-muted); font-size: 12px; }
.sb-delivery a { text-decoration: none; }
.sb-notif-extra { font-size: 11px; color: var(--sb-muted); margin-left: auto; }
.sb-notif-close {
  appearance: none; border: 0; background: transparent; color: var(--sb-muted);
  width: 20px; height: 20px; border-radius: 5px; font-size: 14px; line-height: 1;
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.sb-notif-close:hover { background: var(--sb-surface-hover); color: var(--sb-ink); }
.sb-notif-title {
  font-size: 12.5px; font-weight: 600; color: var(--sb-ink); line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 2px;
}
.sb-notif-body {
  font-size: 12px; color: var(--sb-muted); line-height: 1.45;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.sb-notif-foot { margin-top: 6px; font-size: 11px; font-weight: 500; color: var(--sb-accent); }

@media (display-mode: window-controls-overlay) and (min-width: 721px) {
  .sb-sheet { top: var(--shipbox-sheet-top, max(42px, env(titlebar-area-height, 42px))); }
  .sb-dock { top: var(--shipbox-dock-top, max(44px, calc(env(titlebar-area-height, 42px) + 6px))); }
  .sb-dock.show ~ .sb-toast { top: calc(var(--shipbox-dock-top, max(44px, calc(env(titlebar-area-height, 42px) + 6px))) + 48px); }
}
@media (max-width: 720px) {
  .sb-notif[data-mode="menu"] { bottom: var(--shipbox-notif-bottom, calc(72px + env(safe-area-inset-bottom, 0px))); }
  .sb-notif-close { width: 40px; height: 40px; margin: -11px -13px -10px 0; font-size: 18px; }
  .sb-pop-key { display: none; }
  .sb-pop-foot button { min-height: 40px; min-width: 56px; justify-content: center; font-size: 14px !important; }
  .sb-dock { padding: 3px; gap: 2px; top: calc(10px + env(safe-area-inset-top, 0px)); }
  .sb-dock.show ~ .sb-toast { top: calc(56px + env(safe-area-inset-top, 0px)); }
  .sb-countdown { top: calc(56px + env(safe-area-inset-top, 0px)); right: 12px; }
  .sb-seg-btn { padding: 0 9px; }
  .sb-dock-btn { padding: 0 7px; gap: 4px; }
  .sb-dock-btn.cancel { padding: 0 8px 0 6px; }
  .sb-dock-sep { margin: 0 1px; }
  .sb-target-label { max-width: 108px; padding: 0 6px; }
  .sb-sheet { top: auto; left: 0; right: 0; bottom: 0; width: 100%; height: 84vh; border-radius: 14px 14px 0 0; transform: translateY(105%); }
  .sb-sheet.show { transform: translateY(0); }
  .sb-sheet-foot, .sb-composer-wrap { padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px)); }
  .sb-pop textarea { min-height: 96px; max-height: min(280px, 42vh); }
  /* iOS zooms the page when a focused field is smaller than 16px. */
  textarea, input, select { font-size: 16px !important; }
  .sb-composer-box textarea { min-height: 92px; max-height: min(240px, 34vh); }
  .sb-box-del { width: 24px; height: 24px; opacity: 1; }
  .sb-resize-se { width: 16px; height: 16px; opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
` + WIDGET_REQUIREMENT_STYLES;
