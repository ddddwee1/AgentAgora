// The database of a release with several projects, project managers, copies, checks and approval cards, opened by this one.
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AgentPrincipal } from '@agora/protocol';
import { WorkspaceStateStore } from '../store/state-store.js';

function olderWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'agora-migrate-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'state.sqlite');
  const before = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
  const member = (agentId: string, role: string, projectId: string | null): AgentPrincipal => ({
    workspaceId: 'one', agentId, role: role as AgentPrincipal['role'], projectId, generation: 1,
    allowedScopes: projectId ? ['project:' + projectId] : ['root', 'council'],
    fileScope: { projectRoots: ['/repo'], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: ['/repo'] },
  });
  for (const [agentId, role, projectId] of [['chief', 'chief', null], ['core/pm', 'pm', 'core'], ['core/a', 'worker', 'core'],
    ['a', 'worker', 'main']] as const) {
    before.upsertPrincipal(member(agentId, role, projectId));
    before.upsertAgentRuntimeBinding(agentId, { engineKind: 'codex-app-server', model: 'm', effort: 'high' });
    before.upsertSessionCheckpoint({ hostSessionId: 'one:' + agentId, agentId, engineKind: 'codex-app-server',
      nativeSessionId: 'native-' + agentId, principalGeneration: 1, lastTaskId: null });
  }
  const task = (taskId: string, projectId: string, assignee: string, status: string, extra = {}) => {
    before.createTask({ taskId, waveId: 'w', projectId, title: taskId, assignee, acceptanceCriteria: 'ok', ...extra });
    before.updateTask(taskId, { status: status as never });
  };
  task('pm-task', 'main', 'core/pm', 'running');
  task('core-task', 'core', 'core/a', 'ready');
  task('core-done', 'core', 'core/a', 'succeeded');
  task('main-task', 'main', 'a', 'ready');
  task('asker', 'main', 'a', 'ready', { helper: { parent: 'main-task', parentRevision: 1, action: 'ask' } });
  task('fixer', 'main', 'a', 'ready', { helper: { parent: 'main-task', parentRevision: 1, action: 'review', fix: true } });
  task('copy-task', 'main', 'a', 'running', { targetDir: '/repo/.copies/copy-task' });
  task('copy-done', 'main', 'a', 'succeeded');
  before.createArtifact({ taskId: 'main-task', attemptId: 'at', kind: 'report', versionRef: 'v1' });
  before.setSetting('root', '/repo');
  before.setSetting('config', { chief: { adapter: 'codex-app-server' }, projects: { core: { rootDir: '.' } },
    defaults: { pm: { adapter: 'agy-acp' }, worker: { default: { adapter: 'codex-app-server' } } } });
  const gone = ['team.preview', 'org.frozen', 'implicitMain', 'config.version', 'config.fingerprint', 'review.next:w', 'afterWave:w',
    'initiator:w', 'kb.wave:w', 'kb.read:w', 'org.epochs', 'artifact.submitter:x', 'userLimits:w', 'limitsVersion:w', 'disposed:x',
    'disposedInput:x', 'answerRecipient:x', 'taskSessions:one:core/pm', 'autoTree:copy-task', 'autoTree:copy-done', 'mergeReacceptance:x',
    'discardedCopy:x', 'local.checks', 'local.checks.trusted', 'check:x', 'checkResult:x', 'checkHandoff:x'];
  for (const key of gone) before.setSetting(key, true);
  before.setSetting('consult:asker', { action: 'review' });
  before.setSetting('taskSessions:one:a', []);
  const lock = (targetDir: string, intentId: string) => before.insertDirectoryLock({ targetDir, writeGeneration: 1, intentId,
    attemptId: 'at-' + intentId, taskId: 'main-task', holderAgentId: 'a', status: 'held', acquiredAt: 1, updatedAt: 1 });
  lock('/repo/.copies/copy-task', 'wt-merge');
  lock('/repo', 'ei-1');
  before.close();

  const db = new DatabaseSync(dbPath);
  db.exec(`
    ALTER TABLE projects ADD COLUMN pm_agent_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE projects ADD COLUMN epoch_started_seq INTEGER;
    ALTER TABLE projects ADD COLUMN focus_paths_json TEXT;
    ALTER TABLE projects ADD COLUMN lineage_json TEXT;
    ALTER TABLE tasks ADD COLUMN project_epoch INTEGER;
    ALTER TABLE principals ADD COLUMN project_epoch INTEGER;
    ALTER TABLE artifacts ADD COLUMN checks_passed INTEGER;
    ALTER TABLE execution_intents ADD COLUMN pid INTEGER;
    ALTER TABLE execution_intents ADD COLUMN workspace_digest_before TEXT;
    INSERT INTO projects (workspace_id,project_id,name,root_dir,pm_agent_id,created_at,updated_at) VALUES
      ('one','core','Core','/repo/core','core/pm',0,0), ('one','cli','CLI','/repo/cli','',0,0);
    CREATE TABLE worktrees (workspace_id TEXT, task_id TEXT, worktree_path TEXT, branch_name TEXT, status TEXT, created_at INTEGER);
    INSERT INTO worktrees VALUES ('one','copy-task','/repo/.copies/old','agora/old','removed',1),
      ('one','copy-task','/repo/.copies/copy-task','agora/copy-task','active',2);
    CREATE TABLE worktree_operation_intents (workspace_id TEXT, intent_id TEXT);
    INSERT INTO worktree_operation_intents VALUES ('one','wt-merge');
    CREATE TABLE approvals (workspace_id TEXT, approval_id TEXT);
    CREATE TABLE org_reorgs (workspace_id TEXT, reorg_id TEXT);`);
  db.close();
  return { dbPath, gone };
}

describe('a database of a release with several projects and copies', () => {
  it('becomes one directory without managers, copies, checks or approval cards, and stops only the work that cannot go on', () => {
    const { dbPath, gone } = olderWorkspace();
    // Once on the first start, and nothing more on the next.
    for (let start = 0; start < 2; start++) {
      const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
      try {
        // The directory of the workspace is its one project.
        expect(store.project).toMatchObject({ projectId: 'main', rootDir: '/repo' });
        expect(store.getProject('core')).toBeNull();
        expect(store.listTasks().map((t) => t.projectId)).toEqual(Array(8).fill('main'));

        // Unfinished work of a manager, of another project or in a copy stops, and says why. The rest stays as it was.
        const status = Object.fromEntries(store.listTasks().map((t) => [t.taskId, t.status]));
        expect(status).toEqual({ 'pm-task': 'failed', 'core-task': 'failed', 'core-done': 'succeeded', 'main-task': 'ready',
          asker: 'ready', fixer: 'ready', 'copy-task': 'failed', 'copy-done': 'succeeded' });
        expect(store.getSetting('turnError:pm-task')).toBe('Agora 不再有项目经理，一个工作区只对应一个目录，这项任务已停止。需要时请重新交代。');
        expect(store.getSetting('turnError:core-task')).toBe(store.getSetting('turnError:pm-task'));
        expect(store.getSetting('turnError:copy-task'))
          .toBe('Agora 不再合并独立副本，这项任务已停止。已有的改动在 /repo/.copies/copy-task（分支 agora/copy-task），可以自行用 Git 合并。');
        for (const id of ['core-done', 'main-task', 'asker', 'fixer', 'copy-done']) expect(store.getSetting('turnError:' + id)).toBeUndefined();
        expect(store.getTask('copy-task')?.targetDir).toBeNull();

        // A question is a review now, and a review that repaired is a delegation.
        expect(store.getTask('asker')?.helper).toEqual({ parent: 'main-task', parentRevision: 1, action: 'review' });
        expect(store.getTask('fixer')?.helper).toEqual({ parent: 'main-task', parentRevision: 1, action: 'delegate' });

        // Managers leave with their sessions and models. Members of another project stay on record, inactive.
        expect(store.listPrincipals().map((p) => [p.agentId, p.role, p.active])).toEqual(
          expect.arrayContaining([['chief', 'chief', true], ['core/a', 'worker', false], ['a', 'worker', true]]));
        expect(store.getPrincipal('core/pm')).toBeNull();
        expect(store.listAgentRuntimeBindings().map((b) => b.agentId).sort()).toEqual(['a', 'chief', 'core/a']);
        expect(store.getSessionCheckpoint('one:core/pm')).toBeNull();
        expect(store.getSessionCheckpoint('one:chief')?.nativeSessionId).toBe('native-chief');

        // What only the removed features read is gone, and the settings of what stays are kept.
        for (const key of gone) expect(store.getSetting(key), key).toBeUndefined();
        expect(store.getSetting('consult:asker')).toEqual({ action: 'review' });
        expect(store.getSetting('taskSessions:one:a')).toEqual([]);
        expect(store.getSetting('config')).toEqual({ chief: { adapter: 'codex-app-server' },
          defaults: { worker: { default: { adapter: 'codex-app-server' } } } });

        // The lock of a merge goes with its copy, the lock of the directory stays.
        expect(store.listDirectoryLocks().map((l) => l.intentId)).toEqual(['ei-1']);
        expect(store.listArtifacts('main-task')).toHaveLength(1);
      } finally {
        store.close();
      }
      const db = new DatabaseSync(dbPath);
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
        for (const table of ['worktrees', 'worktree_operation_intents', 'approvals', 'org_reorgs']) expect(tables).not.toContain(table);
        const columns = (table: string) => (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((c) => c.name);
        expect(columns('projects')).toEqual(['workspace_id', 'project_id', 'name', 'root_dir', 'epoch', 'created_at', 'updated_at']);
        expect(columns('tasks')).not.toContain('project_epoch');
        expect(columns('principals')).not.toContain('project_epoch');
        expect(columns('artifacts')).not.toContain('checks_passed');
        expect(columns('execution_intents')).not.toContain('pid');
        expect(columns('execution_intents')).not.toContain('workspace_digest_before');
      } finally {
        db.close();
      }
    }
  });

  it('takes the directory of the workspace for its project, also where the older release kept another one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agora-migrate-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'state.sqlite');
    const before = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
    before.setSetting('root', '/elsewhere');
    before.upsertProject({ projectId: 'main', name: 'Main', rootDir: '/stale' });
    before.close();
    const db = new DatabaseSync(dbPath);
    db.exec("ALTER TABLE projects ADD COLUMN pm_agent_id TEXT NOT NULL DEFAULT '';" +
      "ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    db.close();
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
    try {
      expect(store.project).toMatchObject({ projectId: 'main', rootDir: '/elsewhere' });
    } finally {
      store.close();
    }
  });
});
