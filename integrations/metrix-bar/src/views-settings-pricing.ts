import { DEFAULT_FALLBACK_MODEL, normalizeModelName, resolvePrice, type FallbackModelPrice } from '../../../packages/core/src/cost/pricing';
import type { ModelPriceRule } from '../../../packages/core/src/types';
import { savePricing } from './actions';
import { Card, NoticeBar, SectionTitle, h, icon, tx } from './primitives';
import { policy, ui } from './state';
import type { ModelPriceRuleView, VNode } from './types';

const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const EFFORT_FAMILY_PREFIX_RE = /^(?:gemini|claude|gpt|o1|o3|o4|codex)-/i;
const PRICE_KEYS = ['inputUsdPer1m', 'cacheReadUsdPer1m', 'cacheWriteUsdPer1m', 'outputUsdPer1m'] as const;

function multiVariantBases(): Set<string> {
  const counts = new Map<string, number>();
  const all = [
    ...(policy.data?.availableModels ?? []),
    ...Object.values(policy.data?.modelsByRunner ?? {}).flatMap(list => list ?? []),
  ];
  for (const id of new Set(all)) {
    const norm = normalizeModelName(id);
    if (!EFFORT_SUFFIX_RE.test(norm)) continue;
    const base = norm.replace(EFFORT_SUFFIX_RE, '').trim();
    if (base) counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count >= 2).map(([base]) => base));
}

export function suggestPricingMatch(modelId: string, knownBases?: ReadonlySet<string>): string {
  const norm = normalizeModelName(modelId);
  if (!norm) return '';
  if (EFFORT_SUFFIX_RE.test(norm)) {
    const stripped = norm.replace(EFFORT_SUFFIX_RE, '').trim();
    if (stripped && (EFFORT_FAMILY_PREFIX_RE.test(norm) || knownBases?.has(stripped))) return stripped;
  }
  return norm;
}

function effectiveRulePrices(rule: ModelPriceRuleView): Record<(typeof PRICE_KEYS)[number], number> {
  const schedules = Array.isArray(rule.schedules) ? rule.schedules as Array<Record<string, unknown>> : null;
  const fallback = schedules?.length ? schedules[0] : undefined;
  const pick = (key: (typeof PRICE_KEYS)[number]): number => {
    const top = Number(rule[key]);
    if (Number.isFinite(top)) return top;
    const sched = Number(fallback?.[key]);
    return Number.isFinite(sched) ? sched : 0;
  };
  return {
    inputUsdPer1m: pick('inputUsdPer1m'),
    cacheReadUsdPer1m: pick('cacheReadUsdPer1m'),
    cacheWriteUsdPer1m: pick('cacheWriteUsdPer1m'),
    outputUsdPer1m: pick('outputUsdPer1m'),
  };
}

function findUnpricedModels(activeModels: readonly string[], rules: readonly ModelPriceRuleView[], fallback?: FallbackModelPrice): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const bases = multiVariantBases();
  const ctx = {
    models: rules as readonly ModelPriceRule[],
    fallbackModel: fallback ?? DEFAULT_FALLBACK_MODEL,
  };
  for (const raw of activeModels) {
    const id = raw.trim();
    if (!id) continue;
    const resolved = resolvePrice(id, '', ctx);
    if (resolved.matched) continue;
    const suggested = suggestPricingMatch(id, bases);
    if (!suggested || seen.has(suggested)) continue;
    seen.add(suggested);
    out.push(suggested);
  }
  return out;
}

function TextField(label: string, key: string, value: string, placeholder: string, onChange: (v: string) => void): VNode {
  return h(
    'Column',
    { gap: 5, fillWidth: true, minWidth: 0 },
    tx(label, { fontSize: 11.5, fontWeight: 500, textColor: 'textMuted' }),
    h('TextInput', {
      key,
      value,
      placeholder,
      fillWidth: true,
      onChange: (v: unknown) => { onChange(String(v ?? '')); $metrix.invalidate(); },
    }),
  );
}

function NumberField(label: string, key: string, value: number | undefined, onChange: (v: number) => void): VNode {
  return h(
    'Column',
    { gap: 5, fillWidth: true, minWidth: 0 },
    tx(label, { fontSize: 11.5, fontWeight: 500, textColor: 'textMuted' }),
    h('NumberInput', {
      key,
      value: Number.isFinite(value) ? value : 0,
      min: 0,
      step: 0.0001,
      fillWidth: true,
      onChange: (v: unknown) => { onChange(Number(v) || 0); $metrix.invalidate(); },
    }),
  );
}

function formatRuleSummary(rule: ModelPriceRuleView): string {
  const prices = effectiveRulePrices(rule);
  return `$${prices.inputUsdPer1m} / $${prices.outputUsdPer1m}`;
}

function makeRuleUid(baseName: string, rules: readonly ModelPriceRuleView[]): string {
  const used = new Set(rules.map(r => r._uid || r.match));
  const base = baseName.trim() || 'rule';
  let uid = base;
  for (let i = 2; used.has(uid); i += 1) uid = `${base}#${i}`;
  return uid;
}

export function PricingEditorCard(isSplit: boolean, activeModels: readonly string[]): VNode | null {
  const pricing = policy.pricingDraft;
  if (!pricing) return null;
  const pricingRules = pricing.models ?? [];

  const q = policy.pricingSearch.trim().toLowerCase();
  const filteredRules = q
    ? pricingRules.filter(rule =>
        rule.match.toLowerCase().includes(q) || (rule.label || '').toLowerCase().includes(q),
      )
    : pricingRules;

  const selectedRule = filteredRules.find(r => (policy.pricingSelectedUid && r._uid === policy.pricingSelectedUid) || r.match === policy.pricingMatch)
    ?? filteredRules[0]
    ?? null;
  const pricingIndex = selectedRule ? pricingRules.indexOf(selectedRule) : -1;
  const selectedPrices = selectedRule ? effectiveRulePrices(selectedRule) : null;

  const updatePricingRule = (patch: Record<string, unknown>) => {
    if (pricingIndex < 0) return;
    const touchesPrice = PRICE_KEYS.some(key => key in patch);
    const nextRules = pricingRules.map((rule, index) => {
      if (index !== pricingIndex) return rule;
      const baseFields = touchesPrice && rule.schedules?.length
        ? { ...rule, ...effectiveRulePrices(rule) }
        : rule;
      const next: Record<string, unknown> = { ...baseFields, ...patch };
      if (touchesPrice) delete next.schedules;
      return next as ModelPriceRuleView;
    });
    policy.pricingDraft = { ...pricing, models: nextRules };
    if (typeof patch.match === 'string') policy.pricingMatch = patch.match;
  };

  const addPricingRule = (preset?: string) => {
    let match = (preset ?? '').trim();
    if (!match) {
      const base = '新模型-' + (pricingRules.length + 1);
      match = base;
      for (let i = 2; pricingRules.some(rule => rule.match === match); i++) match = base + '-' + i;
    } else {
      const existing = pricingRules.find(rule => rule.match === match);
      if (existing) {
        policy.pricingMatch = existing.match;
        policy.pricingSelectedUid = existing._uid ?? existing.match;
        policy.pricingSearch = '';
        $metrix.invalidate();
        return;
      }
    }
    const uid = makeRuleUid(match, pricingRules);
    const nextRules = [...pricingRules, {
      _uid: uid, match, label: match, inputUsdPer1m: 0, cacheReadUsdPer1m: 0, cacheWriteUsdPer1m: 0, outputUsdPer1m: 0,
    }];
    policy.pricingDraft = { ...pricing, models: nextRules };
    policy.pricingMatch = match;
    policy.pricingSelectedUid = uid;
    policy.pricingSearch = '';
    $metrix.invalidate();
  };

  const deleteSelectedRule = () => {
    if (!selectedRule || pricingIndex < 0 || pricingRules.length <= 1) return;
    const nextRules = pricingRules.filter((_, index) => index !== pricingIndex);
    const nextSelected = nextRules[Math.min(pricingIndex, nextRules.length - 1)]!;
    policy.pricingDraft = { ...pricing, models: nextRules };
    policy.pricingMatch = nextSelected.match;
    policy.pricingSelectedUid = nextSelected._uid ?? nextSelected.match;
    $metrix.invalidate();
  };

  const fallback = pricing.fallbackModel as FallbackModelPrice | undefined;
  const unpriced = findUnpricedModels(activeModels, pricingRules, fallback);
  const fbInput = fallback?.inputUsdPer1m ?? DEFAULT_FALLBACK_MODEL.inputUsdPer1m;
  const fbOutput = fallback?.outputUsdPer1m ?? DEFAULT_FALLBACK_MODEL.outputUsdPer1m;
  const rateHint = typeof pricing.usdToCny === 'number' && pricing.usdToCny > 0
    ? ` · 汇率 1 USD = ${pricing.usdToCny} CNY`
    : '';

  return Card(
    { gap: 12, padding: [15, 16] },
    SectionTitle(
      '模型计费',
      h(
        'Row',
        { gap: 8, alignItems: 'center' },
        h('Button', {
          key: 'btn-pricing-delete',
          text: '删除规则',
          disabled: Boolean(ui.busy) || !selectedRule || pricingRules.length <= 1,
          onClick: () => deleteSelectedRule(),
        }),
        h('Button', {
          key: 'btn-pricing-add',
          text: '新增覆盖',
          disabled: Boolean(ui.busy),
          onClick: () => addPricingRule(),
        }),
      ),
    ),
    tx(`按 token 用量计价，保存后覆盖内置价格表，下一次调用立即生效${rateHint}。`, { fontSize: 11.5, textColor: 'textMuted' }),
    unpriced.length
      ? h(
          'Column',
          { gap: 8, fillWidth: true },
          NoticeBar(
            'warning',
            `当前策略有 ${unpriced.length} 个模型未匹配计费规则，将按兜底价 ($${fbInput} / $${fbOutput} per 1M) 估算`,
            '补齐规则并填好单价后点击「保存计费」。',
          ),
          h(
            'Row',
            { gap: 6, wrap: true, fillWidth: true },
            ...unpriced.map(match =>
              h('Button', {
                key: 'btn-pricing-fill-' + match,
                text: `补齐 ${match}`,
                disabled: Boolean(ui.busy),
                onClick: () => addPricingRule(match),
              }),
            ),
          ),
        )
      : null,
    h(
      'Column',
      { gap: 6, fillWidth: true },
      h('SearchField', {
        key: 'pol-pricing-search',
        value: policy.pricingSearch,
        placeholder: `搜索计费规则（共 ${pricingRules.length} 条）…`,
        fillWidth: true,
        onChange: (v: unknown) => {
          policy.pricingSearch = String(v ?? '');
          $metrix.invalidate();
        },
      }),
      h(
        'Box',
        {
          radius: 8,
          background: 'background',
          border: [1, 'border/60'],
          padding: 4,
          fillWidth: true,
        },
        h(
          'Scroll',
          { key: 'pol-pricing-list', height: 152, fillWidth: true },
          h(
            'Column',
            { gap: 2, fillWidth: true, paddingRight: 4 },
            ...filteredRules.map((rule, index) => {
              const active = rule === selectedRule;
              const priceSummary = formatRuleSummary(rule);
              const uid = rule._uid ?? String(index);
              return h(
                'ButtonBase',
                {
                  key: 'pricing-rule-' + uid,
                  label: rule.label || rule.match,
                  fillWidth: true,
                  padding: [6, 9],
                  radius: 6,
                  cursor: 'pointer',
                  background: active ? 'surfaceHover' : 'transparent',
                  hover: { background: 'surfaceHover' },
                  pressed: { background: 'surfacePressed' },
                  onClick: () => {
                    policy.pricingMatch = rule.match;
                    policy.pricingSelectedUid = rule._uid ?? null;
                    $metrix.invalidate();
                  },
                },
                h(
                  'Row',
                  { gap: 8, alignItems: 'center', fillWidth: true, minWidth: 0 },
                  tx(rule.label || rule.match, {
                    fontSize: 12,
                    fontWeight: active ? 600 : 500,
                    textColor: 'text',
                    shrink: 0,
                  }),
                  tx(rule.match, {
                    fontSize: 11,
                    textColor: 'textMuted',
                    grow: 1,
                    minWidth: 0,
                  }),
                  priceSummary
                    ? tx(priceSummary, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 })
                    : null,
                  active ? icon('check', 12, 'accent') : null,
                ),
              );
            }),
            filteredRules.length === 0
              ? h(
                  'Box',
                  { padding: [16, 8], alignItems: 'center', fillWidth: true },
                  tx(pricingRules.length === 0 ? '暂无计费规则，点击「新增覆盖」创建。' : '没有匹配的计费规则', { fontSize: 11.5, textColor: 'textMuted' }),
                )
              : null,
          ),
        ),
      ),
    ),
    selectedRule && selectedPrices
      ? h(
          'Column',
          { gap: 10, fillWidth: true },
          h(
            'Grid',
            { columns: isSplit ? 2 : 1, gap: 12, fillWidth: true },
            TextField('匹配名', 'pol-pricing-match', selectedRule.match, '模型 ID 片段', value => updatePricingRule({ match: value })),
            TextField('显示名称', 'pol-pricing-label', selectedRule.label || '', '模型名称', value => updatePricingRule({ label: value })),
            NumberField('输入 (USD / 1M tokens)', 'pol-pricing-input', selectedPrices.inputUsdPer1m, value => updatePricingRule({ inputUsdPer1m: value })),
            NumberField('缓存读取 (USD / 1M)', 'pol-pricing-cache-read', selectedPrices.cacheReadUsdPer1m, value => updatePricingRule({ cacheReadUsdPer1m: value })),
            NumberField('缓存写入 (USD / 1M)', 'pol-pricing-cache-write', selectedPrices.cacheWriteUsdPer1m, value => updatePricingRule({ cacheWriteUsdPer1m: value })),
            NumberField('输出 (USD / 1M tokens)', 'pol-pricing-output', selectedPrices.outputUsdPer1m, value => updatePricingRule({ outputUsdPer1m: value })),
          ),
          selectedRule.schedules?.length
            ? tx('此规则当前按时间档期计价；修改上面的价格后会改为固定价规则。', { fontSize: 11, textColor: 'warning' })
            : selectedPrices.inputUsdPer1m === 0 && selectedPrices.outputUsdPer1m === 0
              ? tx('当前规则输入与输出单价均为 $0，请填写真实单价后再保存。', { fontSize: 11, textColor: 'warning' })
              : null,
        )
      : null,
    h('Row', { gap: 10, justify: 'end', fillWidth: true },
      h('PrimaryButton', {
        key: 'btn-pricing-save',
        text: ui.busy === 'save-pricing' ? '保存中…' : '保存计费',
        disabled: Boolean(ui.busy),
        onClick: () => savePricing(),
      }),
    ),
  );
}
