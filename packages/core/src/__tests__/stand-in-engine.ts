import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface EnginePlan {
  /** Delay before the handshake is answered. */
  startMs?: number;
  /** Answer the handshake only once the test lets the engine finish starting (`open()`), however long that takes. */
  startGate?: boolean;
  /** Exit during the handshake, with this text as error output. */
  failStart?: boolean | string;
  /** Fail only this many starts, counting every start so far, and start normally after them. */
  failStarts?: number;
  /** Finish the turn, then exit without a word while the session is idle. */
  exitAfterTurn?: boolean;
  /** Exit in the middle of a turn. */
  crash?: boolean;
  /** Accept the turn, then answer nothing, not even an interrupt. */
  hang?: boolean;
  /** Shell script that runs in the session directory during the turn. A hanging turn leaves it running. */
  run?: string;
  /** End the turn like this instead of with an answer. */
  end?: { status: string; error?: Record<string, unknown> };
}

// Speaks just enough of the Codex app-server protocol for the real adapter, in a real process.
const source = `#!${process.execPath}
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const dir = dirname(process.argv[1]);
const plan = () => JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
const note = (text) => appendFileSync(join(dir, 'trace.log'), text + '\\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const { startMs = 0, startGate, failStart, failStarts = Infinity } = plan();
note('start');
const started = readFileSync(join(dir, 'trace.log'), 'utf8').split('\\n').filter((line) => line === 'start').length;
if (failStart && started <= failStarts) { process.stderr.write(failStart === true ? '' : failStart); process.exit(1); }
process.on('SIGTERM', () => plan().hang || process.exit(0));
let turns = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const answer = () => send({ id, result: { userAgent: 'agora/0.171.0' } });
  if (method === 'initialize' && startGate) {
    const gate = setInterval(() => { if (existsSync(join(dir, 'go'))) { clearInterval(gate); answer(); } }, 10);
  } else if (method === 'initialize') setTimeout(answer, startMs);
  else if (method === 'config/read') send({id,result:{config:{}}});
  else if (method === 'thread/start' || method === 'thread/resume') {
    const readOnly=params.permissions.startsWith('agora-read-');
    const temp=readOnly && process.env.TMPDIR && process.argv.some(a=>a.startsWith('permissions.'+params.permissions+'=') &&
      a.includes(JSON.stringify(process.env.TMPDIR)+'="write"'));
    note(method);
    send({ id, result: { thread: { id: params.threadId ?? 'thread-' + process.pid }, model: params.model, approvalPolicy: params.approvalPolicy,
      activePermissionProfile:{id:params.permissions,extends:readOnly?':read-only':':workspace'},runtimeWorkspaceRoots:params.runtimeWorkspaceRoots,
      sandbox: { type: readOnly && !temp ? 'readOnly' : 'workspaceWrite', writableRoots: temp ? [process.env.TMPDIR] : [], excludeSlashTmp: true, networkAccess: true } } });
  } else if (method === 'turn/start') {
    const { crash, hang, run, exitAfterTurn, end } = plan();
    const { threadId } = params, turn = { id: process.pid + '-' + ++turns };
    note('turn ' + JSON.stringify(params.input[0].text));
    send({ id, result: { turn: { ...turn, status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId, turn } });
    if (crash) return void setTimeout(() => process.exit(1), 50);
    if (hang) return void (run && spawn('/bin/sh', ['-c', run], { cwd: params.cwd, detached: true, stdio: 'ignore' }));
    if (end) return send({ method: 'turn/completed', params: { threadId, turn: { ...turn, ...end } } });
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
    /** Lets an engine that waits at its start (startGate) finish starting. */
    open: () => writeFileSync(join(home, 'go'), ''),
    starts: () => lines().filter((line) => line === 'start').length,
    turns: () => lines().filter((line) => line.startsWith('turn ')).map((line) => JSON.parse(line.slice(5)) as string),
    opened: () => lines().filter((line) => line.startsWith('thread/')),
  };
}

// The same for AGY: just enough ACP for the real adapter. Each turn makes the planned permission requests, one after the other.
const acpSource = `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const dir = dirname(process.argv[1]);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const waiting = new Map();
const model = 'gemini-4-neon-xhigh';
const session = { sessionId: 'native', modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
  models: { currentModelId: model, availableModels: [{ modelId: model }] } };
let asked = 0;
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentInfo: { version: '1.6.4' },
    agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  else if (method === 'session/new' || method === 'session/resume') send({ id, result: session });
  else if (method === 'session/prompt') {
    const { asks = [], text = 'work done', stopReason = 'end_turn' } = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
    for (const toolCall of asks) {
      const request = 'ask-' + ++asked;
      const answer = new Promise((resolve) => waiting.set(request, resolve));
      send({ id: request, method: 'session/request_permission', params: { sessionId: 'native', toolCall: { toolCallId: request, ...toolCall },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }] } });
      appendFileSync(join(dir, 'trace.log'), JSON.stringify([toolCall.title, (await answer).outcome.optionId]) + '\\n');
    }
    const done = params.prompt[0].text.match(/\\[\\[agora:done:[^\\]]+\\]\\]/)?.[0];
    for (const part of [text].flat())
      send({ method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } } });
    if (done) send({ method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n' + done } } } });
    send({ id, result: { stopReason } });
  } else if (!method) waiting.get(id)?.(result);
  else if (id !== undefined) send({ id, result: {} });
});
process.stdin.on('end', () => process.exit(0));
`;

export interface AcpPlan {
  asks?: { title: string; kind?: string; rawInput?: Record<string, unknown>; locations?: { path: string }[] }[];
  text?: string | string[];
  stopReason?: string;
}

export function installAcpEngine(dir: string) {
  const home = join(dir, 'acp');
  const command = join(home, 'agy.mjs');
  const trace = join(home, 'trace.log');
  mkdirSync(home, { recursive: true });
  const plan = (next: AcpPlan) => writeFileSync(join(home, 'plan.json'), JSON.stringify(next));
  plan({});
  writeFileSync(command, acpSource);
  chmodSync(command, 0o755);
  return { command, plan, answers: () => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as [string, string]) : [] };
}
