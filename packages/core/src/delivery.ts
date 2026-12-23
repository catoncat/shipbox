export const sourceLabels: Record<string, string> = {
  user: '用户反馈',
  delegated: '助手代报',
  agent: '助手发现',
  external: '外部助手',
  audit: '自动巡检',
  error: '系统异常',
};
export function isUnconfirmedObservation(item: { readonly source?: unknown; readonly confirmedAt?: unknown }): boolean {
  return (item.source === 'agent' || item.source === 'external') && !item.confirmedAt;
}

export interface DeliveryPeople {
  received: number;
  clicked: number;
  created: number;
  requestedPublic: number;
}
export interface AppPlan {
  title: string;
  prompt: string;
  topic: string;
  pin: boolean;
  audience: 'self' | 'shop' | 'managers' | 'brand' | 'brand_managers';
}
export interface AppDelivery extends AppPlan {
  state: 'offered' | 'running' | 'created' | 'failed';
  afterPlatform?: boolean;
  conversation?: string;
  artifact?: string;
}
export function parseAppPlan(value: unknown): AppPlan | undefined {
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  const field = (key: string, max: number) => (typeof obj[key] === 'string' ? obj[key].trim().slice(0, max) : '');
  const title = field('title', 60),
    prompt = field('prompt', 1800),
    topic = field('topic', 40);
  if (!title || !prompt || !topic) return;
  const audience = field('audience', 20);
  return {
    title,
    prompt,
    topic,
    pin: obj.pin === true,
    audience:
      audience === 'managers' || audience === 'brand' || audience === 'brand_managers' || audience === 'shop'
        ? audience
        : 'self',
  };
}
