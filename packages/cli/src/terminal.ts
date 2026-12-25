import { runCli } from './commands.js';
import type { Handoff } from './upgrade/state.js';

const { previous } = await new Promise<{ previous?: Handoff }>((resolve) => process.once('message', resolve));
let next: Handoff | undefined;
process.exitCode = await runCli(process.argv.slice(2), undefined, {
  previous,
  handoff: (state) => {
    next = state;
  },
});
if (next && process.connected) process.send!(next);
if (process.connected) process.disconnect();
// Everything is said and saved. What is still open must not keep the prompt or the next version waiting: a connection
// over a network that is gone, or a request from the browser.
setTimeout(() => process.exit(), 1500).unref();
