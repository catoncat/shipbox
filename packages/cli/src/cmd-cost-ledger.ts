import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadDaemonLocalConfig, resolveDaemonLedgerDbPath } from '@shipbox/daemon';
import { readCostLedger } from './cost-ledger';
import { CliUsageError, fmtCny, writeJson } from './shared';

// Run, prompt and event charges contribute to the order balance. Adding their
// rows again would bill retries, reviews and takeovers twice.
export function readAppCosts(path: string, apps: readonly string[]) {
  return readCostLedger(path, db => {
    const rows = db.query<{
      appId: string; workerCny: number; triageCny: number; errorDeskCny: number;
      orders: number; measuredOrders: number; missingWorker: number; missingTriage: number; missingErrorDesk: number;
    }, []>(`WITH costs AS (
      SELECT app_id, worker_cost_cny worker, triage_cost_cny triage, NULL desk,
        1 AS is_order, worker_cost_cny IS NULL AND (worker_model IS NOT NULL OR acp_session_id IS NOT NULL) AS missing_worker,
        triage_cost_cny IS NULL AND triage_model IS NOT NULL AS missing_triage, 0 missing_desk
      FROM work_orders
      UNION ALL
      SELECT app_id, NULL, NULL, cost_cny, 0, 0, 0, cost_cny IS NULL FROM error_desk_runs
    ) SELECT app_id appId, total(worker) workerCny, total(triage) triageCny, total(desk) errorDeskCny,
      sum(is_order) orders, count(worker) measuredOrders, sum(missing_worker) missingWorker,
      sum(missing_triage) missingTriage, sum(missing_desk) missingErrorDesk FROM costs GROUP BY app_id`).all();
    const ids = new Set([...apps, ...rows.map(row => row.appId)]);
    return [...ids].sort().map(appId => {
      const row = rows.find(r => r.appId === appId) ?? { appId, orders: 0, measuredOrders: 0,
        missingWorker: 0, missingTriage: 0, missingErrorDesk: 0, workerCny: 0, triageCny: 0, errorDeskCny: 0 };
      const amount = (n: number) => Math.round(n * 10000) / 10000;
      return { ...row, workerCny: amount(row.workerCny), triageCny: amount(row.triageCny), errorDeskCny: amount(row.errorDeskCny),
        totalCny: amount(row.workerCny + row.triageCny + row.errorDeskCny) };
    });
  });
}

export function runCostLedger(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { json: { type: 'boolean' } } });
  const path = resolveDaemonLedgerDbPath();
  if (!existsSync(path)) throw new CliUsageError('Daemon ledger not found');
  const cfg = loadDaemonLocalConfig();
  const apps = readAppCosts(path, Object.keys({ ...cfg.perApp, ...cfg.repoPaths }));
  if (values.json) writeJson({ currency: 'CNY', apps });
  else {
    console.log('应用\t开发\t分诊\t排错\t累计已记录\t缺金额（开发/分诊/排错）');
    for (const a of apps) console.log([a.appId, fmtCny(a.workerCny), fmtCny(a.triageCny), fmtCny(a.errorDeskCny),
      fmtCny(a.totalCny), `${a.missingWorker}/${a.missingTriage}/${a.missingErrorDesk}`].join('\t'));
  }
  return 0;
}
