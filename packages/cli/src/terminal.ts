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
