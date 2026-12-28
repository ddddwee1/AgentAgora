import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { AgoraOrchestrator, ManualClock, openWorkspace } from '../index.js';
import type { ModelInput } from '../org/runtime.js';

/**
 * A member of the workspace's one directory that stays after its goals, as tests set one up directly. Its model is
 * resolved as for a member that Chief names with a model of its own.
 */
export function addWorker(org: AgoraOrchestrator, agentId: string, model?: ModelInput): AgentPrincipal {
  const { projectId, rootDir } = org.store.project;
  const principal: AgentPrincipal = {
    workspaceId: org.workspaceId, agentId, role: 'worker', projectId, generation: 1, allowedScopes: ['project:' + projectId],
    fileScope: { projectRoots: [rootDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [rootDir] },
  };
  org.registerAgent(principal, org.resolveMemberModel(principal, model));
  return principal;
}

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
        'chief: { adapter: codex-app-server, model: lead, effort: high }',
        'defaults:',
        '  worker:',
        '    default: { adapter: codex-app-server, model: projectWorker, effort: max }',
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
  const projectDir = join(dir, 'p1');
  mkdirSync(projectDir, { recursive: true });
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
    fileScope: { projectRoots: [projectDir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projectDir });
  orch.registerAgent(chief, { engineKind: 'scripted-mock' });
  const w1 = addWorker(orch, 'w1', { engineKind: 'scripted-mock' });
  const w2 = addWorker(orch, 'w2', { engineKind: 'scripted-mock' });
  orch.boot();

  onTestFinished(async () => {
    try {
      await orch.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return {
    dir,
    projectDir,
    dbPath,
    clock,
    chief,
    w1,
    w2,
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
