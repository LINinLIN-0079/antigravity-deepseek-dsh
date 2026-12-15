#!/usr/bin/env node
/**
 * Cross-platform CLI launcher for local DeepSeek Harness (DSH).
 * Usage: node scripts/dsh-cli.mjs --version
 *        node scripts/dsh-cli.mjs --profile headless "Summarize this repo"
 */

import { spawn } from 'node:child_process';
import {
  buildNotFoundHint,
  detectDshRuntime,
  resolveDshHome,
} from './dsh-detect.mjs';

const runtime = detectDshRuntime();
if (!runtime) {
  process.stderr.write(`${buildNotFoundHint()}\n`);
  process.exit(1);
}

const child = spawn(
  runtime.command,
  [...runtime.baseArgs, ...process.argv.slice(2)],
  {
    env: {
      ...process.env,
      ...runtime.env,
      DSH_HOME: resolveDshHome(),
    },
    stdio: 'inherit',
    shell: runtime.shell,
  }
);

child.on('error', (err) => {
  process.stderr.write(`Failed to launch DSH: ${err.message}\n`);
  process.exit(1);
});

child.on('close', (code) => {
  process.exit(code ?? 1);
});
