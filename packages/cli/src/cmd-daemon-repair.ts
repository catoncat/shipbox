import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkRepair, defaultExecCmd, detachSwitch, findRepair, getLaunchAgentStatus, resolveDaemonHttpPort, resolveHomeDir,
  startLaunchAgent, switchToRepair, type DaemonControl,
} from '@shipbox/daemon';
import { CliUsageError } from './shared';

interface Health { readonly uptimeSec: number; readonly sseConnected: boolean; readonly draining: boolean }

function daemonControl(homeDir: string): DaemonControl {
  const base = `http://127.0.0.1:${resolveDaemonHttpPort(homeDir)}/api`;
  return {
    health: async () => {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
      return res?.ok ? await res.json().catch(() => null) as Health | null : null;
    },
    managed: async () => (await getLaunchAgentStatus({ homeDir })).running,
    drain: async cancel => {
      const res = await fetch(`${base}/daemon/restart`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000),
        body: JSON.stringify(cancel ? { cancel: true } : { drain: true }),
      });
      return res.ok;
    },
    kick: () => startLaunchAgent({ homeDir }),
  };
}

/** Checks run here. The switch runs in its own process, because the session that called this may be closed. */
export async function adoptRepairCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals: [branch] } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true, options: { switch: { type: 'boolean', default: false } },
  });
  if (!branch) throw new CliUsageError('adopt-repair requires the repair branch');
  const homeDir = resolveHomeDir();
  const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  const opts = {
    repoRoot: path.resolve(import.meta.dir, '../../..'), homeDir, branch, exec: defaultExecCmd, control: daemonControl(homeDir), log,
  };
  if (values.switch) return await switchToRepair(opts) === 'adopted' ? 0 : 1;

  await checkRepair(opts);
  const child = detachSwitch(homeDir, path.join(opts.repoRoot, 'packages/cli/src/main.ts'), branch);
  log('检查通过，正在切换。关闭这个窗口不影响切换。');
  const code = await child;
  const repair = findRepair(homeDir, branch);
  if (repair?.outcome === 'adopted') log('修复已生效，受影响的工单会自动继续。');
  else log(`修复没有生效：${repair?.note ?? '切换没有完成，见状态目录里的 self-repair.log'}`);
  return code;
}
