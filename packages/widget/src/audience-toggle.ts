/**
 * Quiet "who can see this" control next to the send buttons. Only shown when the signed
 * reporter identity says the submission would reach group viewers (e.g. a store manager);
 * one click switches this one submission to "admins only". Never remembered across submissions.
 */
import type { WidgetI18n } from './i18n.ts';
import { escapeHtml } from './i18n.ts';

export const LOCK_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<rect x="3.25" y="7" width="9.5" height="6.75" rx="1.6" stroke="currentColor" stroke-width="1.35"/>'
  + '<path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';

const PEOPLE_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="6" cy="5.5" r="2.25" stroke="currentColor" stroke-width="1.3"/>'
  + '<path d="M2.25 13c.4-2.1 1.9-3.25 3.75-3.25S9.35 10.9 9.75 13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>'
  + '<path d="M10.5 3.6a2.1 2.1 0 0 1 0 3.9M11.6 9.9c1.1.4 1.9 1.4 2.15 3.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

export const AUDIENCE_BUTTON_HTML = '<button type="button" class="sb-audience" data-role="audience" hidden></button>';

export class AudienceToggle {
  private adminsOnly = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly i18n: WidgetI18n,
    private readonly hasGroupAudience: () => boolean,
  ) {
    root.addEventListener('click', (e) => {
      const btn = (e.target as Element | null)?.closest?.('[data-role="audience"]');
      if (!btn) return;
      this.adminsOnly = !this.adminsOnly;
      this.sync();
    });
  }

  /** True only when the toggle is visible and switched to admins-only. */
  isAdminsOnly(): boolean {
    return this.adminsOnly && this.hasGroupAudience();
  }

  reset(): void {
    this.adminsOnly = false;
    this.sync();
  }

  sync(): void {
    const s = this.i18n.strings;
    const show = this.hasGroupAudience();
    const on = show && this.adminsOnly;
    const html = (on ? LOCK_ICON_SVG : PEOPLE_ICON_SVG) + `<span>${escapeHtml(on ? s.audienceAdmins : s.audienceGroup)}</span>`;
    this.root.querySelectorAll<HTMLButtonElement>('[data-role="audience"]').forEach((btn) => {
      btn.hidden = !show;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('data-tip', on ? s.audienceTipToGroup : s.audienceTipToAdmins);
      if (btn.innerHTML !== html) btn.innerHTML = html;
    });
  }
}
