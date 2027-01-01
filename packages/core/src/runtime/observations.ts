import type {Task} from '@agora/protocol';
import type {StoredTask,WorkspaceStateStore} from '../store/state-store.js';
import {checkpoint,type Checkpoint} from './checkpoints.js';
import {taskJobs, latestJob, type Job} from './jobs.js';
import type {PauseNotice} from './pause.js';

const stages={saved:'进度已保存',saving:'保存进度中',offered:'等待接手',waiting:'已保存进度，等待指示',accepted:'已接受，等待旧执行停止',
  declined:'未接手，等待协调',resumed:'已接续',transferred:'已移交',completed:'已交付'};
const receipts={sent:'已发送收尾请求',queued:'引擎已排队',accepted:'引擎已接收',unknown:'插话待确认',
  overdue:'超过 15 秒未确认收尾',interrupting:'已请求中断',checking:'中断结果待核对',saved:'进度已保存'};
const jobs={starting:'准备启动',running:'执行中',stopping:'正在停止',exited:'已退出',unknown:'待核对'};

// Public projections carry no command, filesystem path, checkpoint body or
// remote job identifier. Local task inspection supplies those separately.
export function coordinationSummary(store:WorkspaceStateStore,t:StoredTask,meta?:ReadonlyMap<string,unknown>):Task['coordination'] {
  const {taskId}=t;
  const p=meta?meta.get('checkpoint:'+taskId) as Checkpoint|undefined:checkpoint(store,taskId);
  const entries=meta?(meta.get('job:'+taskId) as Job[]|undefined)??[]:taskJobs(store,taskId);
  const j=latestJob(entries);
  const notice=meta?meta.get('pauseNotice:'+taskId) as PauseNotice|undefined:store.getSetting<PauseNotice>('pauseNotice:'+taskId);
  const live=store.activity.get(taskId);
  const out:NonNullable<Task['coordination']>={};
  if(p && p.revision===t.revision) {
    out.progress=stages[p.state];out.author=p.author;out.recipient=p.recipient;
    out.checkpointId=p.id;out.wakeBy=p.wakeBy;out.decisionBy=p.decidedBy;out.updated=p.decidedAt??p.at;
  }
  if(j && j.revision===t.revision) {
    const active=entries.filter(job=>job.status!=='exited');
    out.job=active.length>1 ? active.length+' 项未结束，'+active.filter(job=>job.status==='unknown').length+' 项待核对' :
      (j.external?'外部作业':'本地作业')+' · '+(t.status==='needs_reconciliation'&&j.status!=='exited'?'待核对':
        j.status==='running' && j.exitCode!==undefined?'主进程已退出，等待进程组结束':jobs[j.status])+
      (typeof j.exitCode==='number'?' · 退出码 '+j.exitCode:'');
    out.updated=Math.max(out.updated??0,j.at);
  }
  if(notice && (t.status==='paused'||t.status==='needs_reconciliation'||store.goalControl(t.waveId).paused)) {
    out.pause=t.status==='needs_reconciliation'?'执行待核对':!live && t.status!=='running'?'已停止':receipts[notice.state];
    out.updated=Math.max(out.updated??0,notice.at);
  }
  if(t.status==='paused') {
    const review=(meta?meta.get('stopReview:'+taskId):store.getSetting('stopReview:'+taskId)) as {state:string}|undefined;
    if(review)out.pause=review.state==='pending'?'已核实停止，等待 Chief 决定':
      review.state==='failed'?'未能通知 Chief，保持暂停':'已通知 Chief，尚未恢复';
  }
  if(live && store.now()-live.at>=store.quietAfterMs(taskId,entries)) {
    out.activity=j?.status==='running'?'作业仍在运行，日志暂无更新':
      live.tools?.count?'工具执行中，暂无输出':'引擎暂无新进展，尚未确认停止';
  }
  if(t.status==='failed')out.notified=store.getSetting<string>('notified:'+taskId);
  return Object.keys(out).length?out:undefined;
}
