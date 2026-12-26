import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assertIntegrationVersion, getMergeReacceptanceObligations } from '../worktree/reacceptance.js';
import { makeGitWorkspace, git, pinCheckout } from './reliability-fixtures.js';

function pair() {
  const env=makeGitWorkspace();
  const {org,root}=env;
  const base=git(root,'rev-parse','HEAD');
  const wave=org.store.createWave({goal:'parallel'});
  const writers=['core','cli'].map(projectId=>{
    const pm=org.store.getPrincipal(projectId+'/pm')!;
    const task=org.store.createTask({waveId:wave.waveId,projectId,title:'edit',assignee:pm.agentId,acceptanceCriteria:'ok'});
    org.parallel.isolate(task);
    const tree=org.store.listWorktreeRecords({taskId:task.taskId})[0]!;
    const file='packages/'+projectId+'/delta.txt';
    writeFileSync(join(tree.worktreePath,file),projectId);
    git(tree.worktreePath,'add',file);
    git(tree.worktreePath,'commit','-m',projectId);
    const sha=pinCheckout(org,tree);
    const merge=()=>org.worktreeManager.mergeWorktree(pm,'merge-'+projectId,{worktreeId:tree.worktreeId,approvedSha:sha});
    return {task,tree,sha,merge};
  });
  return {env,org,root,base,wave,first:writers[0]!,second:writers[1]!};
}

it('binds every pending checkout to the combined commit across restart', async()=>{
  const {env,org,root,base,first,second}=pair();
  const m1=(await first.merge()).mergedCommitSha!;
  const m2=(await second.merge()).mergedCommitSha!;
  expect(m2).not.toBe(m1);
  expect(git(root,'rev-parse','HEAD')).toBe(m2);
  const bindings=getMergeReacceptanceObligations(org.store,first.task.taskId);
  expect(bindings).toHaveLength(1);
  expect(bindings[0]?.requiredCommitShas).toEqual(expect.arrayContaining([m1,m2]));
  const reopened=await env.restart();
  for (const {task} of [first,second]){
    const current=reopened.store.getTask(task.taskId)!;
    expect(reopened.parallel.state(task.taskId)?.verify).toBe(m2);
    for(const bad of [base,first.sha,second.sha,m1,'HEAD','dev'])
      expect(()=>assertIntegrationVersion(reopened.store,current,bad)).toThrow();
    expect(()=>assertIntegrationVersion(reopened.store,current,m2)).not.toThrow();
  }
});

it.each(['different branch','rewound head','detached'])('blocks a sibling merge on a %s and keeps the earlier verification',async scenario=>{
  const {org,root,base,first,second,wave}=pair();
  const merged=(await first.merge()).mergedCommitSha!;
  if(scenario==='different branch')git(root,'switch','-c','unexpected');
  else if(scenario==='detached')git(root,'switch','--detach');
  else git(root,'reset','--hard',base);
  const before=git(root,'rev-parse','HEAD');
  await expect(second.merge()).rejects.toThrow();
  expect(git(root,'rev-parse','HEAD')).toBe(before);
  expect(org.store.getWorktreeRecord(second.tree.worktreeId)?.status).toBe('active');
  expect(getMergeReacceptanceObligations(org.store,first.task.taskId)[0]?.mergedCommitSha).toBe(merged);
  expect(org.waveTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');
});

it('never auto-commits edits or force-discards dirty worktree files',async()=>{
  const {org,first}=pair();
  const path=join(first.tree.worktreePath,'only-copy.txt');
  writeFileSync(path,'keep');
  await expect(first.merge()).rejects.toThrow();
  await expect(org.worktreeManager.cleanupWorktree(org.store.getPrincipal('core/pm')!,'dirty',{
    worktreeId:first.tree.worktreeId,
  })).rejects.toThrow();
  expect(git(first.tree.worktreePath,'rev-parse','HEAD')).toBe(first.sha);
  expect(git(first.tree.worktreePath,'status','--short')).toContain('only-copy.txt');
});
