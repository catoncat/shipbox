const ATTACHMENT_PLACEHOLDER_RE = /^[^/\r\n]+\.[a-z0-9]{1,8}\s*·\s*\d+(?:\.\d+)?\s*(?:B|KB|MB)$/i;
const PUNCTUATION_ONLY_RE = /^[\s\p{P}\p{S}]+$/u;
const DEFAULT_PLACEHOLDER_LINES = new Set<string>(['纯文字想法', '补充截图或附件', '页面反馈']);

export function isPlaceholderFeedbackLine(line: string, pageTitle = ''): boolean {
  const cleaned = line.replace(/^\d+\.\s*/, '').trim();
  if (!cleaned) return true;
  if (DEFAULT_PLACEHOLDER_LINES.has(cleaned)) return true;
  if (ATTACHMENT_PLACEHOLDER_RE.test(cleaned)) return true;
  if (PUNCTUATION_ONLY_RE.test(cleaned)) return true;
  const pt = pageTitle.trim();
  if (pt && (cleaned === pt || cleaned === `${pt}反馈`)) return true;
  return false;
}

export function isPlaceholderFeedbackText(text: string | null | undefined, pageTitle = ''): boolean {
  if (typeof text !== 'string') return true;
  const lines = text.split(/\r?\n/);
  return lines.every(line => isPlaceholderFeedbackLine(line, pageTitle));
}
