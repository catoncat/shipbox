import type { DeploymentReceipt } from './deployment-receipt';

export const releaseTargets = { runtime: 'daemon', inbox: 'inbox', widget: 'widget' } as const;
export type ReleasePhase = keyof typeof releaseTargets;
const prefix = 'SHIPBOX_RELEASE_FAILED ';

export function releaseFault(output: string | null | undefined) {
  const line = output?.trimEnd().split('\n').at(-1);
  if (!line?.startsWith(prefix)) return null;
  try {
    const { phase, target, head }: Record<string, unknown> = JSON.parse(line.slice(prefix.length));
    if (phase !== 'runtime' && phase !== 'inbox' && phase !== 'widget') return null;
    if (target !== releaseTargets[phase] || typeof head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return null;
    return { phase, target: releaseTargets[phase], head };
  } catch { return null; }
}

export function confirmedReleaseFault(pushed: boolean, receipt: DeploymentReceipt | null) {
  if (!pushed || !receipt?.exitCode || receipt.customer) return null;
  const fault = releaseFault(receipt.outputTail);
  return fault?.head === receipt.head ? fault : null;
}
