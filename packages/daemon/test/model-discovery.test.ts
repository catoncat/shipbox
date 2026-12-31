import { expect, test } from 'bun:test';
import { createModelCatalog, parseAgyModelsOutput } from '../src/model-discovery';

const SAMPLE_AGY_OUTPUT = [
  '\x1b]0;agy models\x07',
  '\r\x1b[2K⠋ Fetching available models...\r\x1b[2K⠙ Fetching available models...',
  'ID                            NAME',
  '---                           ---',
  'Account:                      user@example.com',
  'gemini-example-high            Gemini Neon (High)',
  'gemini-helium-high            Gemini Helium (High)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-high            Gemini Helium (High)',
  'claude-sonnet-5-5-medium      Claude Sonnet 5.5 (Medium)',
  'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
  'gpt-5-codex                   GPT-5 Codex',
  '',
].join('\n');

test('parseAgyModelsOutput strips spinner noise, ANSI/OSC codes, headers, account lines, and deduplicates', () => {
  expect(parseAgyModelsOutput(SAMPLE_AGY_OUTPUT)).toEqual([
    { id: 'gemini-example-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
  ]);
});

test('createModelCatalog caches live AGY discovery, uses resolver env, and keeps stale cache on refresh failure', async () => {
  let clock = 1_000_000;
  let calls = 0;
  let ampCalls = 0;
  let shouldFail = false;
  const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];

  const catalog = createModelCatalog({
    homeDir: '/tmp/shipbox-test-home',
    fallbackModels: ['gemini-2.5-flash', 'claude-sonnet-4-6', 'gpt-5'],
    defaultPiModel: 'example/default-pi',
    listPi: () => ['example/extra-pi', 'anthropic/claude-sonnet-5-5'],
    executionResolver: async () => ({
      bin: '/fake/agy',
      env: { AGY_ACCOUNT_SLOT: '5', HOME: '/tmp/.agy-5' },
    }),
    execCmd: async (cmd, args, opts) => {
      if (args[0] === 'models' && args[1] === '--json') {
        ampCalls++;
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ models: [
          { id: 'provider/one', available: true }, { id: 'provider/two', available: false },
        ] }) };
      }
      calls += 1;
      seenEnvs.push(opts?.env ? { ...opts.env } : undefined);
      expect(cmd).toBe('/fake/agy');
      expect(args).toEqual(['models']);
      if (shouldFail) return { exitCode: 1, stdout: '', stderr: 'network down' };
      return { exitCode: 0, stdout: SAMPLE_AGY_OUTPUT, stderr: '' };
    },
    ttlMs: 60_000,
    now: () => clock,
  });

  const first = await catalog.load();
  expect(calls).toBe(1);
  expect(seenEnvs[0]).toEqual({ AGY_ACCOUNT_SLOT: '5', HOME: '/tmp/.agy-5' });
  expect(first.modelDiscovery.agy).toMatchObject({ source: 'live', count: 6, error: null });
  expect(first.modelsByRunner['agy-acp']).toEqual([
    'gemini-example-high',
    'gemini-helium-high',
    'gemini-helium-medium',
    'claude-sonnet-5-5-medium',
    'gemini-pro-orchestrator-neon',
    'gpt-5-codex',
  ]);
  expect(first.modelLabels['gemini-helium-high']).toBe('Gemini Helium (High)');
  expect(first.modelsByRunner['agy-acp']).not.toContain('gemini-2.5-flash');
  expect(first.availableModels).toContain('gemini-2.5-flash');
  expect(first.modelsByRunner.pi).toEqual(['example/default-pi', 'example/extra-pi', 'anthropic/claude-sonnet-5-5']);
  expect(first.modelsByRunner.amp).toEqual(['provider/one']);
  expect(first.modelsByRunner['amp-orb']).toEqual(['provider/one']);
  expect(first.modelDiscovery.amp).toMatchObject({ source: 'live', count: 1 });
  expect(first.modelDiscovery['amp-orb']).toEqual(first.modelDiscovery.amp);
  expect(first.modelsByRunner.claude).toEqual([]);
  expect(first.modelsByRunner.codex).toEqual([]);

  clock += 10_000;
  const cached = await catalog.load();
  expect(calls).toBe(1);
  expect(ampCalls).toBe(1);
  expect(cached.modelDiscovery.agy).toMatchObject({ source: 'cache', count: 6, error: null });

  shouldFail = true;
  const degraded = await catalog.load({ refresh: true });
  expect(calls).toBe(2);
  expect(degraded.modelDiscovery.agy.source).toBe('cache');
  expect(degraded.modelDiscovery.agy.error).toContain('network down');
  expect(degraded.modelsByRunner['agy-acp']).toContain('gemini-helium-high');

  // Expired non-empty cache failure respects errorTtlMs cooldown (no retry storm).
  clock += 70_000;
  // Wait: cache.refreshedAtMs is now > ttlMs old, errorAtMs is 70s ago -> 1 probe allowed.
  await catalog.load();
  expect(calls).toBe(3);
  clock += 5_000;
  await catalog.load();
  expect(calls).toBe(3);
});

test('createModelCatalog wait:false returns immediately while warming cache in background', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const catalog = createModelCatalog({
    homeDir: '/tmp/shipbox-test-home',
    fallbackModels: ['gemini-2.5-flash'],
    executionResolver: async () => ({ bin: '/fake/agy' }),
    execCmd: async () => {
      await gate;
      return { exitCode: 0, stdout: 'gemini-helium-high\tGemini Helium (High)\n', stderr: '' };
    },
  });
  const immediate = await catalog.load({ wait: false });
  expect(immediate.modelDiscovery.agy.source).toBe('fallback');
  expect(immediate.modelsByRunner['agy-acp']).toEqual(['gemini-2.5-flash']);
  release();
  await Bun.sleep(20);
  const warmed = await catalog.load({ wait: false });
  expect(warmed.modelDiscovery.agy.source).toBe('cache');
  expect(warmed.modelsByRunner['agy-acp']).toEqual(['gemini-helium-high']);
});

test('createModelCatalog refuses bare fallback execution when resolver reports exhausted pool', async () => {
  let execCalls = 0;
  const catalog = createModelCatalog({
    homeDir: '/tmp/shipbox-test-home',
    fallbackModels: ['gemini-2.5-flash', 'gpt-5'],
    executionResolver: async () => ({
      exhausted: true,
      exhaustedReason: 'all slots exhausted',
    }),
    execCmd: async (_cmd, args) => {
      if (args.includes('--json')) return { exitCode: 1, stdout: '', stderr: '' };
      execCalls += 1;
      return { exitCode: 0, stdout: SAMPLE_AGY_OUTPUT, stderr: '' };
    },
  });

  const snap = await catalog.load();
  expect(execCalls).toBe(0);
  expect(snap.modelDiscovery.agy).toEqual({
    source: 'fallback',
    count: 0,
    refreshedAt: null,
    error: 'all slots exhausted',
  });
  expect(snap.modelsByRunner['agy-acp']).toEqual(['gemini-2.5-flash']);
});
