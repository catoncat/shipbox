import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ReadReleaseNotesOptions, ReleaseNotesManifest } from './index';

export interface ShipboxViteHtmlTag {
  tag: string;
  attrs: Record<string, string>;
  injectTo: 'head';
}

export interface ShipboxVitePlugin {
  name: string;
  configResolved(config: { command?: string; base?: string; build?: { assetsDir?: string } }): void;
  buildStart(): Promise<void>;
  configureServer(server: {
    middlewares: {
      use(
        route: string,
        handler: (
          req: unknown,
          res: {
            statusCode: number;
            setHeader(name: string, value: string): void;
            end(body: string): void;
          },
        ) => void,
      ): void;
    };
  }): void;
  transformIndexHtml: {
    order: 'pre';
    handler(
      html: string,
      ctx?: { filename?: string },
    ): string | { html: string; tags: ShipboxViteHtmlTag[] };
  };
  generateBundle(this: {
    emitFile(asset: { type: 'asset'; fileName: string; source: string }): void;
  }): void;
}

export interface ShipboxReleaseNotesPluginOptions {
  readonly dir: string;
  readonly metaPrefix?: string;
  readonly commit?: string;
  readonly allowedNavKeys?: readonly string[];
}

export const SHIPBOX_DEV_NOTES_PATH = '/@shipbox/release-notes.json';

function resolveBuildCommit(cwd: string, explicit?: string): string {
  if (explicit !== undefined) return explicit.trim();
  const fromEnv = process.env.SOURCE_COMMIT?.trim();
  if (fromEnv && /^[0-9a-f]{7,40}$/i.test(fromEnv)) return fromEnv;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function joinBaseAndAsset(base: string, fileName: string): string {
  const cleanBase = base || '/';
  return cleanBase.endsWith('/') ? `${cleanBase}${fileName}` : `${cleanBase}/${fileName}`;
}

export function buildShipboxReleaseNotesPlugin(
  options: ShipboxReleaseNotesPluginOptions,
  reader: (dir: string, opts?: ReadReleaseNotesOptions) => Promise<ReleaseNotesManifest>,
): ShipboxVitePlugin {
  const prefix = (options.metaPrefix?.trim() || 'shipbox').replace(/-+$/, '');
  const commitMetaName = `${prefix}-build`;
  const notesMetaName = `${prefix}-release-notes`;
  const commit = resolveBuildCommit(path.dirname(path.resolve(options.dir)), options.commit);

  let building = false;
  let base = '/';
  let assetsDir = 'assets';
  let emitted: { fileName: string; source: string } | null = null;

  const readOpts: ReadReleaseNotesOptions | undefined = options.allowedNavKeys
    ? { allowedNavKeys: options.allowedNavKeys }
    : undefined;
  const buildPayload = async (): Promise<string> => JSON.stringify(await reader(options.dir, readOpts));

  return {
    name: 'shipbox-release-notes',
    configResolved(config) {
      building = config.command === 'build';
      base = config.base || '/';
      assetsDir = config.build?.assetsDir || 'assets';
    },
    async buildStart() {
      if (!building) {
        emitted = null;
        return;
      }
      const source = await buildPayload();
      const hash = createHash('sha256').update(source).digest('hex').slice(0, 10);
      emitted = { fileName: `${assetsDir}/release-notes-${hash}.json`, source };
    },
    configureServer(server) {
      server.middlewares.use(SHIPBOX_DEV_NOTES_PATH, (_req, res) => {
        void buildPayload().then(
          body => {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.end(body);
          },
          (err: Error) => {
            res.statusCode = 500;
            res.end(err.message);
          },
        );
      });
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        if (ctx?.filename && path.basename(ctx.filename) !== 'index.html') {
          return html;
        }
        return {
          html,
          tags: [
            {
              tag: 'meta',
              attrs: { name: commitMetaName, content: commit },
              injectTo: 'head',
            },
            {
              tag: 'meta',
              attrs: {
                name: notesMetaName,
                content: emitted ? joinBaseAndAsset(base, emitted.fileName) : SHIPBOX_DEV_NOTES_PATH,
              },
              injectTo: 'head',
            },
          ],
        };
      },
    },
    generateBundle() {
      if (emitted) {
        this.emitFile({ type: 'asset', fileName: emitted.fileName, source: emitted.source });
      }
    },
  };
}
