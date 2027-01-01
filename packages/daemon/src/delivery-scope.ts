import type { DaemonStoreApi } from './types';

export const PREVIEW_ONLY = '负责人要求先看分支。收到「允许合入主干」后才能合入和发布。';

type Scope = 'ship' | 'preview' | 'local';

function instruction(text: string): Scope | undefined {
  const body = text.trim();
  if (/^(?:\/ship|允许合入主干|确认合入主干|merge (?:in)?to main)[。.!！]?$/i.test(body)) return 'ship';
  if (/^\/preview$/i.test(body)) return 'preview';
  if (/^(?:\/local|仅本地)$/i.test(body)) return 'local';
  const noPush = /(?:不|别|禁止|暂缓|取消).{0,10}(?:推|上传|push)|\b(?:never|not|don't|avoid|without|no)\b.{0,16}\bpush/i;
  if (noPush.test(body)) return 'local';
  const branch = /分支|\bbranch\b/i.test(body);
  const hold = /(?:不要|别|禁止|暂不|不许|不用|不允许|先不).{0,6}(?:合并|合入|部署|发布|上线)|\b(?:do not|don't|never|no) (?:merge|deploy)/i.test(body);
  if (!branch && !hold) return;
  const push = /(?:^|[，。！,\n]\s*)(?:请|只|仅|直接|先|然后|只需|只要)?推(?:送)?(?:到\s*(?:github|远[端程])|(?:这个|该|一个)?分支)|^(?:please )?push (?:only )?(?:to )?(?:the |a |this )?(?:[\w-]+ )?branch\b/i.test(body);
  if (!hold && !push && !/预览|链接|先看|只(?:要|推)|(?:仅|只|先)(?:建|开|创建|写|做).{0,6}分支|\b(?:link|preview|review|only)\b/i.test(body)) return;
  return branch && push && !/[?？]|如果|假如|\bif\b/i.test(body) ? 'preview' : 'local';
}

function requestedScope(store: DaemonStoreApi, id: string): Scope {
  const messages = [
    ...store.discussions.list(id).map(d => ({ at: d.createdAt, body: d.question })),
    ...store.operatorNotes.list(id).filter(n => !n.origin || n.origin === 'request' || (n.origin === 'merge' && n.body === '/local'))
      .map(n => ({ at: n.createdAt, body: n.body })),
  ];
  let latest = '';
  let scope: Scope = 'ship';
  for (const message of messages) {
    if (message.at < latest) continue;
    const next = instruction(message.body);
    if (!next || (latest === message.at && (next === 'ship' || scope === 'local'))) continue;
    latest = message.at;
    scope = next;
  }
  return scope;
}

export function deliveryScope(store: DaemonStoreApi, id: string): Scope {
  const parent = store.getWorkOrder(id)?.parentId;
  if (parent && requestedScope(store, parent) !== 'ship') return 'local';
  return requestedScope(store, id);
}
