#!/usr/bin/env bun
import { runCli } from './main';

const args = process.argv.slice(2);
const argv = args.length === 1 && (args[0] === '-v' || args[0] === '--version')
  ? args
  : ['cost', ...args];

runCli(argv).then(code => {
  process.exit(code);
});
