import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkRepair, daemonService, defaultExecCmd, detachSwitch, findRepair, releaseInstall, resolveHomeDir, SHIPBOX_ROOT, switchToRepair, type DaemonControl,
} from '@shipbox/daemon';
import { probeDaemonHealth, requestDaemonRestart } from './cmd-daemon-service';
import { CliUsageError } from './shared';

function daemonControl(homeDir: string): DaemonControl {
  const service = daemonService(homeDir);
  return {
    health: () => probeDaemonHealth(homeDir),
    managed: async () => (await service.status()).running,
    drain: async cancel => (await requestDaemonRestart(homeDir, cancel ? { cancel } : { drain: true })).ok,
    kick: service.start,
  };
}

/** Checks run here. The switch runs in its own process, because the session that called this may be closed. */
export async function adoptRepairCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals: [branch] } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true, options: { switch: { type: 'boolean', default: false } },
  });
  if (!branch) throw new CliUsageError('adopt-repair requires the repair branch');
  if (releaseInstall()) throw new CliUsageError('An installed release cannot repair itself. Run Shipbox from source to use this.');
  const homeDir = resolveHomeDir();
  const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  const opts = {
    repoRoot: SHIPBOX_ROOT, homeDir, branch, exec: defaultExecCmd, control: daemonControl(homeDir), log,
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
