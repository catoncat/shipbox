import { expect, test } from 'bun:test';
import { triageRunner } from '../src/intake-step';
import { planWorker } from '../src/model-plan';
import { mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../src/policy';

test('a cleared project route inherits later global changes, and a cleared global route uses the project profile', () => {
  const codex = { runner: 'codex', model: 'gpt-example' } as const;
  const pi = { runner: 'pi', model: 'example/basic' } as const;
  let config = sanitizeDaemonConfigPatch({
    dispatch: { runner: 'pi', modelRoutes: { bug: codex, review: pi } },
    perApp: { shop: { dispatch: {
      runner: 'agy-acp', runnerProfiles: { 'agy-acp': { workerModelByTrack: { A: 'gemini-example' } } },
      modelRoutes: { bug: pi, heavy: codex },
    } } },
  });
  const run = () => planWorker(resolvePolicyForApp(config, 'shop').dispatch, { track: 'A', workerTier: null });
  expect(run()).toMatchObject({ runner: 'pi', workerModel: pi.model });
  config = mergeDaemonConfig(config, sanitizeDaemonConfigPatch({ perApp: { shop: { dispatch: { modelRoutes: { bug: null } } } } }));
  expect(config.perApp?.shop?.dispatch?.modelRoutes).toEqual({ bug: null, heavy: codex });
  expect(run()).toMatchObject({ runner: 'codex', workerModel: codex.model, reviewRunner: 'pi' });
  config = mergeDaemonConfig(config, { dispatch: { modelRoutes: { bug: pi } } });
  expect(run()).toMatchObject({ runner: 'pi', workerModel: pi.model });
  config = mergeDaemonConfig(config, { dispatch: { modelRoutes: { bug: null } } });
  config = sanitizeDaemonConfigPatch(JSON.parse(JSON.stringify(config)));
  expect(run()).toMatchObject({ runner: 'agy-acp', workerModel: 'gemini-example', highRiskReviewModel: pi.model });
});

test('AI triage follows a runner-only switch unless a stage pins it, and never enables AI for heuristic intake', () => {
  const base = sanitizeDaemonConfigPatch({
    triage: { engine: 'agy-acp' }, dispatch: { runner: 'agy-acp', runnerProfiles: { pi: { triageModel: 'example/basic' } } },
    perApp: {
      manual: { triage: { engine: 'heuristic' } },
      pinned: { dispatch: { modelRoutes: { triage: { runner: 'agy-acp', model: 'gemini-example' } } } },
    },
  });
  const switched = mergeDaemonConfig(base, { dispatch: { runner: 'pi' } });
  const policy = resolvePolicyForApp(switched);
  expect(policy.triage).toMatchObject({ engine: 'runner', model: 'example/basic' });
  expect(triageRunner(policy)).toBe('pi');
  expect(resolvePolicyForApp(switched, 'pinned').triage).toMatchObject({ engine: 'agy-acp', model: 'gemini-example' });
  expect(resolvePolicyForApp(switched, 'manual').triage.engine).toBe('heuristic');
  expect(resolvePolicyForApp({ triage: { engine: 'agy-acp' } }).dispatch.runner).toBe('agy-acp');
});

test('named model choices round-trip independently by scope without changing active policies', () => {
  const pi = { runner: 'pi', runnerProfiles: { pi: { triageModel: 'example/small' } }, modelRoutes: {} } as const;
  const codex = { runner: 'codex', runnerProfiles: {}, modelRoutes: { bug: { runner: 'codex', model: 'gpt-example' } } } as const;
  let config = sanitizeDaemonConfigPatch({ dispatch: { runner: 'agy-acp' }, perApp: { shop: { dispatch: { runner: 'pi' } } } });
  const active = () => [resolvePolicyForApp(config), resolvePolicyForApp(config, 'shop')];
  const before = active();
  const change = (patch: unknown) => {
    const saved = mergeDaemonConfig(config, sanitizeDaemonConfigPatch(patch));
    config = sanitizeDaemonConfigPatch(JSON.parse(JSON.stringify(saved)));
  };
  change({ modelPresets: { ' 写作 ': pi, 开发: codex }, perApp: { shop: { modelPresets: { 开发: pi } } } });
  expect(config.modelPresets).toEqual({ 写作: pi, 开发: codex });
  expect(active()).toEqual(before);
  change({ modelPresets: { 写作: codex } });
  change({ dispatch: { runner: 'agy-acp' } });
  expect(config.modelPresets).toEqual({ 写作: codex, 开发: codex });
  change({ modelPresets: { 开发: null } });
  expect(config.modelPresets).toEqual({ 写作: codex });
  expect(config.perApp?.shop?.modelPresets).toEqual({ 开发: pi });
  change({ perApp: { shop: { modelPresets: { 开发: null } } } });
  expect(config.perApp?.shop?.modelPresets).toBeUndefined();
  expect(active()).toEqual(before);
});

test('model presets keep only allowed names, tools and model fields', () => {
  const profile = { triageModel: '', investigateModel: 'gpt-inquiry', heavyWorkerModel: 'gpt-heavy', economyWorkerModel: null,
    workerModelByTrack: { A: 'gpt-a', B: 'gpt-b' }, highRiskReviewModel: 'gpt-review' };
  const review = { runner: 'pi', model: 'example/review' } as const;
  const raw = {
    runner: 'codex', allowAutoShip: true, runnerCommand: 'do not store',
    runnerProfiles: { unknown: profile, codex: { ...profile, selfHealModel: 'gpt-other', workerModelByTrack: { ...profile.workerModelByTrack, C: 'gpt-hidden' } } },
    modelRoutes: { review: { ...review, shipCommand: 'ignored' }, heavy: null, bug: { runner: 'codex', model: 'wrong/provider' }, other: review },
  };
  const name = '选'.repeat(60);
  const saved = sanitizeDaemonConfigPatch({ modelPresets: {
    [name]: raw, [name + '长']: raw, ' ': raw, ['__proto__']: raw, constructor: raw, prototype: raw, unknown: { ...raw, runner: 'unknown' },
  } });
  expect(saved.modelPresets).toEqual({ [name]: { runner: 'codex', runnerProfiles: { codex: profile }, modelRoutes: { review, heavy: null } } });
});
