import type { AcpContentBlock } from '../src/acp-client';
import type { CliRunnerSpawnFn } from '../src/agent-runner';

type Env = Readonly<Record<string, string | undefined>>;
type Frame = { id?: number; method?: string; params?: { sessionId?: string; prompt?: AcpContentBlock[] }; result?: unknown };
interface Turn {
  sessionId: string;
  turn: number;
  cwd: string;
  env?: Env;
  prompt: AcpContentBlock[];
  promptText: string;
  sendUpdate(text: string, target?: string, messageId?: string): void;
  sendToolCall(title: string): void;
  sendPermissionReq(id: number): void;
}
type Answer = { text?: string; usage?: Record<string, number> };
type Options = {
  onResume?: (sessionId: string) => { sessionId?: string };
  onNewSession?: (args: { spawnIndex: number; env?: Env }) => string | null;
  configOptions?: { id: string; currentValue: string }[];
  holdInitialize?: Promise<void>;
  ignoreSigterm?: boolean;
};

export function mockAcp(answer: (turn: Turn) => Answer | Promise<Answer>, options: Options = {}) {
  const spawns: Array<{ cmd: readonly string[]; cwd?: string; env?: Env }> = [];
  const sessions: string[] = [];
  const prompts: Array<{ sessionId: string; promptText: string }> = [];
  const frames: Frame[] = [];
  const killSignals: string[] = [];
  let crashCurrent: () => void;
  const spawnImpl: CliRunnerSpawnFn = (cmd, { cwd, env }) => {
    const spawnIndex = spawns.push({ cmd, cwd, env });
    const exit = Promise.withResolvers<number>();
    let out!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { out = c; } });
    let closed = false;
    function close(code: number) {
      if (closed) return;
      closed = true;
      out.close();
      exit.resolve(code);
    }
    crashCurrent = () => close(137);

    function send(frame: object) {
      if (closed) return;
      const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
      const split = bytes.findIndex(b => b > 127) + 1;
      if (split) out.enqueue(bytes.slice(0, split));
      out.enqueue(bytes.slice(split));
    }

    async function handle({ id, method, params }: Frame) {
      if (!method) return; // Client response to a permission request.
      if (method === 'initialize') {
        await options.holdInitialize;
        const agentCapabilities = options.onResume && { sessionCapabilities: { resume: {} } };
        return send({ id, result: { protocolVersion: 1, agentCapabilities } });
      }
      if (method === 'session/resume' && options.onResume) return send({ id, result: options.onResume(params!.sessionId!) });
      if (method === 'session/new') {
        const message = options.onNewSession?.({ spawnIndex, env });
        if (message) throw new Error(message);
        const sessionId = `acp_sess_${sessions.length + 1}`;
        sessions.push(sessionId);
        return send({ id, result: { sessionId, configOptions: options.configOptions, models: { currentModelId: 'gemini-2.5-flash', availableModels: [] } } });
      }
      if (method !== 'session/prompt') return send({ id, result: {} });

      const sessionId = params!.sessionId!;
      const prompt = params!.prompt!;
      const promptText = prompt.map(b => b.type === 'text' ? b.text : '').join('\n');
      const turn = prompts.push({ sessionId, promptText });
      const update = (target: string, data: object) => send({ method: 'session/update', params: { sessionId: target, update: data } });
      const response = await answer({
        sessionId, turn, prompt, promptText, cwd: cwd ?? process.cwd(), env,
        sendUpdate: (text, target = sessionId, messageId) => update(target, { messageId, sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }),
        sendToolCall: title => update(sessionId, { sessionUpdate: 'tool_call', title, status: 'running' }),
        sendPermissionReq: id => send({ id, method: 'session/request_permission', params: {
          sessionId, toolCall: { name: 'run_command' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        } }),
      });
      send({ id, result: { stopReason: 'end_turn', ...response } });
    }

    return {
      stdout, exited: exit.promise,
      kill(signal = 'SIGTERM') {
        killSignals.push(signal);
        if (!options.ignoreSigterm || signal === 'SIGKILL') close(0);
      },
      stdin: {
        end() { if (!options.ignoreSigterm) close(0); },
        write(chunk) {
          const frame: Frame = JSON.parse(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          frames.push(frame);
          void handle(frame).catch(err => send({ id: frame.id, error: { code: -32000, message: err.message } }));
        },
      },
    };
  };
  return { spawnImpl, spawns, sessions, prompts, frames, killSignals, crashCurrent: () => crashCurrent() };
}
