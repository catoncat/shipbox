import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DEFAULT_TTL_MS = 60_000;
const EXEC_TIMEOUT_MS = 1_500;
const TAILSCALE_CANDIDATES = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
] as const;

export function parseTailscaleServeUrl(rawJson: string, localPort: number): string | null {
  if (!Number.isInteger(localPort) || localPort <= 0) return null;
  let parsed: { TCP?: Record<string, { HTTP?: boolean }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
  try {
    parsed = JSON.parse(rawJson) as typeof parsed;
  } catch {
    return null;
  }
  const web = parsed?.Web;
  if (!web || typeof web !== 'object') return null;
  const targets = new Set([`http://127.0.0.1:${localPort}`, `http://localhost:${localPort}`]);
  for (const [hostPort, cfg] of Object.entries(web)) {
    // The access guard accepts remote changes from HTTPS pages only, so a plain HTTP entry is not a usable link.
    if (parsed.TCP?.[hostPort.slice(hostPort.lastIndexOf(':') + 1)]?.HTTP) continue;
    const handlers = cfg?.Handlers;
    if (!handlers || typeof handlers !== 'object') continue;
    for (const [mountPath, handler] of Object.entries(handlers)) {
      const proxy = typeof handler?.Proxy === 'string' ? handler.Proxy.trim().replace(/\/+$/, '') : '';
      if (!targets.has(proxy)) continue;
      const host = hostPort.replace(/:443$/, '');
      const prefix = mountPath === '/' ? '' : mountPath.replace(/\/+$/, '');
      return `https://${host}${prefix}/console/`;
    }
  }
  return null;
}

function findTailscaleBinary(): string | null {
  const inPath = Bun.which('tailscale');
  if (inPath) return inPath;
  for (const candidate of TAILSCALE_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function createRemoteUrlReader(opts?: {
  readonly ttlMs?: number;
  readonly exec?: (bin: string) => Promise<string>;
}) {
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const exec = opts?.exec ?? (async (bin: string) => {
    const { stdout } = await run(bin, ['serve', 'status', '--json'], {
      timeout: EXEC_TIMEOUT_MS,
      encoding: 'utf8',
    });
    return stdout;
  });
  let cachedPort: number | null = null;
  let cachedUrl: string | null = null;
  let lastCheckedAt = 0;
  let inFlight: Promise<void> | null = null;

  const refresh = (port: number) => {
    if (inFlight || port <= 0) return;
    inFlight = (async () => {
      try {
        const bin = findTailscaleBinary();
        if (!bin) {
          cachedUrl = null;
          return;
        }
        const raw = await exec(bin);
        cachedUrl = parseTailscaleServeUrl(raw, port);
      } catch {
        cachedUrl = null;
      } finally {
        cachedPort = port;
        lastCheckedAt = Date.now();
        inFlight = null;
      }
    })();
  };

  return (localPort: number): string | null => {
    if (cachedPort !== localPort || Date.now() - lastCheckedAt > ttlMs) {
      refresh(localPort);
    }
    return cachedPort === localPort ? cachedUrl : null;
  };
}
