import { type CustomerBinding, customerArgs, localBinding, requiresCustomer } from './customer-binding';
import { CUSTOMER_ADOPT } from './package-manager';
import type { ExecCmdFn } from './exec';
import type { DeliverySnapshot, WorkOrderDelivery } from './types';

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
  readonly customer?: CustomerCandidate;
  /** The driver proved that this instance stayed on previousReleaseId. */
  readonly busyBeforeSwitch?: true;
  /** A manual page change still needs to be applied after verifying the installed release. */
  readonly pageDecision?: string;
  /** Only an interrupted automatic adoption may be reconciled unattended. */
  readonly automatic?: boolean;
  /** One artifact can contain several independent reviewed orders. */
  readonly batch?: { id: string; orders: { id: string; product: string; customer: string }[] };
  readonly rollbackRequested?: boolean;
  readonly releaseId?: string;
  readonly previousReleaseId?: string | null;
}

// A plain receipt records the merge target only. Never infer an observation from command output.
export function deliveryRevisions(raw: string | null) {
  const receipt = readDeploymentReceipt(raw);
  if (receipt) return { head: receipt.head, observedSha: receipt.observedSha };
  const header = /^head=([0-9a-f]+)(?:\s|$)/.exec(raw ?? '')?.[1];
  return { head: header && GIT_SHA.test(header) ? header : null, observedSha: null };
}

// Caller-visible evidence never includes shell commands, output or raw receipts.
export function deliveryEvidence(d: WorkOrderDelivery) {
  const { deliveryId, runId, candidateSha, proofCommitSha, proofOutcome, status, merged, pushed, deployed, endedAt } = d;
  return {
    deliveryId, runId, candidateSha, proofCommitSha, proofOutcome, status, merged, pushed, deployed, endedAt,
    ...deliveryRevisions(d.receipt),
  };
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

export const DEPLOYMENT_UNKNOWN = /上线待核实|未确认上线|交付过程中断|请先核对此前发布/;

export function deploymentIssue(d: WorkOrderDelivery, receipt = readDeploymentReceipt(d.receipt)): DeliverySnapshot['issueCode'] {
  if (d.deployed || (d.status !== 'failed' && d.status !== 'deployment_unknown')) return;
  if (receipt?.customer && receipt.busyBeforeSwitch === true && digest(receipt.previousReleaseId)) return 'deploy_busy';
  if (receipt || d.status === 'deployment_unknown' || (d.pushed && !d.receipt?.startsWith('head='))) return 'deploy_unknown';
  if (d.deployCommand) return DEPLOYMENT_UNKNOWN.test(d.error ?? '') ? 'deploy_unknown' : 'deploy_failed';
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

export interface CustomerCandidate {
  readonly appId: string;
  readonly customerId: string;
  readonly product: string;
  readonly revision: string;
  readonly customerRevision: string;
  readonly runtimeRevision: string;
}

export interface CustomerRelease extends CustomerCandidate {
  readonly releaseId: string;
  readonly previousReleaseId?: string | null;
}

export const digest = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

export function parseCustomerRelease(raw: string, target: CustomerBinding): CustomerRelease | null {
  try {
    const r = JSON.parse(raw);
    if (r?.appId !== target.appId || r.product !== target.product || r.customerId !== target.id ||
        !GIT_SHA.test(r.revision) || !GIT_SHA.test(r.customerRevision) || !digest(r.runtimeRevision) ||
        !digest(r.releaseId) || (r.previousReleaseId != null && !digest(r.previousReleaseId))) return null;
    const { appId, product, customerId, revision, customerRevision, runtimeRevision, releaseId, previousReleaseId } = r;
    return { appId, product, customerId, revision, customerRevision, runtimeRevision, releaseId, previousReleaseId };
  } catch { return null; }
}

// The driver's live receipt refers to a fixed artifact. A later commit of research is unrelated.
export async function observeCustomer(
  exec: ExecCmdFn, executable: string, homeDir: string, repoRoot: string, appId: string,
) {
  try {
    const { bound, dispatch } = localBinding(homeDir, appId, repoRoot);
    if (!bound || dispatch?.shipCommand !== CUSTOMER_ADOPT || dispatch.deploymentCheckCommand !== executable) return null;
    const result = await exec(executable, customerArgs(bound), { cwd: homeDir, env: { HOME: homeDir }, timeoutMs: 20_000 });
    return result.exitCode === 0 ? parseCustomerRelease(result.stdout, bound) : null;
  } catch { return null; }
}

export async function observeDeployment(
  exec: ExecCmdFn, executable: string, homeDir: string, repoRoot: string, appId?: string,
) {
  try {
    if (!appId && requiresCustomer(repoRoot)) return null;
    if (appId && localBinding(homeDir, appId, repoRoot).bound) {
      return (await observeCustomer(exec, executable, homeDir, repoRoot, appId))?.revision ?? null;
    }
    const result = await exec(executable, [], { cwd: homeDir, timeoutMs: 20_000 });
    const sha = result.stdout.trim();
    return !result.exitCode && GIT_SHA.test(sha) ? sha : null;
  } catch { return null; }
}
