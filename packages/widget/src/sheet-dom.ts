import { AUDIENCE_BUTTON_HTML } from './audience-toggle.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { HELP_ICON_SVG } from './sheet-guide-view.ts';
import { UPLOAD_ACCEPT_ATTR } from './types-local.ts';

export const CLOSE_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

export const BACK_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const MARK_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M2.5 5.25V3.75C2.5 3.06 3.06 2.5 3.75 2.5H5.25M10.75 2.5H12.25C12.94 2.5 13.5 3.06 13.5 3.75V5.25M13.5 10.75V12.25C13.5 12.94 12.94 13.5 12.25 13.5H10.75M5.25 13.5H3.75C3.06 13.5 2.5 12.94 2.5 12.25V10.75" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'
  + '<circle cx="8" cy="8" r="1.5" fill="currentColor"/></svg>';

export const CLIP_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M11.5 6.8L6.8 11.5C5.7 12.6 3.9 12.6 2.8 11.5C1.7 10.4 1.7 8.6 2.8 7.5L8.2 2.1C8.9 1.4 10.1 1.4 10.8 2.1C11.5 2.8 11.5 4 10.8 4.7L5.8 9.7C5.4 10.1 4.8 10.1 4.4 9.7C4 9.3 4 8.7 4.4 8.3L8.8 3.9" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const TEXT_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M3 4H13M3 8H10.5M3 12H8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

export const SORT_ICON_SVG =
  '<svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M5.25 6.25L8 3.5L10.75 6.25M5.25 9.75L8 12.5L10.75 9.75" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const FILTER_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M2.5 3.75H13.5M4.5 8H11.5M6.5 12.25H9.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>';

export function buildSheetInnerHtml(i18n: WidgetI18n = DEFAULT_WIDGET_I18N): string {
  const s = i18n.strings;
  return (
    '<div class="sb-sheet-head">'
    + '<div class="sb-tab-bar" role="tablist">'
    + `<button type="button" class="sb-tab active" data-tab="cart" role="tab" aria-selected="true">${escapeHtml(s.tabCart)} <span class="sb-tab-num" data-num="cart">0</span></button>`
    + `<button type="button" class="sb-tab" data-tab="req" role="tab" aria-selected="false">${escapeHtml(s.tabReq)} <span class="sb-tab-num" data-num="req"></span></button>`
    + `<button type="button" class="sb-tab" data-tab="history" role="tab" aria-selected="false">${escapeHtml(s.tabHistory)} <span class="sb-tab-num" data-num="hist">0</span><span class="sb-dot-blue" data-dot="hist"></span></button>`
    + '</div>'
    + '<div class="sb-head-actions">'
    + `<button type="button" class="sb-help-btn" data-act="guide" data-tip="${escapeHtml(s.sheetGuideTip)}" aria-label="${escapeHtml(s.sheetGuideAria)}">${HELP_ICON_SVG}</button>`
    + `<button type="button" class="sb-close-x" data-tip="${escapeHtml(s.sheetCloseTip)}" aria-label="${escapeHtml(s.sheetCloseAria)}">${CLOSE_ICON_SVG}</button>`
    + '</div>'
    + '</div>'
    + '<div class="sb-pane active" data-pane="cart">'
    + '<div class="sb-scroll" data-role="cart-list"></div>'
    + `<input type="file" data-role="cart-file" multiple accept="${UPLOAD_ACCEPT_ATTR}" style="display:none" />`
    + '<div class="sb-sheet-foot">'
    + `<input class="sb-summary-in" data-role="overall" placeholder="${escapeHtml(s.cartOverallPlaceholder)}" />`
    + '<div class="sb-foot-actions">'
    + '<div class="sb-foot-left">'
    + `<button type="button" class="sb-link-btn" data-act="mark">${MARK_ICON_SVG}<span>${escapeHtml(s.actionMarkPage)}</span></button>`
    + `<button type="button" class="sb-link-btn" data-act="file">${CLIP_ICON_SVG}<span>${escapeHtml(s.actionAttachFile)}</span></button>`
    + `<button type="button" class="sb-link-btn" data-act="text">${TEXT_ICON_SVG}<span>${escapeHtml(s.actionAddText)}</span></button>`
    + '</div>'
    + '<div class="sb-send-group">' + AUDIENCE_BUTTON_HTML
    + `<button type="button" class="sb-btn-primary" data-role="cart-send" disabled>${escapeHtml(i18n.formatCartSend(0))}</button>`
    + '</div></div></div></div>'
    + '<div class="sb-pane" data-pane="history">'
    + '<div class="sb-scope-bar" data-role="hist-scope-bar" style="display:none">'
    + '<div class="sb-filter-left">'
    + `<div class="sb-scope-seg" data-role="hist-scope-seg" role="tablist" aria-label="${escapeHtml(s.historyScopeAria)}">`
    + `<button type="button" class="sb-scope-btn active" data-scope="self" role="tab">${escapeHtml(s.historyScopeSelf)}</button>`
    + `<button type="button" class="sb-scope-btn" data-scope="team" role="tab">${escapeHtml(s.historyScopeTeam)}</button>`
    + '</div>'
    + `<div class="sb-scope-seg" data-role="hist-kind-bar" role="tablist" aria-label="${escapeHtml(s.historyKindAria)}">`
    + `<button type="button" class="sb-scope-btn active" data-kind-filter="all" role="tab" aria-selected="true">${escapeHtml(s.filterAll)}<span class="sb-filter-cnt" data-kcnt="all"></span></button>`
    + `<button type="button" class="sb-scope-btn" data-kind-filter="feedback" role="tab" aria-selected="false">${escapeHtml(s.kindFeedback)}<span class="sb-filter-cnt" data-kcnt="feedback"></span></button>`
    + `<button type="button" class="sb-scope-btn" data-kind-filter="requirement" role="tab" aria-selected="false">${escapeHtml(s.kindRequirement)}<span class="sb-filter-cnt" data-kcnt="requirement"></span></button>`
    + '</div>'
    + '</div>'
    + `<select class="sb-shop-select" data-role="shop-filter" aria-label="${escapeHtml(s.historyGroupFilterAria)}" style="display:none"></select>`
    + '</div>'
    + '<div class="sb-hist-toolbar" data-role="hist-toolbar" style="display:none">'
    + `<div class="sb-filter-bar" role="tablist" aria-label="${escapeHtml(s.historyStatusAria)}">`
    + `<button type="button" class="sb-filter-pill active" data-filter="all" role="tab">${escapeHtml(s.filterAll)}<span class="sb-filter-cnt" data-fcnt="all"></span></button>`
    + `<button type="button" class="sb-filter-pill" data-filter="active" role="tab">${escapeHtml(s.filterActive)}<span class="sb-filter-cnt" data-fcnt="active"></span></button>`
    + `<button type="button" class="sb-filter-pill" data-filter="needs_info" role="tab"><span class="sb-filter-dot" data-fdot="needs_info"></span>${escapeHtml(s.filterNeedsInfo)}<span class="sb-filter-cnt" data-fcnt="needs_info"></span></button>`
    + `<button type="button" class="sb-filter-pill" data-filter="closed" role="tab">${escapeHtml(s.filterClosed)}<span class="sb-filter-cnt" data-fcnt="closed"></span></button>`
    + '</div>'
    + '<div class="sb-toolbar-actions">'
    + '<div class="sb-source-wrap" data-role="hist-source-wrap" style="display:none">'
    + `<button type="button" class="sb-source-btn" data-act="hist-source" data-tip="${escapeHtml(s.historySourceFilterTip)}" aria-label="${escapeHtml(s.historySourceFilterAria)}" aria-haspopup="menu" aria-expanded="false">${FILTER_ICON_SVG}<span class="sb-source-label" data-role="hist-source-label"></span></button>`
    + '<div class="sb-source-menu" data-role="hist-source-menu" role="menu"></div>'
    + '</div>'
    + `<button type="button" class="sb-sort-btn" data-act="hist-sort" data-tip="${escapeHtml(s.historySortTip)}">${SORT_ICON_SVG}<span data-role="hist-sort-label">${escapeHtml(s.historySortUpdated)}</span></button>`
    + '</div>'
    + '</div>'
    + '<div class="sb-scroll" data-role="hist-list"></div>'
    + '<div class="sb-sheet-foot">'
    + '<div class="sb-foot-actions">'
    + '<div class="sb-foot-left">'
    + `<button type="button" class="sb-link-btn" data-act="hist-file">${CLIP_ICON_SVG}<span>${escapeHtml(s.actionAttachFile)}</span></button>`
    + `<button type="button" class="sb-link-btn" data-act="hist-text">${TEXT_ICON_SVG}<span>${escapeHtml(s.actionAddText)}</span></button>`
    + '</div>'
    + `<button type="button" class="sb-btn-primary" data-act="hist-mark">${MARK_ICON_SVG}<span>${escapeHtml(s.actionMarkPage)}</span></button>`
    + '</div></div></div>'
    + '<div class="sb-pane" data-pane="detail">'
    + '<div class="sb-detail-head">'
    + `<button type="button" class="sb-back" data-tip="${escapeHtml(s.detailBackAria)}" aria-label="${escapeHtml(s.detailBackAria)}">${BACK_ICON_SVG}</button>`
    + '<div class="sb-detail-head-main"><div class="sb-detail-title"></div><div class="sb-detail-sub"></div></div>'
    + '</div>'
    + '<div class="sb-timeline"></div>'
    + '<div class="sb-composer-wrap">'
    + '<div class="sb-staged-bar"></div>'
    + '<div class="sb-composer-box">'
    + `<textarea rows="4" placeholder="${escapeHtml(s.detailReplyPlaceholder)}"></textarea>`
    + '<div class="sb-composer-bar">'
    + '<div class="sb-foot-left">'
    + `<button type="button" class="sb-link-btn" data-act="fu-mark">${MARK_ICON_SVG}<span>${escapeHtml(s.detailFollowupMark)}</span></button>`
    + `<button type="button" class="sb-link-btn" data-act="fu-file">${CLIP_ICON_SVG}<span>${escapeHtml(s.actionAttachFile)}</span></button>`
    + '</div>'
    + `<button type="button" class="sb-btn-primary sb-btn-compact" data-role="fu-send">${escapeHtml(s.actionSend)}</button>`
    + '</div></div>'
    + `<input type="file" data-role="fu-file-in" multiple accept="${UPLOAD_ACCEPT_ATTR}" style="display:none" />`
    + '</div></div>'
  );
}
