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

  waitingWaves() {
    return this.db.prepare(`SELECT DISTINCT t.wave_id FROM tasks t JOIN workspace_settings s
      ON t.workspace_id=s.workspace_id AND (s.key='afterWave:'||t.task_id OR s.key='kb.input:'||t.wave_id)
      WHERE t.workspace_id=? AND t.status='ready'`).all(this.workspaceId).map(r=>String(r.wave_id));
  }

  predecessor(taskId:string) {
    const id = this.getSetting<string>('afterWave:'+taskId);
    if (!id) return;
    const status = this.getWave(id)?.status;
    return {id, status, waiting:!!status && !['succeeded','partial_success','failed','cancelled'].includes(status)};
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
    'readOnly' | 'repoWrite' | 'taskId' | 'required' | 'status' | 'targetDir' | 'helper'>): StoredTask {
    const now = this.clock.now();
    if (this.one('projects', { projectId: params.projectId })?.status === 'draining')
      throw new Error('项目正在重组，暂不接受新任务');
    const assignee = this.one('principals', { agentId: params.assignee });
    if (assignee?.tenure === 'ephemeral' && assignee.ownerWaveId !== params.waveId)
      throw new Error('临时成员仅可参与所属目标');
    const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
    const status = params.status ?? 'ready';
    const task = {
      taskId, ...fields(params, 'waveId', 'projectId', 'assignee'), required: params.required !== false, status,
    };
    const readOnly = !!(params.readOnly || this.getSetting<boolean>('readOnly.wave:' + params.waveId));
    const repoWrite = params.repoWrite !== false;
    if (!repoWrite && params.targetDir) throw new Error('本地仓库只读任务不能指定写入目录');
    this.insert('tasks', {
      readOnly, repoWrite, helper: params.helper,
      ...task, projectEpoch: this.one('projects', { projectId: params.projectId })?.epoch ?? 1,
      title: params.title===params.acceptanceCriteria ? briefTitle(params.title) : params.title,
      acceptanceCriteria: params.acceptanceCriteria, prePauseStatus: null, pausedAt: null,
      revision: 1, targetDir: params.targetDir ?? null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('task.created', { ...task, readOnly, ...(!repoWrite && {repoWrite}), ...(params.helper?.background && {background: true}) });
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

  restrictToScratch(taskId: string) {
    const task = required(this.getTask(taskId), 'Task', taskId);
    if (task.readOnly || task.repoWrite === false) return task;
    if (!['ready','paused','awaiting_human'].includes(task.status) || task.targetDir ||
        this.getSetting('autoTree:' + taskId) || this.getSetting('narrowScope:' + taskId) ||
        this.db.prepare("SELECT 1 FROM attempts WHERE workspace_id=? AND task_id=? AND status IN ('running','cancelling','needs_reconciliation')")
          .get(this.workspaceId,taskId)) throw new Error('只能收窄未在执行且未绑定工作副本的任务权限');
    this.patch('tasks','task_id',taskId,{repoWrite:false},['repoWrite'],this.clock.now());
    this.appendEvent('task.updated', {taskId, waveId:task.waveId, assignee:task.assignee, status:task.status, repoWrite:false});
    return this.getTask(taskId)!;
  }

  // Adding evidence is not new work. Preserve the original task's timestamp and position in history.
  recordCoverage(task: StoredTask, coverage: NonNullable<StoredTask['helper']>['coverage']) {
    this.patch('tasks','task_id',task.taskId,{helper:{...task.helper!,coverage}},['helper'],task.updatedAt);
  }

  recordReviewRead(task: StoredTask, attemptId: string, revision: number) {
    const {helper} = task;
    if (helper?.action !== 'review' || !helper.itemId ||
        (helper.read?.attemptId === attemptId && helper.read.revision === revision)) return;
    this.patch('tasks','task_id',task.taskId,{helper:{...helper,read:{attemptId,revision}}},['helper']);
  }

  listTasks(filter?: { waveId?: string; projectId?: string; status?: TaskStatus }): StoredTask[] {
    return this.filtered('tasks', filter, ['waveId', 'projectId', 'status']);
  }

  updateTask(taskId: string, patch: Patch<StoredTask,
    'status' | 'prePauseStatus' | 'pausedAt' | 'assignee' | 'targetDir' | 'helper'> & { bumpRevision?: boolean }): StoredTask {
    const current = required(this.getTask(taskId), 'Task', taskId);
    const now = this.clock.now();
    if (patch.status && current.projectEpoch !== (this.one('projects', { projectId: current.projectId })?.epoch ?? 1))
      throw new Error('历史任务不能在新一代项目中重新执行');
    const status = patch.status ?? current.status;
    const assignee = patch.assignee ?? current.assignee;
    const revision = current.revision + (patch.bumpRevision ? 1 : 0);
    this.patch('tasks', 'task_id', taskId, { ...patch, status, assignee, revision },
      ['status', 'prePauseStatus', 'pausedAt', 'assignee', 'revision', 'targetDir', 'helper'], now);
    if (current.status === 'failed' && status !== 'failed') {
      this.setSetting('startupError:' + taskId, undefined);
      this.setSetting('turnError:' + taskId, undefined);
    }
    if (revision !== current.revision || ['succeeded','failed','cancelled','timed_out'].includes(status))
      this.setSetting('afterWave:'+taskId,undefined);
    if (revision !== current.revision) {
      this.setSetting('checkResult:' + taskId, undefined);
      this.setSetting('lastCommand:' + taskId, undefined);
      this.setSetting('checkHandoff:' + taskId, undefined);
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

  updateTaskTargetDir(taskId: string, targetDir: string | null): StoredTask {
    required(this.getTask(taskId), 'Task', taskId);
    this.patch('tasks', 'task_id', taskId, { targetDir }, ['targetDir']);
    return this.getTask(taskId)!;
  }
}
