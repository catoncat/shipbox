import { cpSync, existsSync, globSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const json = (file: string) => JSON.parse(read(file)) as { version: string; devDependencies?: Record<string, string>; [key: string]: unknown };
const packages = ['core', 'server', 'daemon', 'cli', 'widget'];

export const releaseVersion = json('package.json').version;

/** The part of CHANGELOG.md about this version, for the release page. */
export function releaseNotes(version = releaseVersion): string {
  const notes = read('CHANGELOG.md').split(/^## /m).find(part => part.startsWith(`${version} `));
  if (!notes) throw new Error(`CHANGELOG.md has no section for ${version}`);
  return notes.slice(notes.indexOf('\n')).trim();
}

/**
 * Copy what runs into `dir`, laid out as in the repository, so code finds its files the same way in both.
 * Every dependency is plain JavaScript, so one directory serves all systems.
 */
export function stageRelease(dir: string, version = releaseVersion) {
  for (const name of globSync('{packages,integrations}/*/package.json', { cwd: ROOT })) {
    if (json(name).version !== releaseVersion) throw new Error(`${name} is ${json(name).version}, package.json is ${releaseVersion}`);
  }
  if (!existsSync(path.join(ROOT, 'packages/widget/dist/widget.iife.js'))) throw new Error('Run `bun run build:widget` first.');
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  const copy = (from: string, to = from) => cpSync(path.join(ROOT, from), path.join(dir, to), { recursive: true });
  mkdirSync(path.join(dir, 'node_modules/@shipbox'), { recursive: true });
  for (const name of packages) {
    copy(`packages/${name}/${name === 'widget' ? 'dist' : 'src'}`);
    writeFileSync(path.join(dir, `packages/${name}/package.json`), JSON.stringify({ ...json(`packages/${name}/package.json`), version }, null, 2));
    symlinkSync(`../../packages/${name}`, path.join(dir, 'node_modules/@shipbox', name));
  }
  cpSync(realpathSync(path.join(ROOT, 'packages/daemon/node_modules/hono')), path.join(dir, 'node_modules/hono'), { recursive: true });
  for (const name of ['dashboards', 'LICENSE', 'LICENSING.md', 'CHANGELOG.md', 'skills/shipbox-setup']) copy(name);
  for (const name of globSync('packages/*/LICENSE', { cwd: ROOT })) copy(name);
  writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ version, bun: json('package.json').devDependencies!.bun }));
}

/** Write the archive, its installer and the guide for agents. They are all a download location needs. */
export async function packRelease(dir: string, out: string) {
  const { version, bun } = JSON.parse(readFileSync(path.join(dir, 'release.json'), 'utf8')) as { version: string; bun: string };
  mkdirSync(out, { recursive: true });
  const archive = path.join(out, `shipbox-${version}.tar.gz`);
  const tar = Bun.spawnSync(['tar', '-czf', archive, '-C', dir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (!tar.success) throw new Error(tar.stderr.toString());
  const sha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(archive).bytes()).digest('hex');
  const installer = read('scripts/install.sh').replace('@VERSION@', version).replace('@SHA256@', sha256).replace('@BUN_VERSION@', bun);
  writeFileSync(path.join(out, 'install.sh'), installer, { mode: 0o755 });
  cpSync(path.join(dir, 'skills/shipbox-setup/SKILL.md'), path.join(out, 'setup.md'));
  return archive;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist' }, stage: { type: 'string' }, notes: { type: 'boolean' } } });
  if (values.notes) console.log(releaseNotes());
  else if (values.stage) stageRelease(path.resolve(values.stage));
  else {
    releaseNotes();
    const out = path.resolve(ROOT, values.out);
    const stage = path.join(out, 'stage');
    rmSync(stage, { recursive: true, force: true });
    stageRelease(stage);
    console.log(await packRelease(stage, out));
    rmSync(stage, { recursive: true });
  }
}
