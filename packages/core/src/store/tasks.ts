import { required, fields } from '../support.js';
import type { TaskContractAdoption, TaskStatus } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { StoredTask, StoredWave } from './records.js';
import { randomUUID } from 'node:crypto';
import { invalidatePlanApprovalGateOnPlanRevision } from '../presets/plan-approval-gate.js';
import type { WorkspaceStateStore } from './state-store.js';
import { SqlStore, type Input, type Patch } from './sql-store.js';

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
    'waveId' | 'projectId' | 'title' | 'assignee' | 'acceptor' | 'acceptanceCriteria',
    'readOnly' | 'taskId' | 'required' | 'status' | 'targetDir' | 'helper' | 'delivery'>): StoredTask {
    const now = this.clock.now();
    if (this.one('projects', { projectId: params.projectId })?.status === 'draining')
      throw new Error('项目正在重组，暂不接受新任务');
    const assignee = this.one('principals', { agentId: params.assignee });
    if (assignee?.tenure === 'ephemeral' && assignee.ownerWaveId !== params.waveId)
      throw new Error('临时成员仅可参与所属目标');
    const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
    const status = params.status ?? 'ready';
    const task = {
      taskId, ...fields(params, 'waveId', 'projectId', 'assignee', 'acceptor'), required: params.required !== false, status,
    };
    const readOnly = !!(params.readOnly || this.getSetting<boolean>('readOnly.wave:' + params.waveId));
    this.insert('tasks', {
      readOnly, delivery: params.delivery, helper: params.helper,
      ...task, projectEpoch: this.one('projects', { projectId: params.projectId })?.epoch ?? 1, title: params.title, acceptanceCriteria: params.acceptanceCriteria, prePauseStatus: null, pausedAt: null,
      revision: 1, targetDir: params.targetDir ?? null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('task.created', { ...task, readOnly, ...(params.helper?.background && {background: true}) });
    return this.getTask(taskId)!;
  }

  getTask(taskId: string): StoredTask | null {
    return this.one('tasks', { taskId });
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
    'status' | 'prePauseStatus' | 'pausedAt' | 'assignee' | 'targetDir'> & { bumpRevision?: boolean }): StoredTask {
    const current = required(this.getTask(taskId), 'Task', taskId);
    const now = this.clock.now();
    if (patch.status && current.projectEpoch !== (this.one('projects', { projectId: current.projectId })?.epoch ?? 1))
      throw new Error('历史任务不能在新一代项目中重新执行');
    const status = patch.status ?? current.status;
    const assignee = patch.assignee ?? current.assignee;
    const revision = current.revision + (patch.bumpRevision ? 1 : 0);
    this.patch('tasks', 'task_id', taskId, { ...patch, status, assignee, revision },
      ['status', 'prePauseStatus', 'pausedAt', 'assignee', 'revision', 'targetDir'], now);
    if (current.status === 'failed' && status !== 'failed') {
      this.setSetting('startupError:' + taskId, undefined);
      this.setSetting('turnError:' + taskId, undefined);
    }
    if (revision !== current.revision) {
      this.change(`UPDATE resume_intents SET status = 'cancelled', updated_at = ?
        WHERE workspace_id = ? AND task_id = ? AND status = 'queued' AND task_revision < ?`,
        now, this.workspaceId, taskId, revision);
      invalidatePlanApprovalGateOnPlanRevision(
        this as unknown as WorkspaceStateStore,
        taskId,
        'plan_revision_bumped',
      );
    }
    if (status !== current.status || revision !== current.revision) {
      this.appendEvent('task.updated', {
        taskId, waveId: current.waveId, projectId: current.projectId, previousStatus: current.status, status, revision, assignee,
      });
    }
    return this.getTask(taskId)!;
  }

  upsertTaskContractAdoption(params: Input<TaskContractAdoption,
    'taskId' | 'contractId',
    'offeredRevision' | 'adoptedContractRevision'>): TaskContractAdoption {
    const now = this.clock.now();
    const { taskId, contractId } = params;
    const current = this.getTaskContractAdoption(taskId, contractId);
    const { offeredRevision = current?.offeredRevision ?? null,
      adoptedContractRevision = current?.adoptedContractRevision ?? null } = params;
    this.insert('task_contract_adoptions', { taskId, contractId, offeredRevision, adoptedContractRevision, updatedAt: now },
      ['offeredRevision', 'adoptedContractRevision', 'updatedAt']);
    return this.getTaskContractAdoption(taskId, contractId)!;
  }

  getTaskContractAdoption(taskId: string, contractId: string): TaskContractAdoption | null {
    return this.one('task_contract_adoptions', { taskId, contractId });
  }

  listTaskContractAdoptions(taskId: string): TaskContractAdoption[] {
    return this.select('task_contract_adoptions', { taskId }, '');
  }

  updateTaskTargetDir(taskId: string, targetDir: string | null): StoredTask {
    required(this.getTask(taskId), 'Task', taskId);
    this.patch('tasks', 'task_id', taskId, { targetDir }, ['targetDir']);
    return this.getTask(taskId)!;
  }
}
