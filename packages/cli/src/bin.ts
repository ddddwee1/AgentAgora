#!/usr/bin/env node
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nodeNetworkFlags } from './node-flags.js';
import { activeRoot, releaseRoot, type Handoff } from './upgrade/state.js';

const args = process.argv.slice(2);
// Keep the launcher independent of Ink and the runtime being replaced. Only a
// clean, explicit handoff from this terminal can start another generation.
const runtime = () => (args.includes('--socket') ? releaseRoot : activeRoot());
if (process.stdin.isTTY && process.stdout.isTTY && !args.includes('--socket')) {
  let previous: Handoff | undefined;
  do {
    const child = fork(join(runtime(), 'dist/terminal.js'), args, {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      execArgv: nodeNetworkFlags(),
    });
    child.send({ previous });
    previous = undefined;
    child.on('message', (msg: Handoff) => {
      if (msg.upgrade) previous = msg;
    });
    const code = await new Promise<number>((ok, fail) => {
      child.once('error', fail);
      child.once('exit', (code) => ok(code ?? 1));
    });
    process.exitCode = code;
    if (code !== 0) break;
  } while (previous);
} else {
  const { runCli } = await import(pathToFileURL(join(runtime(), 'dist/commands.js')).href);
  process.exitCode = await runCli(args);
}
