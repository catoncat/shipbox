import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { projectIndex } from './project-evidence';
import { startReadOnlyRepoMcp } from './repo-readonly-mcp';

/** Give Amp either a committed snapshot or no tools at all. */
export async function ampReadOnly(cwd: string, dir: string, inspect: boolean): Promise<{ settings: string; stop: () => void }> {
  const settings = path.resolve(dir, 'amp-settings.json');
  const repo = inspect ? startReadOnlyRepoMcp(await projectIndex(cwd)) : undefined;
  const stop = () => repo?.stop();
  try {
    writeFileSync(settings, JSON.stringify({
      'amp.tools.enable': [repo ? `mcp__${repo.serverName}__*` : `__no_tools_${crypto.randomUUID()}`],
      'amp.mcpServers': repo ? {
        [repo.serverName]: {
          url: repo.url,
          headers: Object.fromEntries(repo.headers.map(({ name, value }) => [name, value])),
        },
      } : {},
    }), { mode: 0o600, flag: 'wx' });
    return { settings, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
