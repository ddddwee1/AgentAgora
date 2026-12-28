import type { DatabaseSync } from 'node:sqlite';
import { schema } from './schema.js';

const over = "('succeeded','failed','cancelled','timed_out')";

/** Brings the file of an earlier release to the present tables. Each step looks at the file itself, whatever release wrote it. */
export function migrate(db: DatabaseSync): void {
  const has = (table: string, column = '') => !!db.prepare('SELECT 1 FROM pragma_table_info(?1) WHERE ?2 IN (\'\', name) LIMIT 1').get(table, column);
  const drop = (table: string, ...columns: string[]) =>
    columns.filter(column => has(table, column)).map(column => `ALTER TABLE ${table} DROP COLUMN ${column};`).join('\n');
  const step = (sql: string) => {
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(sql + ';COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  // A NOT NULL column for a role that never signed off.
  if (has('tasks', 'acceptor')) step(drop('tasks', 'acceptor'));
  if (!has('tasks', 'repo_write')) step('ALTER TABLE tasks ADD COLUMN repo_write INTEGER NOT NULL DEFAULT 1');
  // Tasks could be read-only. Reviews and answers are told apart by their assignment, and unfinished work that was not to
  // change the project gets a directory of its own instead.
  if (has('tasks', 'read_only')) step(`
    UPDATE tasks SET helper_json=json_set(helper_json,'$.fix',json('true'))
      WHERE read_only=0 AND json_extract(helper_json,'$.action')='review';
    UPDATE tasks SET repo_write=0, target_dir=NULL WHERE read_only=1 AND status NOT IN ${over}
      AND coalesce(json_extract(helper_json,'$.action'),'') NOT IN ('ask','review')
      AND NOT EXISTS (SELECT 1 FROM workspace_settings s WHERE s.workspace_id=tasks.workspace_id AND s.key='consult:'||task_id);
    DELETE FROM workspace_settings WHERE key GLOB 'readOnly.wave:*';
    ALTER TABLE tasks DROP COLUMN read_only`);
  // A task could keep its work in a Git worktree of its own, to be merged later. The worktrees stay on the disk with
  // their branches. A task that had not finished in one ends here, and names it.
  if (has('worktrees')) step(`
    INSERT OR REPLACE INTO workspace_settings (workspace_id,key,value)
      SELECT t.workspace_id, 'turnError:'||t.task_id, json_quote('Agora 不再合并独立副本，这项任务已停止。'||
        coalesce('已有的改动在 '||(SELECT worktree_path||'（分支 '||branch_name||'）' FROM worktrees w
          WHERE w.workspace_id=t.workspace_id AND w.task_id=t.task_id AND w.status<>'removed' ORDER BY created_at DESC LIMIT 1)||
          '，可以自行用 Git 合并。',''))
      FROM tasks t JOIN workspace_settings s ON s.workspace_id=t.workspace_id AND s.key='autoTree:'||t.task_id
      WHERE t.status NOT IN ${over};
    UPDATE tasks SET status='failed', pre_pause_status=NULL, paused_at=NULL, target_dir=NULL WHERE status NOT IN ${over}
      AND EXISTS (SELECT 1 FROM workspace_settings s WHERE s.workspace_id=tasks.workspace_id AND s.key='autoTree:'||task_id);
    DELETE FROM directory_locks WHERE intent_id IN (SELECT intent_id FROM worktree_operation_intents);
    DELETE FROM workspace_settings WHERE key GLOB 'autoTree:*' OR key GLOB 'mergeReacceptance:*' OR key GLOB 'discardedCopy:*'
      OR key GLOB 'local.checks*' OR key GLOB 'check:*' OR key GLOB 'checkResult:*' OR key GLOB 'checkHandoff:*';
    DROP TABLE worktrees; DROP TABLE worktree_operation_intents;
    ${drop('artifacts', 'checks_passed')}`);
  // A workspace could hold several projects, each with a manager. It is one directory now. The members of other projects
  // and the managers leave, and what they had not finished ends here.
  if (has('projects', 'pm_agent_id')) step(`
    CREATE TEMP TABLE stopped AS SELECT workspace_id, task_id FROM tasks t WHERE status NOT IN ${over} AND (project_id<>'main' OR EXISTS
      (SELECT 1 FROM principals p WHERE p.workspace_id=t.workspace_id AND p.agent_id=t.assignee AND p.role='pm'));
    INSERT OR REPLACE INTO workspace_settings (workspace_id,key,value) SELECT workspace_id, 'turnError:'||task_id,
      json_quote('Agora 不再有项目经理，一个工作区只对应一个目录，这项任务已停止。需要时请重新交代。') FROM stopped;
    UPDATE tasks SET status='failed', pre_pause_status=NULL, paused_at=NULL WHERE (workspace_id,task_id) IN (SELECT * FROM stopped);
    DROP TABLE stopped;
    INSERT INTO projects (workspace_id,project_id,name,root_dir,pm_agent_id,status,created_at,updated_at)
      SELECT workspace_id,'main','Main',value,'','active',0,0 FROM workspace_settings s WHERE key='root'
      AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.workspace_id=s.workspace_id AND p.project_id='main');
    UPDATE projects SET root_dir=(SELECT json_extract(value,'$') FROM workspace_settings s WHERE s.workspace_id=projects.workspace_id AND key='root')
      WHERE EXISTS (SELECT 1 FROM workspace_settings s WHERE s.workspace_id=projects.workspace_id AND key='root');
    DELETE FROM projects WHERE project_id<>'main';
    UPDATE tasks SET project_id='main';
    DELETE FROM workspace_settings WHERE key IN (SELECT 'taskSessions:'||workspace_id||':'||agent_id FROM principals WHERE role='pm');
    DELETE FROM agent_runtime_bindings WHERE agent_id IN (SELECT agent_id FROM principals WHERE role='pm');
    DELETE FROM session_checkpoints WHERE agent_id IN (SELECT agent_id FROM principals WHERE role='pm');
    DELETE FROM principals WHERE role='pm';
    UPDATE principals SET active=0 WHERE project_id<>'main';
    UPDATE tasks SET helper_json=json_set(helper_json,'$.action','review') WHERE json_extract(helper_json,'$.action')='ask';
    UPDATE tasks SET helper_json=json_remove(json_set(helper_json,'$.action','delegate'),'$.fix') WHERE json_extract(helper_json,'$.fix');
    DELETE FROM workspace_settings WHERE key IN ('reset.epochFloor','team.preview','org.active','org.frozen','implicitMain','config.version','config.fingerprint')
      OR key GLOB 'review.next:*' OR key GLOB 'afterWave:*' OR key GLOB 'initiator:*' OR key GLOB 'kb.input:*' OR key GLOB 'kb.wave:*'
      OR key GLOB 'kb.check:*' OR key GLOB 'kb.read:*' OR key GLOB 'kb.latest:*' OR key GLOB 'kb.candidates:*' OR key GLOB 'kb.retained:*' OR key='org.epochs' OR key GLOB 'artifact.submitter:*'
      OR key GLOB 'userLimits:*' OR key GLOB 'limitsVersion:*' OR key GLOB 'disposed:*' OR key GLOB 'disposedInput:*' OR key GLOB 'answerRecipient:*';
    UPDATE workspace_settings SET value=json_remove(value,'$.projects','$.defaults.pm') WHERE key='config';
    DROP TABLE IF EXISTS org_reorgs; DROP TABLE IF EXISTS approvals;
    ${drop('projects', 'pm_agent_id', 'status', 'epoch_started_seq', 'focus_paths_json', 'lineage_json')}
    ${drop('tasks', 'project_epoch')} ${drop('principals', 'project_epoch')}
    ${drop('execution_intents', 'pid', 'workspace_digest_before')}`);
  // A checkout can have several live writers. Preserve every outstanding lease, including the protected ones.
  if (db.prepare("SELECT 1 FROM pragma_table_info('directory_locks') WHERE name='write_generation' AND pk=0").get()) step(`
    ALTER TABLE directory_locks RENAME TO prior_locks;
    CREATE TABLE directory_locks (${schema.directory_locks.ddl});
    INSERT INTO directory_locks SELECT * FROM prior_locks; DROP TABLE prior_locks`);
}
