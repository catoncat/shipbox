import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { customerAutoShip, loadDaemonLocalConfig, resolveDaemonConfigPath } from './policy';
import { existingDirectory } from './repo';
import type { InboxAdminClient } from './inbox-client';
import type { DaemonLocalConfig } from './types';

function manifest(root: string, name: string) {
  const file = path.join(root, name + '.json');
  if (!existsSync(file)) return;
  try {
    if (lstatSync(file).isFile()) return JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* Identity errors must not include file contents. */ }
  throw new Error('无法识别 ' + name + '.json，请核对仓库身份。');
}

export function requiresCustomer(root: string) {
  // Unrelated repositories may already use product.json for other formats.
  try { return manifest(root, 'product')?.shipbox?.requireCustomer === true; }
  catch { return false; }
}

/** A product commit alone cannot establish what any individual customer runs. */
export function usesCustomer(homeDir: string, appId: string | undefined, repoRoot: string) {
  return requiresCustomer(repoRoot) || Boolean(appId &&
    typeof loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir)).agentFind?.[appId] === 'object');
}

export interface CustomerBinding {
  readonly appId: string;
  readonly workspace: string;
  readonly product: string;
  readonly id: string;
  readonly name: string;
}

export function localBinding(homeDir: string, appId: string, repoRoot: string) {
  const config = loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir));
  const setting = config.agentFind?.[appId];
  const bound = bindCustomer(config, homeDir, appId, repoRoot);
  return { bound, setting, dispatch: config.perApp?.[appId]?.dispatch, autoShip: !!bound && customerAutoShip(config, appId) };
}

export function customerResearchTarget(home: string, appId: string) {
  const config = loadDaemonLocalConfig(resolveDaemonConfigPath(home));
  if (typeof config.agentFind?.[appId] !== 'object') return null;
  const root = existingDirectory(config.repoPaths?.[appId], home);
  if (!root) throw new Error('本应用的产品仓不可用。');
  const bound = bindCustomer(config, home, appId, root);
  return bound && { root, bound };
}

/** A path alone is an optional lookup. A shared product requires an independently pinned customer identity. */
function bindCustomer(config: DaemonLocalConfig, home: string, appId: string, root: string): CustomerBinding | null {
  const setting = config.agentFind?.[appId];
  if (!setting || typeof setting !== 'object') {
    if (requiresCustomer(root)) throw new Error('共享产品缺少本应用的客户绑定。');
    return null;
  }
  const product = existingDirectory(config.repoPaths?.[appId], home);
  const workspace = existingDirectory(setting.workspace, home);
  if (!setting.product || !product || realpathSync(product) !== realpathSync(root)) {
    throw new Error('工单与本机产品仓绑定不一致。');
  }
  checkProduct(root, setting.product);
  if (!workspace || !setting.customer || !existsSync(path.join(workspace, '.git')) || realpathSync(workspace) === realpathSync(root)) {
    throw new Error('客户工作仓未就绪。');
  }
  return readCustomer(workspace, appId, setting);
}

export function readCustomer(
  workspace: string, appId: string, setting: Pick<CustomerSetting, 'customer' | 'product'>, committed?: string | null,
): CustomerBinding {
  let customer;
  try { customer = committed === undefined ? manifest(workspace, 'customer') : JSON.parse(committed || 'null'); }
  catch { throw new Error('客户仓缺少可识别的 customer.json。'); }
  if (customer?.appId !== appId || customer.id !== setting.customer || customer.product !== setting.product
    || typeof customer.name !== 'string' || !customer.name.trim()) {
    throw new Error('客户仓与工单应用或产品不一致。');
  }
  return { appId, id: setting.customer, product: setting.product, name: customer.name, workspace: realpathSync(workspace) };
}

export function checkProduct(root: string, id: string) {
  const product = manifest(root, 'product');
  if (product?.id !== id || product.shipbox?.requireCustomer !== true) {
    throw new Error('产品仓缺少对应的分户声明。');
  }
}

export function customerArgs({ appId, workspace }: CustomerBinding) {
  return ['--app', appId, '--workspace', workspace];
}

export interface CustomerSetting {
  readonly workspace: string;
  readonly product: string;
  readonly customer: string;
}

export async function readLinkedFeedback(inbox: InboxAdminClient | null | undefined, threads: readonly string[], appId?: string) {
  const items = await Promise.all(threads.slice(0, appId ? undefined : 5).map(async id => ({
    id, fb: await inbox?.getFeedback(id).catch(() => null) ?? null,
  })));
  if (appId && items.some(({ id, fb }) => fb?.appId !== appId || fb.id !== id)) {
    throw new Error('无法确认本工单的所有反馈来自同一应用。');
  }
  return { feedback: items[0]?.fb ?? null, secondaryFetched: items.slice(1) };
}
