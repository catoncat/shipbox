import { customerArgs, localBinding, requiresCustomer } from './customer-binding';
import { CUSTOMER_ADOPT } from './package-manager';
import type { ExecCmdFn } from './exec';
import type { WorkOrderDelivery } from './types';

const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FORMAT = 'shipbox-deployment-v1';
const UNLANDED_PREFIX = 'unlanded=';

export const unlandedReceipt = (head: string, detail?: string | null) =>
  `${UNLANDED_PREFIX}${head}${detail ? ` | ${detail}` : ''}`;

export interface DeploymentReceipt {
  readonly format: typeof FORMAT;
  readonly head: string;
  readonly observedSha: string | null;
  readonly exitCode: number | null;
  readonly outputTail: string | null;
  /** This publish repeated one that never took effect. It is not repeated again. */
  readonly republished?: boolean;
}

export function newDeploymentReceipt(head: string): DeploymentReceipt {
  return { format: FORMAT, head, observedSha: null, exitCode: null, outputTail: null };
}

export function readDeploymentReceipt(receipt: string | null): DeploymentReceipt | null {
  if (!receipt?.startsWith('{')) return null;
  try {
    const value: Partial<DeploymentReceipt> | null = JSON.parse(receipt);
    return value?.format === FORMAT && typeof value.head === 'string' && GIT_SHA.test(value.head)
      && (value.observedSha === null || (typeof value.observedSha === 'string' && GIT_SHA.test(value.observedSha)))
      && (value.exitCode === null || Number.isInteger(value.exitCode))
      && (value.outputTail === null || (typeof value.outputTail === 'string' && value.outputTail.length <= 1000))
      ? value as DeploymentReceipt : null;
  } catch {
    return null;
  }
}

export function deploymentToReconcile(records: readonly WorkOrderDelivery[], exclude?: string) {
  for (let i = records.length - 1; i >= 0; i--) {
    const delivery = records[i]!;
    if (delivery.deliveryId === exclude) continue;
    if (delivery.receipt?.startsWith(UNLANDED_PREFIX)) return null;
    const receipt = readDeploymentReceipt(delivery.receipt);
    if (receipt) return !delivery.deployed ? { delivery, receipt } : null;
  }
  return null;
}

export async function observeDeployment(
  exec: ExecCmdFn, executable: string, homeDir: string, repoRoot: string, appId?: string,
) {
  try {
    if (!appId && requiresCustomer(repoRoot)) return null;
    const binding = appId ? localBinding(homeDir, appId, repoRoot) : null;
    const target = binding?.bound;
    if (target && (binding?.dispatch?.shipCommand !== CUSTOMER_ADOPT
      || binding.dispatch.deploymentCheckCommand !== executable)) return null;
    const result = await exec(executable, target ? customerArgs(target) : [], { cwd: homeDir, timeoutMs: 20_000 });
    if (result.exitCode !== 0) return null;
    // A revision alone cannot distinguish two customers using the same release.
    const observed = target ? JSON.parse(result.stdout) : null;
    if (target && (observed?.appId !== appId || observed?.product !== target.product || observed?.customerId !== target.id)) return null;
    if (target && observed.customerRevision !== undefined) {
      if (typeof observed.customerRevision !== 'string' || !GIT_SHA.test(observed.customerRevision)) return null;
      const snapshot = await exec('git', ['rev-parse', 'HEAD'], { cwd: target.workspace, timeoutMs: 3000 });
      if (snapshot.exitCode !== 0 || !GIT_SHA.test(snapshot.stdout.trim()) ||
          observed.customerRevision !== snapshot.stdout.trim()) return null;
    }
    const sha = target ? observed.revision : result.stdout.trim();
    return typeof sha === 'string' && GIT_SHA.test(sha) ? sha : null;
  } catch { return null; }
}
