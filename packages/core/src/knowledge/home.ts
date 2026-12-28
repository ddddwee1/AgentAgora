import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const libraryHome = () => resolve(process.env.AGORA_HOME || join(homedir(), '.agora'));

// Presence selects the exchange even if the file is invalid. A configuration error must show.
export const exchangeEnabled = (home: string) =>
  !!lstatSync(join(home, 'operator', 'exchange.json'), { throwIfNoEntry: false });
