// Keep the page and its selected tab, never the whole query (search terms, tokens, record ids).
function tabQuery(search: string) {
  const tabs = new URLSearchParams(search).getAll('tab');
  return tabs.length === 1 && /^[a-z][\w-]{0,63}$/i.test(tabs[0]) ? '?tab=' + tabs[0] : '';
}

export function feedbackRoute(raw: string): string {
  let url: URL;
  try { url = new URL(raw, 'https://local.invalid'); } catch { return '/'; }
  if (!/^https?:$/.test(url.protocol) || url.pathname.startsWith('//')) return '/';
  const [anchor, query] = url.hash.split('?');
  const hash = /^#(?:!\/|\/)?[\w./%~-]*$/.test(anchor) ? anchor + (query ? tabQuery(query) : '') : '';
  return url.pathname + tabQuery(url.search) + hash;
}
