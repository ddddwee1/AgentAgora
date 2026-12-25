import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goalWork, modelLoad, rosterGroups, taskGroups, taskTone, sectionOf } from '../public/work.js';

test('interleaved projects appear only once, with the original member order inside each group', () => {
  const nodes = ['a','b',null,'a','b'].map((projectId,i)=>({projectId,agentId:'member-'+i}));
  const groups = rosterGroups(nodes);
  assert.deepEqual([...groups.keys()],['','a','b']);
  assert.deepEqual(groups.get(''),[nodes[2]]);
  assert.deepEqual(groups.get('a'),[nodes[0],nodes[3]]);
  assert.deepEqual(groups.get('b'),[nodes[1],nodes[4]]);
});

test('the current goal separates requests, failures, queueing and multiple active branches', () => {
  const goal = {waveId:'current',rootId:'owner',highlights:['owner','1','2','3','4']};
  const members = ['ready','running','failed','awaiting_human','running','needs_reconciliation','awaiting_review','timed_out']
    .map((status,i)=>({taskId:String(i),waveId:goal.waveId,status}));
  const tasks = [
    {waveId:'previous',taskId:'previous',status:'awaiting_human'},
    {waveId:goal.waveId,taskId:'owner',status:'waiting_dependency'},
    {waveId:goal.waveId,taskId:'backfilled',status:'failed',replacedBy:'2'},
    ...members,
  ];
  const work = goalWork(tasks,goal);
  assert.deepEqual(work.requests.map(t=>t.taskId),['3','5','6']);
  assert.deepEqual(work.running.map(t=>t.taskId),['1','4']);
  assert.deepEqual(work.issues.map(t=>t.taskId),['2','7']);
  assert.deepEqual(work.rows.map(t=>t.taskId),['1','4','2','7','0']);
  assert.deepEqual(members.map(taskTone),['','good','danger','warn','good','warn','warn','danger']);
  assert.equal(taskTone(tasks[2]),'');
  assert.equal(taskTone({status:'succeeded',assessment:['unverified']}),'warn');
  assert.equal(taskTone({status:'succeeded',checksPassed:false}),'danger');
  assert.equal(goalWork([],undefined).rows.length,0);
});

test('finished goals preserve their own reported exceptions without a pending reply badge', () => {
  const goal = {waveId:'w',rootId:'owner',highlights:['owner','done','old','missing']};
  const tasks = [{status:'succeeded',taskId:'owner',waveId:'w'},
    {status:'failed',taskId:'old',waveId:'w',replacedBy:'done'},
    {status:'succeeded',taskId:'done',waveId:'w'}];
  assert.deepEqual(goalWork(tasks,goal).rows,[tasks[2]]);
  tasks[2].assessment=['failed'];
  const work=goalWork(tasks,goal);
  assert.deepEqual(work.issues,[tasks[2]]);
  assert.equal(work.requests.length,0);
});

test('groups work by goal across projects, preserves queued and exceptional results, and scopes counts', () => {
  const root = {waveId:'a',taskId:'root',status:'waiting_dependency',title:'First assignment',goalTitle:'Release',updatedAt:7};
  const tasks = [root, ...['running','awaiting_human','succeeded','ready'].map((status,i) =>
    ({...root, taskId:String(i), parentTaskId:root.taskId, projectId:'p'+i, status})),
    {waveId:'b',taskId:'other',status:'succeeded',title:'Docs',updatedAt:8}];
  const goal = {waveId:'a',rootId:'root'};
  const {list, counts} = taskGroups(tasks,goal,'all','');
  assert.deepEqual(list.map(g=>g.title),['Release','Docs']);
  assert.deepEqual(list[0].rows.map(t=>t.taskId),['1','0','root','3','2']);
  assert.deepEqual(counts,{all:6,attention:1,running:1,waiting:2,closed:2});
  const waiting = taskGroups(tasks,goal,'waiting','a');
  assert.equal(waiting.counts.all,5);
  assert.equal(waiting.list[0].rows.length,2);
  assert.equal(waiting.list[1].rows.length,0);
  assert.equal(sectionOf({status:'succeeded',assessment:['unverified']}),'attention');
  assert.equal(sectionOf({status:'succeeded',checksPassed:false}),'attention');
  assert.equal(sectionOf({status:'failed',replacedBy:'next'}),'closed');
  assert.equal(sectionOf({status:'needs_reconciliation'}),'attention');
});
test('combines current load and per-model history without inventing missing token counts', () => {
  const members=['a','b','c'].map(agentId=>({agentId,engineKind:'engine',model:'one'}));
  members[0].confirmedModel='two';
  members[2].hold={reason:'quota',current:'engine/one'};
  const rows=modelLoad(members,[{agentId:'a',running:true},{agentId:'b',running:true}],
    {models:{'engine/one':{turns:8,quotaHits:1},'engine/retired':{turns:10}}});
  assert.deepEqual(rows.map(r=>[r.id,r.active,r.turns]),[
    ['engine/one',1,8],['engine/two',1,0],['engine/retired',0,10]]);
  assert.equal(rows[0].holds[0].agentId,'c');
  assert.equal(rows[0].quotaHits,1);
  assert.equal(rows[1].freshInputTokens,undefined);
});
