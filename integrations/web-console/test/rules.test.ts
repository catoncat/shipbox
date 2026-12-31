import { expect, test } from 'bun:test';
import type { DaemonLocalConfig } from '@shipbox/daemon/client';
import { mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../../../packages/daemon/src/policy';
import { planWorker } from '../../../packages/daemon/src/model-plan';
import { readRules, writeRules } from '../src/rules';

const read = (config: DaemonLocalConfig, app = '') => readRules({ config, resolved: resolvePolicyForApp(config, app || undefined), selfRepairable: true, availableModels: [] }, app);

test('a change on the flow chart reaches the daemon and leaves the rest alone', () => {
  let config: DaemonLocalConfig = { httpPort: 4195, dispatch: { runner: 'claude', workerModelByTrack: { A: 'claude-a', B: 'claude-b' }, heavyWorkerModel: 'claude-heavy' } };
  const change = (patch: Parameters<typeof writeRules>[0], app = '') => { config = mergeDaemonConfig(config, sanitizeDaemonConfigPatch(writeRules(patch, read(config, app), app))); };

  expect(read(config).on.judge).toBe(false);
  change({ on: { judge: true } });
  expect(resolvePolicyForApp(config)).toMatchObject({ mode: 'acp-triage', triage: { enabled: true, engine: 'runner' } });

  // An older file without a profile per runner keeps its other models when one of them changes.
  change({ pick: { bug: 'claude-new' } });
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

  change({ pick: { runner: 'agy-acp' } });
  expect(resolvePolicyForApp(config)).toMatchObject({ dispatch: { runner: 'agy-acp' }, triage: { engine: 'agy-acp' } });
});

test('stage choices survive the console and project overrides without enabling automation', () => {
  let config: DaemonLocalConfig = { dispatch: { runner: 'pi' } };
  const change = (patch: Parameters<typeof writeRules>[0], app = '') => {
    config = mergeDaemonConfig(config, sanitizeDaemonConfigPatch(writeRules(patch, read(config, app), app)));
  };
  change({ routes: {
    bug: { runner: 'codex', model: 'gpt-example' },
    review: { runner: 'claude', model: 'claude-example' },
    investigate: { runner: 'agy-acp', model: 'gemini-example' },
  } });
  const order = { track: 'A', workerTier: null } as const;
  const plan = () => planWorker(resolvePolicyForApp(config, 'demo').dispatch, order);
  expect(read(config, 'demo').on.judge).toBe(false);
  expect(read(config, 'demo').pick.investigate).toBe('gemini-example');
  expect(plan()).toMatchObject({ runner: 'codex', workerModel: 'gpt-example', reviewRunner: 'claude', highRiskReviewModel: 'claude-example' });
  change({ routes: { heavy: { runner: 'pi', model: 'vendor/large' } } }, 'demo');
  expect(planWorker(resolvePolicyForApp(config, 'demo').dispatch, { ...order, workerTier: 'heavy' })).toMatchObject({ runner: 'pi', workerModel: 'vendor/large' });
  change({ routes: { heavy: null } }, 'demo');
  expect(planWorker(resolvePolicyForApp(config, 'demo').dispatch, { ...order, workerTier: 'heavy' }).runner).toBe('codex');
});
