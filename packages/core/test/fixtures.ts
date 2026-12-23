import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'shipbox-core-'));
  const file = (...parts: string[]) => path.join(dir, ...parts);
  function write(rel: string, data: string | object) {
    mkdirSync(path.dirname(file(rel)), { recursive: true });
    writeFileSync(file(rel), typeof data === 'string' ? data : JSON.stringify(data));
  }
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  }
  function commit(message: string) {
    git('add', '.');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  }
  function init() {
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
  }
  return { dir, file, write, git, commit, init, [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
}

export const date = '2026-12-06';
export const note = (slug: string) => ({ date, slug, title: slug, items: [`Delivered ${slug}`] });
