export const WIDGET_REQUIREMENT_STYLES = `
/* Requirement Intake & Kind Badges */
.sb-kind-bar {
  padding: 6px 14px; border-bottom: 1px solid var(--sb-line-soft); background: var(--sb-surface);
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none;
}
.sb-kind-badge {
  display: inline-flex; align-items: center; vertical-align: 1px; margin-right: 6px;
  font-size: 10.5px; font-weight: 500; line-height: 1; padding: 2px 5px; border-radius: 4px;
  background: var(--sb-accent-soft); color: var(--sb-accent);
  border: 0.5px solid var(--sb-accent-border); white-space: nowrap; flex: none;
}
.sb-kind-badge-detail { margin-right: 0; margin-left: 2px; vertical-align: middle; }
.sb-hist-contrib { flex: none; white-space: nowrap; color: var(--sb-ink-2); }

.sb-sys-action {
  align-self: flex-start; margin-top: 4px; padding: 2px 0; border: 0; background: transparent;
  font-family: inherit; font-size: 12px; font-weight: 500; color: var(--sb-accent); cursor: pointer;
  display: inline-flex; align-items: center; gap: 3px;
  transition: color 0.12s var(--sb-ease), opacity 0.12s var(--sb-ease);
}
.sb-sys-action:hover { color: var(--sb-accent-hover); text-decoration: underline; text-underline-offset: 2px; }

.sb-staged-preview-btn {
  border: 0; background: transparent; padding: 0; margin: 0; font: inherit; color: inherit;
  cursor: pointer; text-align: left; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sb-staged-preview-btn:hover { color: var(--sb-accent); }

.sb-req-scroll { padding: 12px 14px 18px; display: flex; flex-direction: column; gap: 10px; }
.sb-req-banner {
  display: flex; align-items: flex-start; gap: 8px; padding: 9px 11px; border-radius: 8px;
  background: var(--sb-surface-2); border: 1px solid var(--sb-line);
  font-size: 11.5px; line-height: 1.48; color: var(--sb-ink-2);
}
.sb-req-banner-dot {
  width: 6px; height: 6px; border-radius: 50%; background: var(--sb-accent);
  flex: none; margin-top: 5px;
}
.sb-req-section-head {
  font-size: 11px; font-weight: 600; color: var(--sb-muted); padding: 2px 2px 0;
  display: flex; align-items: center; justify-content: space-between;
}
.sb-req-existing-head { padding-top: 6px; border-top: 1px solid var(--sb-line-soft); margin-top: 2px; }
.sb-req-composer { display: flex; flex-direction: column; }
.sb-req-box { display: flex; flex-direction: column; gap: 0; padding: 6px 10px 7px; }
.sb-req-title-in {
  width: 100%; height: 30px; border: 0; border-bottom: 1px solid var(--sb-line); background: transparent;
  padding: 0 0 4px; margin-bottom: 6px; outline: none; font-family: inherit; font-size: 13px; font-weight: 500;
  color: var(--sb-ink);
}
.sb-req-title-in::placeholder { color: var(--sb-muted); font-weight: 400; }
.sb-req-body-in.sb-invalid {
  box-shadow: 0 0 0 2px var(--sb-red-active); border-radius: 4px;
}
.sb-req-list { display: flex; flex-direction: column; }
.sb-req-empty {
  padding: 18px 8px; text-align: center; font-size: 12px; color: var(--sb-muted); line-height: 1.5;
}
.sb-req-row {
  position: relative; width: 100%; border: 0; background: transparent; text-align: left; font-family: inherit;
  padding: 9px 10px; border-radius: 7px; cursor: pointer;
  display: flex; flex-direction: column; gap: 2px;
  transition: background 0.12s var(--sb-ease);
}
.sb-req-row:hover { background: var(--sb-surface-2); }
.sb-req-row + .sb-req-row::before {
  content: ""; position: absolute; left: 10px; right: 10px; top: 0; height: 1px;
  background: var(--sb-line-soft); pointer-events: none;
}
.sb-req-row-title {
  font-size: 12.5px; font-weight: 500; color: var(--sb-ink); line-height: 1.38;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
@media (max-width: 720px) {
  .sb-tab { padding: 0 8px; font-size: 12px; }
}
`;
