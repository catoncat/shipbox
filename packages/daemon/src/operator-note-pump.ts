import type { AcpContentBlock } from './acp-client';
import { formatLiveNotes, type OperatorNotesRepo } from './operator-notes';

// The daemon writes notes while a separate worker owns the prompt. Drain the last
// receipt before looking for next-round notes, even when the prompt finished first.
export function startOperatorNotePump(opts: {
  readonly notes: OperatorNotesRepo;
  readonly afterId?: number;
  readonly workOrderId: string;
  readonly steer: (blocks: readonly AcpContentBlock[]) => boolean | Promise<boolean>;
  readonly onDelivered?: (count: number, through: number) => void;
  readonly onQueued?: () => void;
  readonly intervalMs?: number;
  readonly check?: () => void;
}) {
  const { notes, workOrderId, afterId, steer, onDelivered, check } = opts;
  let active: Promise<void> | undefined;
  let failure: unknown;
  const tick = async () => {
    const pending = notes.pending(workOrderId, afterId);
    if (!pending.length) return;
    check?.();
    notes.markSending(pending, true);
    const received = await steer([{ type: 'text', text: formatLiveNotes(pending) }]);
    check?.();
    if (!received) {
      notes.markSending(pending, false);
      clearInterval(timer);
      opts.onQueued?.();
      return;
    }
    let count = 0;
    for (const note of pending) if (notes.markDelivered(note.id, 'live')) count++;
    if (count) onDelivered?.(count, pending.at(-1)!.id);
  };
  const timer = setInterval(() => {
    if (!active) active = tick().catch(error => {
      clearInterval(timer);
      failure = error;
    }).finally(() => { active = undefined; });
  }, opts.intervalMs ?? 2000).unref();
  return async () => {
    clearInterval(timer);
    await active;
    if (failure) throw failure;
  };
}
