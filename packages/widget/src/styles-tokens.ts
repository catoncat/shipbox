export const WIDGET_THEME_TOKENS = `
:host {
  all: initial;
  -webkit-app-region: no-drag;
  app-region: no-drag;
  --sb-surface: var(--shipbox-surface, #ffffff);
  --sb-surface-2: var(--shipbox-surface-2, #f6f5f6);
  --sb-surface-hover: var(--shipbox-surface-hover, rgba(22, 22, 22, 0.055));
  --sb-surface-pill: var(--shipbox-surface-pill, #ffffff);
  --sb-ink: var(--shipbox-ink, #161616);
  --sb-ink-2: var(--shipbox-ink-2, #666666);
  --sb-muted: var(--shipbox-muted, #888888);
  --sb-faint: var(--shipbox-faint, #a8a6a4);
  --sb-line: var(--shipbox-line, #ececec);
  --sb-line-soft: var(--shipbox-line-soft, #f2f1f2);
  --sb-line-strong: var(--shipbox-line-strong, #dcdadc);
  --sb-primary-bg: var(--shipbox-primary-bg, #161616);
  --sb-primary-hover: var(--shipbox-primary-hover, #2b2a28);
  --sb-primary-fg: var(--shipbox-primary-fg, #ffffff);
  --sb-accent: var(--shipbox-accent, #2f5f9e);
  --sb-accent-hover: var(--shipbox-accent-hover, #254d82);
  --sb-accent-soft: var(--shipbox-accent-soft, rgba(47, 95, 158, 0.08));
  --sb-accent-border: var(--shipbox-accent-border, rgba(47, 95, 158, 0.24));
  --sb-red: var(--shipbox-red, #c04447);
  --sb-mark: var(--shipbox-mark, #dc4c4f);
  --sb-red-soft: var(--shipbox-red-soft, rgba(229, 108, 110, 0.09));
  --sb-red-active: var(--shipbox-red-active, rgba(229, 108, 110, 0.16));
  --sb-amber: var(--shipbox-amber, #d38d50);
  --sb-green: var(--shipbox-green, #4e6556);
  --sb-bar-bg: rgba(24, 24, 22, 0.92);
  --sb-bar-line: rgba(255, 255, 255, 0.12);
  --sb-backdrop: var(--shipbox-backdrop, rgba(18, 18, 17, 0.24));
  --sb-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='M4.5 6.25L8 9.75L11.5 6.25' stroke='%23666666' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --sb-seg-shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 0 0 0.5px rgba(22, 22, 22, 0.06);
  --sb-shadow-bar: 0 10px 28px rgba(0, 0, 0, 0.22), 0 0.5px 0 rgba(255, 255, 255, 0.10) inset;
  --sb-shadow-sheet: var(--shipbox-shadow-sheet, 0 14px 42px rgba(0, 0, 0, 0.14), 0 0 0 1px rgba(22, 22, 22, 0.06));
  --sb-shadow-pop: 0 12px 36px rgba(0, 0, 0, 0.14), 0 0 0 1px rgba(22, 22, 22, 0.06);
  --sb-ease: cubic-bezier(0.22, 1, 0.36, 1);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  color-scheme: light;
}
:host([data-theme="dark"]) {
  --sb-surface: var(--shipbox-surface, #1c1b1a);
  --sb-surface-2: var(--shipbox-surface-2, #242321);
  --sb-surface-hover: var(--shipbox-surface-hover, rgba(255, 255, 255, 0.075));
  --sb-surface-pill: var(--shipbox-surface-pill, #312f2d);
  --sb-ink: var(--shipbox-ink, #f3f2ef);
  --sb-ink-2: var(--shipbox-ink-2, #a4a19c);
  --sb-muted: var(--shipbox-muted, #78756f);
  --sb-faint: var(--shipbox-faint, #5c5954);
  --sb-line: var(--shipbox-line, rgba(255, 255, 255, 0.085));
  --sb-line-soft: var(--shipbox-line-soft, rgba(255, 255, 255, 0.055));
  --sb-line-strong: var(--shipbox-line-strong, rgba(255, 255, 255, 0.15));
  --sb-primary-bg: var(--shipbox-primary-bg, #f3f2ef);
  --sb-primary-hover: var(--shipbox-primary-hover, #dcd9d2);
  --sb-primary-fg: var(--shipbox-primary-fg, #141413);
  --sb-accent: var(--shipbox-accent, #79a8db);
  --sb-accent-hover: var(--shipbox-accent-hover, #90b9e4);
  --sb-accent-soft: var(--shipbox-accent-soft, rgba(121, 168, 219, 0.12));
  --sb-accent-border: var(--shipbox-accent-border, rgba(121, 168, 219, 0.30));
  --sb-red: var(--shipbox-red, #f5a1a3);
  --sb-mark: var(--shipbox-mark, #ef6d70);
  --sb-red-soft: var(--shipbox-red-soft, rgba(239, 125, 127, 0.13));
  --sb-red-active: var(--shipbox-red-active, rgba(239, 125, 127, 0.22));
  --sb-amber: var(--shipbox-amber, #d99b52);
  --sb-green: var(--shipbox-green, #6ea08c);
  --sb-bar-bg: rgba(24, 24, 22, 0.94);
  --sb-backdrop: var(--shipbox-backdrop, rgba(0, 0, 0, 0.50));
  --sb-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='M4.5 6.25L8 9.75L11.5 6.25' stroke='%23a4a19c' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --sb-seg-shadow: 0 1px 2px rgba(0, 0, 0, 0.32), 0 0 0 0.5px rgba(255, 255, 255, 0.08) inset;
  --sb-shadow-sheet: var(--shipbox-shadow-sheet, 0 14px 44px rgba(0, 0, 0, 0.56), 0 0 0 1px rgba(255, 255, 255, 0.09));
  --sb-shadow-pop: 0 14px 40px rgba(0, 0, 0, 0.52), 0 0 0 1px rgba(255, 255, 255, 0.09);
  color-scheme: dark;
}
*, *::before, *::after { box-sizing: border-box; -webkit-app-region: no-drag; app-region: no-drag; }
:host(:popover-open) {
  position: fixed;
  inset: 0 auto auto 0;
  width: 0;
  height: 0;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
}
:host(:popover-open)::backdrop {
  display: none;
  background: transparent;
}
`;
