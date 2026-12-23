export type FramingMode = 'jsonl' | 'content-length';

interface ExtractedFrame {
  readonly framing: FramingMode;
  readonly raw: string;
  readonly rest: Buffer;
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HEADER_PREFIXES = ['content-length:', 'content-type:'] as const;

function isHeaderStart(view: Buffer): boolean {
  if (view[0] === 0x7b || view[0] === 0x5b) return false;
  const probe = view.subarray(0, Math.min(view.length, 20)).toString('ascii').toLowerCase();
  return HEADER_PREFIXES.some(prefix => prefix.startsWith(probe) || probe.startsWith(prefix));
}

function tryExtractFrame(buf: Buffer): ExtractedFrame | null {
  let offset = 0;
  while (offset < buf.length && (buf[offset] === 0x0d || buf[offset] === 0x0a)) {
    offset += 1;
  }
  const view = offset > 0 ? buf.subarray(offset) : buf;
  if (view.length === 0) return null;

  if (isHeaderStart(view)) {
    const crlfIdx = view.indexOf('\r\n\r\n');
    const lfIdx = view.indexOf('\n\n');
    let sepIdx = -1;
    let sepLen = 0;
    if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
      sepIdx = crlfIdx;
      sepLen = 4;
    } else if (lfIdx !== -1) {
      sepIdx = lfIdx;
      sepLen = 2;
    }
    if (sepIdx === -1) return null;

    const headerText = view.subarray(0, sepIdx).toString('ascii');
    const match = /content-length:\s*(\d+)/i.exec(headerText);
    if (!match) {
      const nextLine = view.indexOf(0x0a);
      if (nextLine === -1) return null;
      return {
        framing: 'jsonl',
        raw: view.subarray(0, nextLine).toString('utf8').trim(),
        rest: view.subarray(nextLine + 1),
      };
    }

    const contentLength = Number(match[1]);
    if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
      return {
        framing: 'content-length',
        raw: '',
        rest: view.subarray(sepIdx + sepLen),
      };
    }
    const bodyStart = sepIdx + sepLen;
    if (view.length < bodyStart + contentLength) return null;

    const raw = view.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
    return {
      framing: 'content-length',
      raw,
      rest: view.subarray(bodyStart + contentLength),
    };
  }

  const nlIdx = view.indexOf(0x0a);
  if (nlIdx === -1) return null;
  return {
    framing: 'jsonl',
    raw: view.subarray(0, nlIdx).toString('utf8').trim(),
    rest: view.subarray(nlIdx + 1),
  };
}

export function writeJsonRpcFrame(payload: Record<string, unknown>, framing: FramingMode): void {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const bytes = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`, 'ascii');
    process.stdout.write(Buffer.concat([header, bytes]));
    return;
  }
  process.stdout.write(`${json}\n`);
}

export function runJsonRpcStdioLoop(
  onMessage: (raw: string, framing: FramingMode) => Promise<void>,
): Promise<number> {
  return new Promise<number>(resolve => {
    let buffer: Buffer = Buffer.alloc(0);
    let queue: Promise<void> = Promise.resolve();
    let pending = 0;
    let stdinEnded = false;
    let settled = false;

    const finishIfDone = (): void => {
      if (!settled && stdinEnded && pending === 0) {
        settled = true;
        resolve(0);
      }
    };

    const dispatch = (raw: string, framing: FramingMode): void => {
      if (!raw.trim()) return;
      pending += 1;
      queue = queue
        .then(() => onMessage(raw, framing))
        .catch(err => {
          process.stderr.write(`[shipbox:mcp] ${err instanceof Error ? err.message : String(err)}\n`);
        })
        .finally(() => {
          pending -= 1;
          finishIfDone();
        });
    };

    process.stdin.on('data', (chunk: Buffer | string) => {
      const next = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = buffer.length === 0 ? Buffer.from(next) : Buffer.concat([buffer, next]);

      while (true) {
        const frame = tryExtractFrame(buffer);
        if (!frame) break;
        buffer = Buffer.from(frame.rest);
        dispatch(frame.raw, frame.framing);
      }
    });

    process.stdin.on('end', () => {
      const trailing = buffer.toString('utf8').trim();
      if (trailing) {
        buffer = Buffer.alloc(0);
        dispatch(trailing, 'jsonl');
      }
      stdinEnded = true;
      finishIfDone();
    });

    process.stdin.on('error', () => {
      stdinEnded = true;
      finishIfDone();
    });

    process.stdin.resume();
  });
}
