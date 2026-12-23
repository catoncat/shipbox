import { Hairline, chip, h, icon, tx } from './primitives';
import { policy } from './state';
import { isAgentRunnerKind, isModelCompatibleWithRunner } from '../../../packages/daemon/src/runner-models';
import type { VNode } from './types';

export interface EffortVariant {
  readonly effort: string;
  readonly label: string;
  readonly id: string;
}

export interface ModelFamily {
  readonly key: string;
  readonly label: string;
  readonly subtitle: string;
  readonly variants: readonly EffortVariant[];
}

export interface ModelSlotBinding {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly runner: string;
  readonly emptyLabel: string;
  readonly onChange: (modelId: string) => void;
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};
const EFFORT_ID_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_RE = /\s*\((?:low|medium|high|xhigh|extra high|max)\)\s*$/i;

function isCompatibleModel(runner: string | undefined, model: string): boolean {
  return runner && isAgentRunnerKind(runner) ? isModelCompatibleWithRunner(runner, model) : Boolean(model.trim());
}

export function splitModelEffort(modelId: string): { base: string; effort: string } | null {
  const m = EFFORT_ID_RE.exec(modelId.trim());
  if (!m) return null;
  return { base: m[1]!, effort: m[2]!.toLowerCase() };
}

function cleanFamilyLabel(id: string, rawLabel?: string): string {
  const trimmed = rawLabel?.trim();
  if (!trimmed || trimmed === id) return id;
  return trimmed.replace(EFFORT_LABEL_RE, '').trim() || trimmed;
}

function effortRank(effort: string): number {
  if (effort === 'default') return -1;
  const idx = (EFFORT_ORDER as readonly string[]).indexOf(effort.toLowerCase());
  return idx >= 0 ? idx : 99;
}

function effortDisplay(effort: string): string {
  if (effort === 'default') return '默认';
  return EFFORT_LABELS[effort.toLowerCase()] ?? effort;
}

export function buildModelFamilies(runner: string, current: string): ModelFamily[] {
  const runnerList = runner ? policy.data?.modelsByRunner?.[runner] : undefined;
  const baseList = Array.isArray(runnerList)
    ? runnerList
    : (policy.data?.availableModels ?? []).filter(name => isCompatibleModel(runner, name));
  const ids = [...new Set([...baseList, ...(current ? [current] : [])])];
  const labels = policy.data?.modelLabels ?? {};
  const idSet = new Set(ids);

  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const split = splitModelEffort(id);
    if (!split) continue;
    const list = groups.get(split.base) ?? [];
    list.push(id);
    groups.set(split.base, list);
  }

  const seen = new Set<string>();
  const families: ModelFamily[] = [];
  for (const id of ids) {
    const split = splitModelEffort(id);
    const groupKey = split && groups.has(split.base) ? split.base : (groups.has(id) ? id : null);
    const grouped = groupKey ? groups.get(groupKey) : undefined;
    const hasBare = groupKey ? idSet.has(groupKey) : false;
    const memberCount = (grouped?.length ?? 0) + (hasBare && groupKey && !grouped?.includes(groupKey) ? 1 : 0);
    if (groupKey && grouped && memberCount >= 2) {
      if (seen.has(groupKey)) continue;
      seen.add(groupKey);
      const variants: EffortVariant[] = [];
      if (hasBare && !grouped.includes(groupKey)) {
        variants.push({ effort: 'default', label: effortDisplay('default'), id: groupKey });
      }
      for (const variantId of grouped) {
        const parsed = splitModelEffort(variantId)!;
        variants.push({ effort: parsed.effort, label: effortDisplay(parsed.effort), id: variantId });
      }
      variants.sort((a, b) => effortRank(a.effort) - effortRank(b.effort));
      const sample = variants.find(v => v.effort !== 'default') ?? variants[0]!;
      const sampleLabel = cleanFamilyLabel(sample.id, labels[sample.id]);
      const baseLabel = sampleLabel === sample.id ? groupKey : sampleLabel;
      families.push({
        key: groupKey,
        label: baseLabel,
        subtitle: groupKey,
        variants,
      });
    } else {
      const display = labels[id]?.trim() || id;
      families.push({
        key: id,
        label: display,
        subtitle: display === id ? '' : id,
        variants: [{ effort: '', label: '', id }],
      });
    }
  }
  return families;
}

export function findFamilyForModel(families: readonly ModelFamily[], modelId: string): ModelFamily | null {
  if (!modelId) return null;
  return families.find(f => f.variants.some(v => v.id === modelId)) ?? null;
}

export function pickVariantForFamily(family: ModelFamily, preferredEffort?: string | null): string {
  if (family.variants.length === 1) return family.variants[0]!.id;
  if (preferredEffort) {
    const exact = family.variants.find(v => v.effort === preferredEffort.toLowerCase());
    if (exact) return exact.id;
  }
  return (
    family.variants.find(v => v.effort === 'medium') ??
    family.variants.find(v => v.effort === 'high') ??
    family.variants[0]!
  ).id;
}

export function ModelField(binding: ModelSlotBinding): VNode {
  const { key, label, value, runner, emptyLabel, onChange } = binding;
  const families = buildModelFamilies(runner, value);
  const currentFamily = findFamilyForModel(families, value);
  const hasEfforts = Boolean(currentFamily && currentFamily.variants.length > 1);
  const currentEffort = hasEfforts ? (currentFamily!.variants.find(v => v.id === value)?.effort ?? '') : '';
  const displayName = !value ? emptyLabel : (currentFamily?.label ?? value);

  return h(
    'Column',
    { gap: 5, fillWidth: true, minWidth: 0 },
    tx(label, { fontSize: 11.5, fontWeight: 500, textColor: 'textMuted' }),
    h(
      'Row',
      { gap: 6, alignItems: 'center', fillWidth: true, minWidth: 0 },
      h(
        'ButtonBase',
        {
          key,
          label: `${label}：${displayName}`,
          height: 30,
          padding: [0, 10],
          radius: 7,
          grow: 1,
          minWidth: 0,
          alignItems: 'center',
          background: 'background',
          border: [1, 'border/70'],
          cursor: 'pointer',
          hover: { background: 'surfaceHover' },
          pressed: { background: 'surfacePressed' },
          onClick: () => {
            policy.modelPicker = { key, label, emptyLabel };
            policy.modelSearch = '';
            $metrix.invalidate();
          },
        },
        h(
          'Row',
          { gap: 6, alignItems: 'center', fillWidth: true, minWidth: 0 },
          tx(displayName, {
            fontSize: 12.5,
            fontWeight: value ? 500 : 400,
            textColor: value ? 'text' : 'textMuted',
            grow: 1,
            minWidth: 0,
          }),
          icon('chevR', 12, 'textMuted'),
        ),
      ),
      hasEfforts
        ? h('Select', {
            key: key + '-effort',
            width: 96,
            shrink: 0,
            value: currentEffort,
            items: currentFamily!.variants.map(v => ({ value: v.effort, label: v.label })),
            onChange: (nextEffort: unknown) => {
              const target = currentFamily!.variants.find(v => v.effort === String(nextEffort));
              if (target) onChange(target.id);
              $metrix.invalidate();
            },
          })
        : null,
    ),
  );
}

export function ModelPickerModal(bindings: readonly ModelSlotBinding[]): VNode | null {
  const picker = policy.modelPicker;
  if (!picker) return null;
  const binding = bindings.find(b => b.key === picker.key);
  if (!binding) return null;

  const close = () => {
    policy.modelPicker = null;
    policy.modelSearch = '';
    $metrix.invalidate();
  };
  const choose = (modelId: string) => {
    binding.onChange(modelId);
    close();
  };

  const families = buildModelFamilies(binding.runner, binding.value);
  const currentEffort = splitModelEffort(binding.value)?.effort ?? null;
  const q = policy.modelSearch.trim();
  const ql = q.toLowerCase();
  const filtered = ql
    ? families.filter(f =>
        f.label.toLowerCase().includes(ql) ||
        f.subtitle.toLowerCase().includes(ql) ||
        f.variants.some(v => v.id.toLowerCase().includes(ql)),
      )
    : families;
  const hasExactMatch = Boolean(q && families.some(f => f.key.toLowerCase() === ql || f.variants.some(v => v.id.toLowerCase() === ql)));

  const optionRow = (key: string, title: string, subtitle: string, active: boolean, badge: string, onClick: () => void): VNode =>
    h(
      'ButtonBase',
      {
        key,
        label: title,
        fillWidth: true,
        padding: [8, 10],
        radius: 7,
        cursor: 'pointer',
        background: active ? 'surfaceHover' : 'transparent',
        hover: { background: 'surfaceHover' },
        pressed: { background: 'surfacePressed' },
        onClick,
      },
      h(
        'Row',
        { gap: 8, alignItems: 'center', fillWidth: true, minWidth: 0 },
        h(
          'Column',
          { gap: 1, grow: 1, minWidth: 0 },
          tx(title, { fontSize: 12.5, fontWeight: active ? 600 : 500, textColor: 'text' }),
          subtitle ? tx(subtitle, { fontSize: 11, textColor: 'textMuted' }) : null,
        ),
        badge ? chip(badge, { key: key + '-badge' }) : null,
        active ? icon('check', 13, 'accent') : null,
      ),
    );

  return h(
    'Modal',
    { open: true, key: 'model-picker-modal', onDismiss: close },
    h(
      'Column',
      { width: 460, gap: 10, shortcuts: { Escape: close } },
      h(
        'Row',
        { gap: 8, alignItems: 'center', fillWidth: true },
        tx(`选择${binding.label}`, { fontSize: 14, fontWeight: 650, grow: 1 }),
        h('Button', { key: 'model-picker-close', text: '关闭', onClick: close }),
      ),
      h('SearchField', {
        key: 'model-picker-search',
        autoFocus: true,
        value: policy.modelSearch,
        placeholder: '搜索模型名或 ID，或输入自定义 ID…',
        fillWidth: true,
        onChange: (val: unknown) => {
          policy.modelSearch = String(val ?? '');
          $metrix.invalidate();
        },
        onSubmit: () => {
          const exactVariant = ql
            ? families.flatMap(f => f.variants).find(v => v.id.toLowerCase() === ql)
            : undefined;
          if (exactVariant) choose(exactVariant.id);
          else if (filtered.length === 1) choose(pickVariantForFamily(filtered[0]!, currentEffort));
          else if (q) choose(q);
        },
      }),
      Hairline('border/50'),
      h(
        'Scroll',
        { key: 'model-picker-list', height: 320, fillWidth: true },
        h(
          'Column',
          { gap: 2, fillWidth: true, paddingRight: 4 },
          !q
            ? optionRow('model-opt-default', binding.emptyLabel, '清除指定模型', !binding.value, '', () => choose(''))
            : null,
          q && !hasExactMatch
            ? optionRow('model-opt-custom', `使用自定义模型：${q}`, '直接写入该模型 ID', binding.value === q, '自定义', () => choose(q))
            : null,
          ...filtered.map(f => {
            const active = f.variants.some(v => v.id === binding.value);
            const badge = f.variants.length > 1 ? `${f.variants.length} 档` : '';
            const subtitle = f.subtitle || (f.variants.length > 1 ? f.variants.map(v => v.label).join(' / ') : '');
            return optionRow(
              'model-opt-' + f.key,
              f.label,
              subtitle,
              active,
              badge,
              () => choose(pickVariantForFamily(f, currentEffort)),
            );
          }),
          filtered.length === 0 && !q
            ? h(
                'Box',
                { padding: [20, 12], alignItems: 'center', fillWidth: true },
                tx('暂无可选模型，请点击「刷新模型」重新探测。', { fontSize: 12, textColor: 'textMuted' }),
              )
            : null,
        ),
      ),
    ),
  );
}
