import type { FeedbackContext } from '../../core/src/types.ts';
import type { CartItem } from './types-local.ts';

const fields = ['pageKey', 'pageVersion', 'pageState', 'pageScene', 'pageVariants'];

// Snapshot product labels only. Identity, sharing scope and permissions always come from the current session.
export function capturePageVersion(context?: FeedbackContext) {
  const extra = context?.extra;
  if (!extra?.pageKey || !extra.pageVersion || !['trial', 'original', 'default', 'available'].includes(extra.pageState)) return;
  const page: Record<string, string> = {};
  for (const key of fields.slice(0, 4)) {
    const value = extra[key];
    if (value && /^[a-zA-Z0-9_.-]{1,64}$/.test(value)) page[key] = value;
  }
  return page.pageKey && page.pageVersion ? page : undefined;
}

export function submissionPage(context: FeedbackContext | undefined, items: CartItem[]) {
  const source = items[0];
  if (!source) return { context, source };
  const page = capturePageVersion({ extra: source.page });
  if (!page && !context?.extra?.pageKey) return { context, source };
  const extra = { ...page };
  const versions = new Set(items.flatMap(item => {
    const p = capturePageVersion({ extra: item.page });
    return p ? [p.pageKey + '@' + p.pageVersion] : [];
  }));
  if (versions.size > 1) extra.pageVariants = [...versions].join(',').slice(0, 120);
  for (const [key, value] of Object.entries(context?.extra ?? {})) if (!fields.includes(key)) extra[key] = value;
  return { context: { ...context, extra }, source };
}
