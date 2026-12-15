import { runCli } from '../commands.js';
import { launchTui, type RunningOrgTreeTui, type StartOrgTreeTuiOptions } from './launcher.js';

export type { RunningOrgTreeTui, StartOrgTreeTuiOptions };
export * from './text-width.js';
export * from './stream-store.js';
export * from './OrgTreeApp.js';

export function startOrgTreeTui(options: StartOrgTreeTuiOptions): Promise<RunningOrgTreeTui> {
  return launchTui(options, runCli);
}
