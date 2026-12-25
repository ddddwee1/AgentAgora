import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface EnginePlan {
  /** Delay before the handshake is answered. */
  startMs?: number;
  /** Exit during the handshake. */
  failStart?: boolean;
  /** Finish the turn, then exit without a word while the session is idle. */
  exitAfterTurn?: boolean;
  /** Exit in the middle of a turn. */
  crash?: boolean;
  /** Accept the turn, then answer nothing, not even an interrupt. */
  hang?: boolean;
  /** Shell script that runs in the session directory during the turn. A hanging turn leaves it running. */
  run?: string;
}

// Speaks just enough of the Codex app-server protocol for the real adapter, in a real process.
const source = `#!${process.execPath}
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const dir = dirname(process.argv[1]);
const plan = () => JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
const note = (text) => appendFileSync(join(dir, 'trace.log'), text + '\\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const { startMs = 0, failStart } = plan();
note('start');
if (failStart) process.exit(1);
process.on('SIGTERM', () => plan().hang || process.exit(0));
let turns = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') setTimeout(() => send({ id, result: { userAgent: 'agora/0.171.0' } }), startMs);
  else if (method === 'thread/start' || method === 'thread/resume') {
    note(method);
    send({ id, result: { thread: { id: params.threadId ?? 'thread-' + process.pid }, model: params.model, approvalPolicy: params.approvalPolicy,
      sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', writableRoots: [], networkAccess: false } } });
  } else if (method === 'turn/start') {
    const { crash, hang, run, exitAfterTurn } = plan();
    const { threadId } = params, turn = { id: process.pid + '-' + ++turns };
    note('turn ' + JSON.stringify(params.input[0].text));
    send({ id, result: { turn: { ...turn, status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId, turn } });
    if (crash) return void setTimeout(() => process.exit(1), 50);
    if (hang) return void (run && spawn('/bin/sh', ['-c', run], { cwd: params.cwd, detached: true, stdio: 'ignore' }));
    if (run) execFileSync('/bin/sh', ['-c', run], { cwd: params.cwd, stdio: 'ignore' });
    const done = params.input[0].text.match(/\\[\\[agora:done:[^\\]]+\\]\\]/)?.[0];
    setTimeout(() => {
      const text = 'work done' + (done ? '\\n' + done : '');
      send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { type: 'agentMessage', id: 'm' + turns, text } } });
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
      if (exitAfterTurn) setTimeout(() => process.exit(0), 20);
    }, 50);
  } else if (id !== undefined && !plan().hang) send({ id, result: {} });
});
process.stdin.on('end', () => plan().hang || process.exit(0));
setInterval(() => {}, 1000);
`;

export function installEngine(dir: string) {
  const home = join(dir, 'engine');
  const command = join(home, 'codex.mjs');
  const trace = join(home, 'trace.log');
  mkdirSync(home, { recursive: true });
  const plan = (next: EnginePlan) => writeFileSync(join(home, 'plan.json'), JSON.stringify(next));
  plan({});
  writeFileSync(command, source);
  chmodSync(command, 0o755);
  const lines = () => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean) : [];
  return {
    command, plan,
    starts: () => lines().filter((line) => line === 'start').length,
    turns: () => lines().filter((line) => line.startsWith('turn ')).map((line) => JSON.parse(line.slice(5)) as string),
    opened: () => lines().filter((line) => line.startsWith('thread/')),
  };
}
