import type { ReporterThreadDetail } from '../../core/src/types.ts';
import type { WidgetApiClient } from './api-client.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import { getStatusLabel, isDarkContainer, mountAsyncThumb, resetLazyThumbObserver } from './sheet-views.ts';
import { formatBytes, formatRelativeTime, getThreadGroup, type ReleaseNoteInfo } from './types-local.ts';

const REQUIREMENT_CONVERSION_MARKERS = [
  '已转为需求资料收录',
  'Converted to requirement',
] as const;

function isRequirementConversionBody(body: string): boolean {
  return REQUIREMENT_CONVERSION_MARKERS.some(marker => body.includes(marker));
}

export function resolveReporterAuthorLabel(
  messageAuthor: string | undefined,
  thread: Pick<ReporterThreadDetail, 'isMine' | 'author'>,
  viewerName?: string,
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): string {
  const msgAuthor = messageAuthor?.trim() || '';
  const threadAuthor = thread.author?.trim() || '';
  const viewer = viewerName?.trim() || '';
  const selfLabel = i18n.strings.authorSelf;
  if (!msgAuthor) return thread.isMine !== false ? selfLabel : i18n.strings.authorTeammate;
  if (viewer && msgAuthor === viewer) return selfLabel;
  if (thread.isMine !== false) {
    if (msgAuthor === '我' || msgAuthor === 'Me' || msgAuthor === selfLabel) return selfLabel;
    if (threadAuthor) return msgAuthor === threadAuthor ? selfLabel : msgAuthor;
    if (!viewer) return selfLabel;
  }
  return msgAuthor;
}

const FILE_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M4.5 2.5H9.5L12.5 5.5V13.5H4.5V2.5Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>'
  + '<path d="M9.5 2.5V5.5H12.5" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';

const PLACEHOLDER_FILE_LINE_RE =
  /^(?:\d+\.\s*)?(?:[^/\r\n]+\.(?:png|jpe?g|webp|pdf|xlsx|xls|csv|txt|log)\s*·\s*\d+(?:\.\d+)?\s*(?:B|KB|MB)|补充截图或附件|Added screenshot or attachment)$/i;
const OPAQUE_FILENAME_RE = /^(?:[0-9a-f-]{16,}|image|screenshot|clipboard|paste)\.[a-z0-9]+$/i;

function cleanMessageBodyForEvidences(body: string, hasVisualEvidences: boolean): string {
  const trimmed = body.trim();
  if (!trimmed || !hasVisualEvidences) return trimmed;
  const kept = trimmed
    .split(/\r?\n/)
    .filter(line => !PLACEHOLDER_FILE_LINE_RE.test(line.trim()));
  return kept.join('\n').trim();
}

function formatImageEvidenceCaption(
  ev: ReporterThreadDetail['messages'][number]['evidences'][number],
  i18n: WidgetI18n,
): string {
  if (ev.note?.trim()) return ev.note.trim();
  if (ev.kind === 'file' && ev.asset) {
    if (OPAQUE_FILENAME_RE.test(ev.asset.originalName)) {
      return `${i18n.strings.uploadedImageLabel} · ${formatBytes(ev.asset.sizeBytes)}`;
    }
    return ev.asset.originalName;
  }
  return ev.anchorLabel || ev.pageTitle || ev.route;
}

export function renderThreadDetailView(
  els: { titleEl: HTMLElement; subEl: HTMLElement; timelineEl: HTMLElement },
  api: WidgetApiClient,
  thread: ReporterThreadDetail,
  handlers: {
    onNavigateRoute: (route: string) => void;
    onOpenLightbox: (src: string) => void;
    onAction: (text: string, actionFor: string) => void;
    onQuickReply: (text: string, options: readonly string[]) => void;
    onViewInRequirements?: () => void;
    onOpenReleaseNote?: (releaseNoteId: string, threadId: string) => void;
    resolveReleaseNote?: (releaseNoteId: string) => ReleaseNoteInfo | null;
    viewerName?: string;
    readonly i18n?: WidgetI18n;
  },
): void {
  const i18n = handlers.i18n ?? DEFAULT_WIDGET_I18N;
  const s = i18n.strings;
  const isReq = thread.kind === 'requirement';
  els.titleEl.textContent = thread.title;
  els.subEl.innerHTML = '';

  const dot = document.createElement('span');
  dot.className = `sb-status-dot ${thread.status}`;
  const stSpan = document.createElement('span');
  stSpan.className = `sb-hist-status ${thread.status}${isReq && thread.status === 'needs_info' ? ' is-team' : ''}`;
  stSpan.textContent = getStatusLabel(thread.status, thread.kind, thread.isMine === false, i18n);
  const sep = document.createElement('span');
  sep.className = 'sb-meta-sep';
  sep.textContent = '·';
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'sb-route-jump';
  jump.textContent = `${thread.pageTitle || thread.route} ↗`;
  jump.addEventListener('click', () => handlers.onNavigateRoute(thread.route));
  els.subEl.append(dot, stSpan);
  const source = i18n.formatSource(thread.source);
  if (source) els.subEl.append(document.createTextNode(' · ' + source));
  if (isReq) {
    const reqBadge = document.createElement('span');
    reqBadge.className = 'sb-kind-badge sb-kind-badge-detail';
    reqBadge.dataset.kindBadge = 'requirement';
    reqBadge.textContent = s.reqBadgeDetail;
    els.subEl.appendChild(reqBadge);
  }
  const group = getThreadGroup(thread);
  if (thread.isMine === false && (thread.author || group)) {
    const sepAuthor = document.createElement('span');
    sepAuthor.className = 'sb-meta-sep';
    sepAuthor.textContent = '·';
    const chip = document.createElement('span');
    chip.className = 'sb-author-chip';
    chip.textContent = [thread.author, group].filter(Boolean).join(' · ');
    els.subEl.append(sepAuthor, chip);
  }
  els.subEl.append(sep, jump);

  resetLazyThumbObserver(els.timelineEl);
  els.timelineEl.innerHTML = '';
  const dark = isDarkContainer(els.timelineEl);
  thread.messages.forEach((m, mi) => {
    const el = document.createElement('div');
    el.className = `sb-entry ${m.role}`;

    if (m.role === 'system') {
      const isReqConversion = isRequirementConversionBody(m.body);
      const head = document.createElement('div');
      head.className = 'sb-sys-head';
      const titleWrap = document.createElement('span');
      titleWrap.className = 'sb-sys-title';
      const sysDot = document.createElement('span');
      sysDot.className = `sb-status-dot ${isReqConversion ? 'open' : 'resolved'}`;
      const strong = document.createElement('strong');
      strong.textContent = m.author;
      titleWrap.append(sysDot, strong);
      const ts = document.createElement('span');
      ts.className = 'sb-sys-time';
      ts.textContent = formatRelativeTime(m.createdAt, i18n);
      head.append(titleWrap, ts);
      const body = document.createElement('div');
      body.className = 'sb-sys-body';
      body.textContent = m.body;
      el.append(head, body);
      if (isReqConversion && handlers.onViewInRequirements) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'sb-sys-action';
        viewBtn.setAttribute('data-act', 'view-in-requirements');
        viewBtn.textContent = s.detailViewInRequirements;
        viewBtn.addEventListener('click', () => handlers.onViewInRequirements?.());
        el.appendChild(viewBtn);
      }
    } else {
      const head = document.createElement('div');
      head.className = 'sb-entry-head';
      const author = document.createElement('strong');
      author.textContent = m.role === 'reporter'
        ? resolveReporterAuthorLabel(m.author, thread, handlers.viewerName, i18n)
        : m.author;
      const ts = document.createElement('span');
      ts.textContent = formatRelativeTime(m.createdAt, i18n);
      head.append(author, ts);

      const hasVisualEvidences = m.evidences.some(ev => ev.kind === 'frame' || ev.kind === 'file' || Boolean(ev.asset));
      const displayBody = cleanMessageBodyForEvidences(m.body, hasVisualEvidences);
      el.append(head);
      if (displayBody) {
        const body = document.createElement('div');
        body.className = 'sb-entry-body';
        body.textContent = displayBody;
        el.append(body);
      }

      if (m.evidences.length > 0) {
        const grid = document.createElement('div');
        grid.className = 'sb-ev-grid';
        for (const ev of m.evidences) {
          const isImageAsset = Boolean(
            ev.asset
            && (['png', 'jpeg', 'webp'].includes(ev.asset.ext) || ev.asset.mime?.startsWith('image/')),
          );
          const isNonImageFile =
            (ev.kind === 'file' && !isImageAsset)
            || Boolean(ev.asset && ev.asset.kind === 'attachment' && !isImageAsset);
          if (isNonImageFile) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sb-ev-file';
            btn.innerHTML = FILE_ICON_SVG;
            const txt = document.createElement('span');
            txt.textContent = ev.asset
              ? `${ev.asset.originalName} · ${formatBytes(ev.asset.sizeBytes)}`
              : (ev.anchorLabel || ev.note || s.attachmentLabel);
            btn.appendChild(txt);
            if (ev.asset) {
              const aid = ev.asset.id;
              const fname = ev.asset.originalName;
              btn.addEventListener('click', () => void api.downloadAssetFile(aid, fname));
            }
            grid.appendChild(btn);
          } else if (ev.kind === 'frame' || ev.asset) {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'sb-ev-shot';
            if (ev.asset) {
              card.title = `${ev.asset.originalName} · ${formatBytes(ev.asset.sizeBytes)}`;
            }
            const previewBox = document.createElement('div');
            previewBox.className = 'sb-ev-preview';
            mountAsyncThumb(api, previewBox, ev.asset?.id ?? null, ev.annotation, dark, {
              scrollRoot: els.timelineEl,
              width: 136,
              height: 86,
            });
            const cap = document.createElement('span');
            cap.textContent = formatImageEvidenceCaption(ev, i18n);
            card.append(previewBox, cap);
            if (ev.asset) {
              const aid = ev.asset.id;
              card.addEventListener('click', () => {
                void api.fetchAssetObjectUrl(aid).then((u) => {
                  if (u) handlers.onOpenLightbox(u);
                });
              });
            }
            grid.appendChild(card);
          } else if (ev.kind === 'text' && (ev.note || ev.anchorLabel)) {
            const noteCard = document.createElement('div');
            noteCard.className = 'sb-ev-note';
            noteCard.textContent = ev.note || ev.anchorLabel;
            grid.appendChild(noteCard);
          }
        }
        if (grid.childElementCount > 0) el.appendChild(grid);
      }

      const action = thread.isMine && m.replyAction;
      if (m.role === 'agent' && mi === thread.messages.length - 1 && (action || m.quickReplies.length) && thread.status === 'needs_info') {
        const qr = document.createElement('div');
        qr.className = 'sb-quick-replies';
        const options = action ? [action === 'confirm_resolution' ? s.confirmResolution : s.requestPublic] : m.quickReplies;
        for (const opt of options) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'sb-qr-btn';
          btn.textContent = opt;
          btn.addEventListener('click', () => action ? handlers.onAction(opt, m.id) : handlers.onQuickReply(opt, options));
          qr.appendChild(btn);
        }
        el.appendChild(qr);
      }
    }

    els.timelineEl.appendChild(el);
  });

  const plan = thread.delivery;
  if (plan && thread.isMine && (plan.state !== 'offered' || thread.status === 'needs_info')) {
    const card = document.createElement('div');
    card.className = 'sb-delivery';
    const label = document.createElement('strong');
    label.textContent = plan.title;
    const audienceHint = ({
      self: '',
      shop: s.deliveryAudienceShop,
      managers: s.deliveryAudienceManagers,
      brand: s.deliveryAudienceBrand,
      brand_managers: s.deliveryAudienceBrandManagers,
    } as Record<string, string>)[plan.audience] ?? '';
    const detail = document.createElement('div');
    detail.textContent = plan.state === 'offered'
      ? [s.deliveryOffered, audienceHint, plan.pin && s.deliveryPin].filter(Boolean).join(' · ')
      : ({ running: s.deliveryRunning, created: s.deliveryCreated, failed: s.deliveryFailed })[plan.state];
    card.append(label, detail);
    const action = (name: string, mode: string) => {
      const button = document.createElement(mode === 'create' ? 'button' : 'a');
      if (button instanceof HTMLAnchorElement) {
        const target = new URL(location.href);
        target.search = '';
        target.hash = '';
        target.searchParams.set('handoff', thread.id);
        button.href = target.toString();
      } else button.type = 'button';
      button.textContent = name;
      button.className = 'sb-qr-btn';
      button.onclick = event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (mode === 'create') api.recordCreateClick(thread.id);
        const handled = !window.dispatchEvent(new CustomEvent('shipbox:delivery', { cancelable:true, detail:{ id: thread.id, mode } }));
        if (handled) event.preventDefault();
      };
      card.append(button);
    };
    if (plan.state === 'offered') {
      action(s.deliveryCreate, 'create');
      action(s.deliveryEdit, 'edit');
    } else if (plan.conversation) action(s.deliveryOpen, 'open');
    els.timelineEl.append(card);
  }

  const appendSystemCard = (dotStatus: string, label: string, bodyText: string) => {
    const card = document.createElement('div');
    card.className = 'sb-entry system';
    const head = document.createElement('div');
    head.className = 'sb-sys-head';
    const titleWrap = document.createElement('span');
    titleWrap.className = 'sb-sys-title';
    const sysDot = document.createElement('span');
    sysDot.className = `sb-status-dot ${dotStatus}`;
    const strong = document.createElement('strong');
    strong.textContent = label;
    titleWrap.append(sysDot, strong);
    const ts = document.createElement('span');
    ts.className = 'sb-sys-time';
    ts.textContent = formatRelativeTime(thread.updatedAt, i18n);
    head.append(titleWrap, ts);
    const body = document.createElement('div');
    body.className = 'sb-sys-body';
    body.textContent = bodyText;
    card.append(head, body);
    els.timelineEl.appendChild(card);
  };

  const lastMsg = thread.messages.at(-1);
  const resolutionNote = thread.resolutionNote?.trim() || '';
  const progressNote = thread.progressNote?.trim() || '';
  if ((thread.status === 'resolved' || thread.status === 'wontfix') && resolutionNote) {
    const alreadyInLastMsg = lastMsg?.role === 'reporter'
      ? thread.messages.at(-2)?.body === resolutionNote
      : lastMsg?.body.trim().includes(resolutionNote.slice(0, 32));
    if (!alreadyInLastMsg) {
      appendSystemCard(
        thread.status,
        thread.status === 'resolved'
          ? (isReq ? s.detailResolvedReqLabel : s.detailResolvedLabel)
          : s.detailWontfixLabel,
        resolutionNote,
      );
    }
  } else if (thread.status === 'open' && !isReq && thread.isMine !== false && (!thread.source || thread.source === 'user' || thread.source === 'delegated')) {
    if (progressNote && lastMsg?.body.trim() !== progressNote) appendSystemCard('open', s.detailInProgressLabel, progressNote);
    else if (!progressNote && lastMsg?.role === 'reporter') appendSystemCard('open', s.statusOpen, s.detailReceived);
  } else if (thread.status === 'in_progress' && progressNote) {
    appendSystemCard('in_progress', s.detailInProgressLabel, progressNote);
  }

  const releaseNoteId = thread.releaseNoteId?.trim();
  if (releaseNoteId && handlers.onOpenReleaseNote) {
    const info = handlers.resolveReleaseNote?.(releaseNoteId) ?? null;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'sb-release-link';
    card.setAttribute('data-act', 'open-release-note');
    card.setAttribute('data-release-note-id', releaseNoteId);

    const head = document.createElement('span');
    head.className = 'sb-release-link-head';
    const label = document.createElement('span');
    label.className = 'sb-release-link-label';
    label.textContent = info?.date ? `${s.detailReleaseNoteLabel} · ${info.date}` : s.detailReleaseNoteLabel;
    const arrow = document.createElement('span');
    arrow.className = 'sb-release-link-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    head.append(label, arrow);

    const title = document.createElement('span');
    title.className = 'sb-release-link-title';
    title.textContent = info?.title || s.detailReleaseNoteFallback;

    card.append(head, title);
    card.addEventListener('click', () => handlers.onOpenReleaseNote?.(releaseNoteId, thread.id));
    els.timelineEl.appendChild(card);
  }

  els.timelineEl.scrollTop = els.timelineEl.scrollHeight;
}
