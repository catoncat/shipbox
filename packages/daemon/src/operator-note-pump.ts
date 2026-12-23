import type { AcpContentBlock } from './acp-client';
import { formatLiveNotes, type OperatorNotesRepo } from './operator-notes';

// Notes must cross the daemon/sidecar process boundary.
export function startOperatorNotePump(opts: {
  readonly notes: OperatorNotesRepo;
  readonly afterId?: number;
  readonly workOrderId: string;
  readonly steer: (blocks: readonly AcpContentBlock[]) => boolean;
  readonly onDelivered?: (count: number) => void;
  readonly intervalMs?: number;
}): () => void {
  const { notes, workOrderId, afterId, steer, onDelivered } = opts;
  const timer = setInterval(() => {
    try {
      const pending = notes.pending(workOrderId, afterId);
      if (!pending.length || !steer([{ type: 'text', text: formatLiveNotes(pending) }])) return;
      let count = 0;
      for (const note of pending) if (notes.markDelivered(note.id, 'live')) count++;
      if (count) onDelivered?.(count);
    } catch { /* Retry a busy database on the next tick. */ }
  }, opts.intervalMs ?? 2000).unref();
  return () => clearInterval(timer);
}
