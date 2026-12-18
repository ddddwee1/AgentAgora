// Deterministic child lifecycle for tests that control the precise order of replies.
export function complete(ctx, finalText='done') {
  ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:Date.now(),finalText});
}
export function invite(orch, taskId, turnId, agents=['pm']) {
  const parent = orch.store.getTask(taskId);
  const children=agents.map(assignee=>orch.store.createTask({
    waveId: parent.waveId,projectId:parent.projectId,assignee,acceptor:parent.assignee,title:'reply',
    acceptanceCriteria:'ok',readOnly:true,helper:{parent:taskId,action:'ask'},
  }));
  return orch.waitGroupEngine.join(parent,turnId,children);
}
export function reply(orch, taskId) {
  const {store} = orch;
  const task=store.getTask(taskId);
  const attempt=store.createAttempt({taskId,taskRevision:task.revision,executorAgentId:task.assignee,turnId:'reply-'+taskId});
  store.updateAttemptStatus(attempt.attemptId,'succeeded');
  const art=store.createArtifact({taskId,attemptId:attempt.attemptId,versionRef:'reply',kind:'report',evidence:'approved',checksPassed:null});
  store.markArtifactDelivered(art.artifactId);
  store.updateTask(taskId,{status:'succeeded'});
  orch.waitGroupEngine.onTargetTaskSucceeded(taskId);
}
