import { classifyDeployFailure } from './deploy-classifier';
import type { ExecCmdResult } from './exec';
import { NETWORK_ERR_RE } from './execution';
import { errorIssueCode } from './work-order-eligibility';

/** The checks proved that this order needs its dependencies, and they still cannot be installed. */
export class InstallFailedError extends Error {}

/** `step` names the installer. A configured command is not quoted, because it can hold a token. */
export function describeInstallFailure(step: string, result: ExecCmdResult) {
  const all = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  const output = all.length > 300 ? all.slice(-300).replace(/^.*\n+/, '') : all;
  return `依赖安装失败（${step}，退出码 ${result.exitCode}）${output && '\n' + output}`;
}

/** What a check prints when a package or a tool is absent. A path in place of a name is a mistake in the order's own code. */
const MISSING = /^项目验证失败（退出码 127）|command not found|(?:cannot find (?:module|package)|could not resolve:?|can't resolve|failed to resolve import) ['"`](?![./])|cannot find type definition file|cannot load such file -- (?![./])|no module named|node_modules missing|no required module provides package/i;

/**
 * A failed installation is the cause only if the check misses something. Some projects have an optional or flaky setup
 * script, and a real defect must keep its own cause. The text always holds both facts, the cause first.
 */
export function explainCheckFailure(install: string | null | undefined, check: string) {
  if (!install) return check;
  return MISSING.test(check) ? `${install}\n${check}` : `${check}\n（开工前${install.split('\n', 1)[0]}）`;
}

const REFUSED = /退出码 12[67]）|not found in \$path|\b(?:unauthorized|forbidden)\b/i;
const OUTAGE = /network[ _]error|connection ?(?:refused|reset|closed)|(?:socket|network|response) ?_?timeout/i;

/** `outage` can pass by itself. `refused` needs a person. An agent may be able to repair `project`, such as a stale lockfile. */
export function installOutlook(error: string): 'outage' | 'refused' | 'project' {
  // A check that misses a tool says "command not found" too. Only the installer's own output counts.
  const install = error.split('\n项目验证失败', 1)[0]!;
  const { kind, recovery } = classifyDeployFailure({ message: install });
  if (REFUSED.test(install) || (kind === 'transient_env' && recovery === 'none')) return 'refused';
  return recovery === 'retry_environment' || recovery === 'wait_for_lock' || NETWORK_ERR_RE.test(install) || OUTAGE.test(install)
    ? 'outage' : 'project';
}

/** An agent cannot end an outage or add a missing command, so starting one would only cost money. */
export const blocksNextRun = (install: string, previousError: string | null | undefined) =>
  Boolean(previousError) && errorIssueCode(previousError!) === 'install_failed' && installOutlook(install) !== 'project';
