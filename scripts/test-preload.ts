import os from 'node:os';

// Strip ambient Shipbox and coding-agent session env vars before tests run so test runs
// inside a live ACP worker or Rex session never read or mutate the live daemon DB or config.
const AMBIENT_KEYS = [
  'AGY_COST_EXTRA_DIRS',
  'ANTIGRAVITY_CONVERSATION_ID',
  'AGY_CONVERSATION_ID',
  'AMP_CURRENT_THREAD_ID',
  'PI_SESSION_ID',
];

for (const key of Object.keys(process.env)) {
  if (key.startsWith('SHIPBOX_')) delete process.env[key];
}
for (const key of AMBIENT_KEYS) delete process.env[key];
const guardHomes = new Set<string>([os.homedir()]);
try { guardHomes.add(os.userInfo().homedir); } catch { /* ignore when uid has no passwd entry */ }
process.env.SHIPBOX_TEST_GUARD_REAL_HOME = [...guardHomes].filter(Boolean).join(':');
