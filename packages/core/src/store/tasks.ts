import { required, fields } from '../support.js';
import type { TaskStatus } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { StoredTask, StoredWave } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input, type Patch } from './sql-store.js';

function briefTitle(text:string) {
  const first=text.trim().split(/\r?\n/,1)[0] || text;
  return [...first].length<=72 ? first : [...first].slice(0,71).join('')+'…';
}

export abstract class TasksStore extends SqlStore {
  createWave(params: { readonly waveId?: string; readonly goal: string }): StoredWave {
    const now = this.clock.now();
    const waveId = params.waveId ?? `wave-${randomUUID().slice(0, 8)}`;
    this.insert('waves', {
      waveId, goal: params.goal, status: 'running', activeDurationMs: 0,
      activeIntervalStartedAt: null, totalTurnsUsed: 0, cancelledByUser: 0, createdAt: now, updatedAt: now,
    });
    this.appendEvent('wave.created', { waveId, goal: params.goal });
    return this.getWave(waveId)!;
  }

  getWave(waveId: string): StoredWave | null {
    return this.one('waves', { waveId });
  }

  // A goal hold gates dispatch independently of the status of any one task.
  goalControl(waveId: string) {
    return this.getSetting<{paused: boolean; revision: number; notify?: boolean}>('goalControl:' + waveId)
      ?? { paused: false, revision: 0 };
  }

  // Creation order also breaks ties when two goals start in the same millisecond.
  listWaves(): StoredWave[] {
    return this.select('waves', {}, 'created_at, rowid');
  }

  updateWave(waveId: string, patch: Patch<StoredWave,
    'status' | 'activeDurationMs' | 'activeIntervalStartedAt' | 'totalTurnsUsed' | 'cancelledByUser'>): StoredWave {
    if (!this.getWave(waveId)) throw new EntityNotFoundError('Wave', waveId);
    this.patch('waves', 'wave_id', waveId, patch,
      ['status', 'activeDurationMs', 'activeIntervalStartedAt', 'totalTurnsUsed', 'cancelledByUser']);
    return this.getWave(waveId)!;
  }

  createTask(params: Input<StoredTask,
    'waveId' | 'projectId' | 'title' | 'assignee' | 'acceptanceCriteria',
    'repoWrite' | 'taskId' | 'required' | 'status' | 'targetDir' | 'helper'>): StoredTask {
    const now = this.clock.now();
    const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
    const status = params.status ?? 'ready';
    const task = {
      taskId, ...fields(params, 'waveId', 'projectId', 'assignee'), required: params.required !== false, status,
    };
    const repoWrite = params.repoWrite !== false;
    if (!repoWrite && params.targetDir) throw new Error('使用独立临时目录的任务不能指定写入目录');
    this.insert('tasks', {
      repoWrite, helper: params.helper,
      ...task, title: params.title===params.acceptanceCriteria ? briefTitle(params.title) : params.title,
      acceptanceCriteria: params.acceptanceCriteria, prePauseStatus: null, pausedAt: null,
      revision: 1, targetDir: params.targetDir ?? null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('task.created', { ...task, ...(!repoWrite && {repoWrite}), ...(params.helper?.background && {background: true}) });
    return this.getTask(taskId)!;
  }

  getTask(taskId: string): StoredTask | null {
    return this.one('tasks', { taskId });
  }

  replyToHelper(parent:StoredTask, child:StoredTask, answer:string) {
    const t=this.getTask(child.taskId);
    if (!t?.helper?.question || t.helper.parent!==parent.taskId || t.helper.parentRevision!==parent.revision ||
        child.revision!==t.revision || child.helper?.question!==t.helper.question ||
        t.waveId!==parent.waveId || !(t.status==='waiting_dependency'||(t.status==='paused' && t.prePauseStatus==='waiting_dependency'))) return false;
    this.setSetting('nextStep:'+t.taskId,'委派人回复 '+answer);
    this.updateTask(t.taskId,{helper:{...t.helper,question:undefined,consulting:undefined},
      ...(t.status==='paused'?{prePauseStatus:'ready'}:{status:'ready'})});
    return true;
  }

  // Adding evidence is not new work. Preserve the original task's timestamp and position in history.
  recordCoverage(task: StoredTask, coverage: NonNullable<StoredTask['helper']>['coverage']) {
    this.patch('tasks','task_id',task.taskId,{helper:{...task.helper!,coverage}},['helper'],task.updatedAt);
  }

  listTasks(filter?: { waveId?: string; projectId?: string; status?: TaskStatus }): StoredTask[] {
    return this.filtered('tasks', filter, ['waveId', 'projectId', 'status']);
  }

  updateTask(taskId: string, patch: Patch<StoredTask,
    'status' | 'prePauseStatus' | 'pausedAt' | 'assignee' | 'targetDir' | 'helper'> & { bumpRevision?: boolean }): StoredTask {
    const current = required(this.getTask(taskId), 'Task', taskId);
    const now = this.clock.now();
    const status = patch.status ?? current.status;
    const assignee = patch.assignee ?? current.assignee;
    const revision = current.revision + (patch.bumpRevision ? 1 : 0);
    this.patch('tasks', 'task_id', taskId, { ...patch, status, assignee, revision },
      ['status', 'prePauseStatus', 'pausedAt', 'assignee', 'revision', 'targetDir', 'helper'], now);
    if (current.status === 'failed' && status !== 'failed') {
      this.setSetting('startupError:' + taskId, undefined);
      this.setSetting('turnError:' + taskId, undefined);
    }
    if (revision !== current.revision) {
      this.setSetting('reportReason:' + taskId, undefined);
      this.setSetting('lastCommand:' + taskId, undefined);
      this.setSetting('files:' + taskId, undefined);
      this.setSetting('nextStep:' + taskId, undefined);
      this.change(`UPDATE resume_intents SET status = 'cancelled', updated_at = ?
        WHERE workspace_id = ? AND task_id = ? AND status = 'queued' AND task_revision < ?`,
        now, this.workspaceId, taskId, revision);
    }
    if (status !== current.status || revision !== current.revision) {
      this.appendEvent('task.updated', {
        taskId, waveId: current.waveId, projectId: current.projectId, previousStatus: current.status, status, revision, assignee,
      });
    }
    return this.getTask(taskId)!;
  }

  // The outgoing turn is stopped. Rebind only its current dependencies,
  // preserving the original authors, evidence and old attempts.
  transfer(t:StoredTask,assignee:string) {
    const args=[this.workspaceId,t.taskId,t.revision];
    this.change(`UPDATE tasks SET helper_json=json_set(helper_json,'$.parentRevision',?+1)
      WHERE workspace_id=? AND json_extract(helper_json,'$.parent')=? AND json_extract(helper_json,'$.parentRevision')=?`,t.revision,...args);
    this.change("UPDATE dependencies SET requester_agent_id=? WHERE workspace_id=? AND requester_task_id=? AND stage='requested'",assignee,...args.slice(0,2));
    this.change("UPDATE dependencies SET handler_agent_id=? WHERE workspace_id=? AND target_task_id=? AND stage='requested'",assignee,...args.slice(0,2));
    for(const [table,status] of [['wait_groups','collecting'],['resume_intents','queued']]){
      this.change('UPDATE '+table+' SET task_revision=task_revision+1 WHERE workspace_id=? AND task_id=? AND task_revision=? AND status=?',...args,status!);
    }
    return this.updateTask(t.taskId,{assignee,bumpRevision:true});
  }

  updateTaskTargetDir(taskId: string, targetDir: string | null): StoredTask {
    required(this.getTask(taskId), 'Task', taskId);
    this.patch('tasks', 'task_id', taskId, { targetDir }, ['targetDir']);
    return this.getTask(taskId)!;
  }
}
