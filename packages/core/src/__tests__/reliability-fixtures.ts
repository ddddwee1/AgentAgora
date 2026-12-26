import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { AgoraOrchestrator, ManualClock, openWorkspace } from '../index.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

export function makeGitWorkspace(options: { yaml?: string; onTurn?: ScriptedTurnHandler } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-')));
  const root = join(dir, 'repo');
  const dbPath = join(dir, 'state.sqlite');
  const configFile = join(root, 'agora.config.yaml');
  mkdirSync(join(root, 'packages/core'), { recursive: true });
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  writeFileSync(
    configFile,
    options.yaml ??
      [
        'projects:',
        '  core:',
        '    rootDir: .',
        '    focusPaths: [packages/core]',
        '    pm: { adapter: codex-app-server, model: lead, effort: high }',
        '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
        '    workers:',
        '      named: { adapter: codex-app-server, model: specialist, effort: max }',
        '  cli:',
        '    rootDir: .',
        '    focusPaths: [packages/cli]',
        '    workers:',
        '      a: { adapter: codex-app-server }',
      ].join('\n') + '\n',
  );
  writeFileSync(join(root, 'README.md'), 'init\n');
  writeFileSync(join(root, 'packages/core/init.txt'), 'core\n');
  writeFileSync(join(root, 'packages/cli/init.txt'), 'cli\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');

  const clock = new ManualClock(1_760_000_000_000);
  let turnHandler: ScriptedTurnHandler =
    options.onTurn ??
    (async (ctx) => {
      clock.advance(10);
      ctx.emit({
        type: 'message.final',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        text: 'ok',
        timestamp: clock.now(),
      });
    });

  const makeProviders = () => {
    const mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
    return {
      mock,
      providers: {
        'codex-app-server': mock,
        'agy-acp': mock,
        'scripted-mock': mock,
      },
    };
  };

  let runtime = makeProviders();
  let org = openWorkspace({
    workspaceId: 'ws-m2',
    rootDir: root,
    dbPath,
    configFile,
    clock,
    providers: runtime.providers,
  });

  onTestFinished(async () => {
    try {
      await org.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return {
    dir,
    root,
    dbPath,
    configFile,
    clock,
    setTurnHandler(fn: ScriptedTurnHandler) {
      turnHandler = fn;
    },
    get mock() {
      return runtime.mock;
    },
    get org() {
      return org;
    },
    async restart() {
      await org.shutdown();
      runtime = makeProviders();
      org = openWorkspace({
        workspaceId: 'ws-m2',
        rootDir: root,
        dbPath,
        configFile,
        clock,
        providers: runtime.providers,
      });
      return org;
    },
  };
}

export function makeSimpleEnv(onTurn?: ScriptedTurnHandler) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-core-')));
  const dbPath = join(dir, 'state.sqlite');
  const worktreeBaseDir = join(dir, 'vault');
  const clock = new ManualClock(1_760_100_000_000);
  let turnHandler: ScriptedTurnHandler =
    onTurn ??
    (async (ctx) => {
      clock.advance(5);
      ctx.emit({
        type: 'message.final',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        text: 'done',
        timestamp: clock.now(),
      });
    });

  let mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
  const createOrch = () =>
    new AgoraOrchestrator({
      workspaceId: 'ws-core-m2',
      dbPath,
      worktreeBaseDir,
      config: parseAgoraConfig({}),
      clock,
      providers: { 'scripted-mock': mock },
    });

  let orch = createOrch();
  const chief: AgentPrincipal = {
    workspaceId: 'ws-core-m2',
    agentId: 'chief',
    role: 'chief',
    projectId: null,
    generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.registerAgent(chief, { engineKind: 'scripted-mock' });
  orch.boot();

  const p1Dir = join(dir, 'p1');
  const p2Dir = join(dir, 'p2');
  const p1Pm = orch.topologyManager.createProject(chief, 'init-p1', {
    projectId: 'p1',
    name: 'P1',
    rootDir: p1Dir,
    engineKind: 'scripted-mock',
  }).pmPrincipal;
  const p2Pm = orch.topologyManager.createProject(chief, 'init-p2', {
    projectId: 'p2',
    name: 'P2',
    rootDir: p2Dir,
    engineKind: 'scripted-mock',
  }).pmPrincipal;
  const w1 = orch.topologyManager.createWorker(p1Pm, 'init-w1', {
    agentId: 'p1/w1',
    engineKind: 'scripted-mock',
  }).worker;

  onTestFinished(async () => {
    try {
      await orch.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return {
    dir,
    dbPath,
    clock,
    chief,
    p1Pm,
    p2Pm,
    w1,
    setTurnHandler(fn: ScriptedTurnHandler) {
      turnHandler = fn;
    },
    get mock() {
      return mock;
    },
    get orch() {
      return orch;
    },
    async restart() {
      await orch.shutdown();
      mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
      orch = createOrch();
      const boot = orch.boot();
      return { orch, boot };
    },
  };
}

export function expectErrorCode(fn: () => unknown, code: string) {
  let caught: unknown;
  try { fn(); } catch (err) { caught = err; }
  expect(caught).toBeTruthy();
  expect(caught).toMatchObject({ code });
}

/** As expectErrorCode, for an operation that runs Git beside the Daemon. */
export async function expectErrorCodeAsync(fn: () => Promise<unknown>, code: string) {
  let caught: unknown;
  try { await fn(); } catch (err) { caught = err; }
  expect(caught).toBeTruthy();
  expect(caught).toMatchObject({ code });
}

export function pinCheckout(org:AgoraOrchestrator, wt:{worktreeId:string;taskId:string;repoRoot:string;worktreePath:string}) {
  const ref = git(wt.repoRoot,'rev-parse','--symbolic-full-name','HEAD');
  const approved = git(wt.worktreePath,'rev-parse','HEAD');
  org.store.setSetting('autoTree:'+wt.taskId,{id:wt.worktreeId,branch:ref==='HEAD'?null:ref,approved});
  return approved;
}
