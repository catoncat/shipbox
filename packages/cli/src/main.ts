#!/usr/bin/env bun
import { BoundaryValidationError } from '@shipbox/core';
import { runCostCommand } from './cmd-cost';
import { runDaemonCommand } from './cmd-daemon';
import { runDataCommand } from './cmd-data';
import { runDoctorCommand } from './cmd-doctor';
import { runErrorsCommand } from './cmd-errors';
import { runFeedbackCommand, runHookHintCommand } from './cmd-feedback';
import { runInitCommand, runServeCommand } from './cmd-init';
import { runReleaseCommand } from './cmd-release';
import { runSplitCommand } from './cmd-split';
import { runRequirementsCommand } from './cmd-requirements';
import { runSetupCommand } from './cmd-setup';
import { runActivateCommand, runUpgradeCommand } from './cmd-upgrade';
import { InboxClientError } from './inbox-client';
import { runMcpServer } from './mcp';
import { CLI_VERSION, CliUsageError } from './shared';

function printMainHelp(): void {
  process.stdout.write(
    [
      `shipbox ${CLI_VERSION} (multi-agent dev cost, release notes gate, and feedback inbox CLI)`,
      '',
      'Usage: shipbox <command> [subcommand] [options]',
      '',
      'Commands:',
      '  cost        Aggregate official-API costs (USD/CNY) across Claude Code, Codex, and AGY',
      '  release     Check watched-path release note gate, write notes, and list history',
      '  feedback    List, inspect, update feedback items, and register apps on the inbox',
      '  errors      List, read and resolve runtime error groups',
      '  requirements  Inspect active requirement pool digest, list requirements, and pick next topic',
      '  split       Propose or apply a work-order split into child orders and backlog items',
      '  mcp         Start the stdio JSON-RPC 2.0 MCP server for coding agents',
      '  hook-hint   Print a 1-line open feedback reminder for registered repos (silent otherwise)',
      '  init        Write .shipbox.json (no secrets) and register repo in global config',
      '  serve       Start the self-hosted Shipbox feedback inbox HTTP server',
      '  daemon      Run local shipboxd SSE consumer, background service, and WorkOrder store',
      '  data        Back up and restore, set how long feedback stays, export or delete the data of one person',
      '  setup       Connect the project in this folder without questions, for a person or a coding agent',
      '  doctor      Check what Shipbox needs on this computer and how to fix what is missing',
      '  upgrade     Install the latest version, and go back if it does not work',
      '',
      'Options:',
      '  -h, --help     Show help',
      '  -v, --version  Show version',
      '',
    ].join('\n'),
  );
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printMainHelp();
    return 0;
  }
  if (cmd === '-v' || cmd === '--version') {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  try {
    if (cmd === 'cost') return await runCostCommand(rest);
    if (cmd === 'release') return await runReleaseCommand(rest);
    if (cmd === 'feedback') return await runFeedbackCommand(rest);
    if (cmd === 'errors') return await runErrorsCommand(rest);
    if (cmd === 'requirements') return await runRequirementsCommand(rest);
    if (cmd === 'split') return await runSplitCommand(rest);
    if (cmd === 'mcp') return await runMcpServer();
    if (cmd === 'hook-hint') return await runHookHintCommand(rest);
    if (cmd === 'init') return runInitCommand(rest);
    if (cmd === 'serve') return await runServeCommand(rest);
    if (cmd === 'daemon') return await runDaemonCommand(rest);
    if (cmd === 'data') return await runDataCommand(rest);
    if (cmd === 'setup') return await runSetupCommand(rest);
    if (cmd === 'doctor') return await runDoctorCommand(rest);
    if (cmd === 'upgrade') return await runUpgradeCommand(rest);
    if (cmd === 'activate') return await runActivateCommand();
    throw new CliUsageError(`Unknown command '${cmd}'. Run 'shipbox --help'.`);
  } catch (err) {
    if (err instanceof CliUsageError) {
      process.stderr.write(`Error: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof BoundaryValidationError || err instanceof InboxClientError) {
      process.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }
    if (err instanceof TypeError || (err instanceof Error && (err as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION')) {
      process.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    return 1;
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
