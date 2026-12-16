import { runCli } from '../commands.js';
import {
  classifyTuiEventRefresh,
  launchTui,
  type RunningOrgTreeTui,
  type StartOrgTreeTuiOptions,
} from './launcher.js';

export { classifyTuiEventRefresh };
export type { RunningOrgTreeTui, StartOrgTreeTuiOptions };
export * from './text-width.js';
export * from './stream-store.js';
export * from './OrgTreeApp.js';

export function startOrgTreeTui(options: StartOrgTreeTuiOptions): Promise<RunningOrgTreeTui> {
  return launchTui(options, runCli);
}
