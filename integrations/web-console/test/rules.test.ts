import { expect, test } from 'bun:test';
import type { DaemonLocalConfig } from '@shipbox/daemon/client';
import { mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../../../packages/daemon/src/policy';
import { planWorker } from '../../../packages/daemon/src/model-plan';
import { assignTool, assignment, chooseModel, currentModels, sameModels } from '../src/model-presets';
import { readRules, writeRules } from '../src/rules';
import type { Patch } from '../src/types';

const read = (config: DaemonLocalConfig, app = '') => readRules({ config, resolved: resolvePolicyForApp(config, app || undefined), selfRepairable: true, availableModels: [] }, app);

// Round-trip the PATCH through the same validation, merge and reload as the daemon.
function persist(config: DaemonLocalConfig, patch: Patch, app = '') {
  const written = writeRules(patch, read(config, app), app);
  const next = mergeDaemonConfig(config, sanitizeDaemonConfigPatch(written));
  return sanitizeDaemonConfigPatch(JSON.parse(JSON.stringify(next)));
}

test('a change on the flow chart reaches the daemon and leaves the rest alone', () => {
  let config: DaemonLocalConfig = { httpPort: 4195, dispatch: { runner: 'claude', workerModelByTrack: { A: 'claude-a', B: 'claude-b' }, heavyWorkerModel: 'claude-heavy' } };
  const change = (patch: Patch, app = '') => { config = persist(config, patch, app); };

  expect(read(config).on.judge).toBe(false);
  change({ on: { judge: true } });
  expect(resolvePolicyForApp(config)).toMatchObject({ mode: 'acp-triage', triage: { enabled: true, engine: 'runner' } });

  // An older file without a profile per runner keeps its other models when one of them changes.
  const legacy = read(config);
  change({ models: chooseModel(currentModels(legacy), legacy.parentRoutes, 'bug', 'claude-new') });
  expect(read(config).pick).toMatchObject({ bug: 'claude-new', improve: 'claude-b', heavy: 'claude-heavy' });

  change({ on: { autoShip: true }, num: { timeout: 45 }, text: { ship: 'bun run deploy' } }, 'shop');
  expect(read(config, 'shop')).toMatchObject({ on: { autoShip: true, judge: true }, num: { timeout: 45 }, text: { ship: 'bun run deploy' } });
  expect(read(config, 'shop').own).toEqual(expect.arrayContaining(['autoShip', 'timeout', 'ship']));
  expect(read(config, 'other').on.autoShip).toBe(false);

  // One project can have an owner language of its own.
  change({ pick: { language: 'en' } }, 'shop');
  expect([resolvePolicyForApp(config).dispatch.language, resolvePolicyForApp(config, 'shop').dispatch.language]).toEqual(['auto', 'en']);
  expect(read(config, 'shop').own).toContain('language');

  change({ text: { ship: '' } }, 'shop');
  expect(resolvePolicyForApp(config, 'shop').dispatch.shipCommand).toBeNull();
  // Looking for problems in Shipbox itself is one setting for all apps.
  change({ on: { heal: true } }, 'shop');
  expect(config.selfHeal?.enabled).toBe(true);
  expect(config.httpPort).toBe(4195);

  change({ models: { ...currentModels(read(config)), runner: 'agy-acp' } });
  expect(resolvePolicyForApp(config)).toMatchObject({ dispatch: { runner: 'agy-acp' }, triage: { engine: 'agy-acp' } });
});

test('stage choices survive the console and project overrides without enabling automation', () => {
  let config: DaemonLocalConfig = { dispatch: { runner: 'pi' } };
  const initial = read(config);
  let models = currentModels(initial);
  for (const [role, runner, model] of [
    ['bug', 'codex', 'gpt-example'],
    ['review', 'claude', 'claude-example'],
    ['investigate', 'agy-acp', 'gemini-example'],
  ] as const) {
    models = chooseModel(assignTool(models, role, runner), initial.parentRoutes, role, model);
  }
  config = persist(config, { models });
  const order = { track: 'A', workerTier: null } as const;
  const plan = () => planWorker(resolvePolicyForApp(config, 'demo').dispatch, order);
  expect(read(config, 'demo').on.judge).toBe(false);
  expect(read(config, 'demo').pick.investigate).toBe('gemini-example');
  expect(plan()).toMatchObject({ runner: 'codex', workerModel: 'gpt-example', reviewRunner: 'claude', highRiskReviewModel: 'claude-example' });
  const demo = read(config, 'demo');
  const heavy = assignTool(currentModels(demo), 'heavy', 'pi');
  config = persist(config, { models: chooseModel(heavy, demo.parentRoutes, 'heavy', 'vendor/large') }, 'demo');
  expect(planWorker(resolvePolicyForApp(config, 'demo').dispatch, { ...order, workerTier: 'heavy' })).toMatchObject({ runner: 'pi', workerModel: 'vendor/large' });
  config = persist(config, { models: assignTool(currentModels(read(config, 'demo')), 'heavy', null) }, 'demo');
  expect(planWorker(resolvePolicyForApp(config, 'demo').dispatch, { ...order, workerTier: 'heavy' }).runner).toBe('codex');
});

test('profiles follow the default tool, presets switch tiers, and a cleared project choice keeps following the parent', () => {
  let config: DaemonLocalConfig = {
    mode: 'acp-triage', triage: { enabled: true, engine: 'agy-acp', autoRunBugfix: true },
    dispatch: {
      runner: 'agy-acp', runnerProfiles: { 'agy-acp': { workerModelByTrack: { A: 'gemini-example' } } },
      allowAutoShip: false, highRiskReview: true, verifyCommand: 'bun run check', shipCommand: 'bun run release',
    },
    perApp: { shop: { dispatch: { verifyCommand: 'bun run check:shop' } } },
  };
  const rules = (app = '') => read(config, app);
  const models = (app = '') => currentModels(rules(app));
  const run = (workerTier: 'economy' | 'heavy' | null = null, app = '') =>
    planWorker(resolvePolicyForApp(config, app || undefined).dispatch, { track: 'A', workerTier });
  const untouched = () => ['', 'shop'].map(app => {
    const { on, num, text } = rules(app);
    return { on, num, text };
  });
  const before = untouched();
  const change = (patch: Patch, app = '') => {
    config = persist(config, patch, app);
    expect(untouched()).toEqual(before);
    // Ordinary bugs should always use the default tool with its own remembered model.
    const shown = rules(app);
    expect(run(null, app)).toMatchObject({ runner: shown.runner, workerModel: shown.pick.bug });
  };
  expect(run()).toMatchObject({ runner: 'agy-acp', workerModel: 'gemini-example' });

  change({ models: { ...models(), runner: 'codex' } });
  change({ models: chooseModel(models(), rules().parentRoutes, 'bug', 'gpt-default') });
  expect(run()).toMatchObject({ runner: 'codex', workerModel: 'gpt-default' });
  expect(rules().localRoutes.bug ?? null).toBeNull();

  change({ models: { ...models(), runner: 'pi' } });
  expect(run().runner).toBe('pi');
  change({ models: chooseModel(models(), rules().parentRoutes, 'bug', 'vendor/daily') });
  expect(run()).toMatchObject({ runner: 'pi', workerModel: 'vendor/daily' });
  change({ presets: { 日常: models() } });
  change({ models: { ...models(), runner: 'codex' } });
  expect(run()).toMatchObject({ runner: 'codex', workerModel: 'gpt-default' });

  change({ models: assignTool(models(), 'light', 'pi') });
  change({ models: chooseModel(models(), rules().parentRoutes, 'light', 'vendor/fast') });
  change({ models: assignTool(models(), 'heavy', 'codex') });
  change({ models: chooseModel(models(), rules().parentRoutes, 'heavy', 'gpt-deep') });
  change({ presets: { 攻坚: models() } });
  expect(Object.keys(rules().presets).sort()).toEqual(['攻坚', '日常']);
  expect(run('economy')).toMatchObject({ runner: 'pi', workerModel: 'vendor/fast' });
  expect(run('heavy')).toMatchObject({ runner: 'codex', workerModel: 'gpt-deep' });

  change({ models: rules().presets.日常! });
  expect(sameModels(models(), rules().presets.日常!)).toBe(true);
  expect(run('heavy')).toMatchObject({ runner: 'pi', workerModel: 'vendor/daily' });
  change({ models: rules().presets.攻坚! });
  expect(sameModels(models(), rules().presets.攻坚!)).toBe(true);
  expect(run('economy')).toMatchObject({ runner: 'pi', workerModel: 'vendor/fast' });
  expect(run('heavy')).toMatchObject({ runner: 'codex', workerModel: 'gpt-deep' });

  change({ models: assignTool(models('shop'), 'heavy', 'pi') }, 'shop');
  change({ models: chooseModel(models('shop'), rules('shop').parentRoutes, 'heavy', 'vendor/shop') }, 'shop');
  expect(run('heavy', 'shop')).toMatchObject({ runner: 'pi', workerModel: 'vendor/shop' });
  expect(run('heavy').workerModel).toBe('gpt-deep');
  change({ models: assignTool(models('shop'), 'heavy', null) }, 'shop');
  expect(rules('shop').localRoutes.heavy).toBeNull();
  expect(assignment(models('shop'), rules('shop').parentRoutes, 'heavy')).toEqual({ runner: 'codex', model: 'gpt-deep' });
  expect(run('heavy', 'shop')).toMatchObject({ runner: 'codex', workerModel: 'gpt-deep' });
  const parent = assignTool(models(), 'heavy', 'pi');
  change({ models: chooseModel(parent, rules().parentRoutes, 'heavy', 'vendor/shared') });
  expect(assignment(models('shop'), rules('shop').parentRoutes, 'heavy')).toEqual({ runner: 'pi', model: 'vendor/shared' });
  expect(run('heavy', 'shop')).toMatchObject({ runner: 'pi', workerModel: 'vendor/shared' });
  expect(rules('shop').presets).toEqual({});
});

test('switching away preserves legacy models, fixed choices and the selected name of an identical copy', () => {
  let config: DaemonLocalConfig = { dispatch: { runner: 'agy-acp', workerModelByTrack: { A: 'gemini-one', B: 'gemini-two' } } };
  const active = () => currentModels(read(config));
  const save = (models: ReturnType<typeof active>, name: string) => {
    config = persist(config, { models, presets: { [name]: models }, selectedPreset: name });
    expect(read(config).selectedPreset).toBe(name);
    expect(sameModels(active(), read(config).presets[name]!)).toBe(true);
  };
  save({ ...active(), runner: 'codex' }, 'Development');
  save(active(), 'Copy');
  expect(active().runnerProfiles['agy-acp']?.workerModelByTrack).toEqual({ A: 'gemini-one', B: 'gemini-two' });
  const pinned = chooseModel(assignTool(active(), 'heavy', 'codex'), {}, 'heavy', 'gpt-example');
  save(chooseModel(assignTool(pinned, 'heavy', 'pi'), {}, 'heavy', 'vendor/fast'), 'Mixed');
  expect(assignTool(active(), 'heavy', 'codex').modelRoutes.heavy?.model).toBe('gpt-example');
});
