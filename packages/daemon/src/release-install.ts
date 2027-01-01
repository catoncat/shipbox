import { readFileSync } from 'node:fs';
import path from 'node:path';

/** The Git checkout or the unpacked release this code runs from. */
export const SHIPBOX_ROOT = path.resolve(import.meta.dir, '../../..');

const ENTRY = 'packages/cli/src/main.ts';

export interface ReleaseInstall { readonly version: string; readonly prefix: string }

/** Null when Shipbox runs from a Git checkout. A release lives in `<prefix>/versions/<version>`. */
export function releaseInstall(root = SHIPBOX_ROOT): ReleaseInstall | null {
  try {
    const { version } = JSON.parse(readFileSync(path.join(root, 'release.json'), 'utf8')) as { version: string };
    return { version, prefix: path.resolve(root, '../..') };
  } catch { return null; }
}

/** Service managers start `current`, so an upgrade only moves that link. Running workers keep their own version. */
export function shipboxCommand(release = releaseInstall()): readonly [bun: string, entry: string] {
  if (!release) {
    const prefix = path.resolve(SHIPBOX_ROOT, '../..');
    const root = path.basename(prefix) === 'source' && path.basename(path.dirname(SHIPBOX_ROOT)) === 'versions'
      && /^[a-f0-9]{40,64}$/.test(path.basename(SHIPBOX_ROOT)) ? path.join(prefix, 'current') : SHIPBOX_ROOT;
    return [process.execPath, path.join(root, ENTRY)];
  }
  const current = path.join(release.prefix, 'current');
  return [path.join(current, 'bin/bun'), path.join(current, ENTRY)];
}
