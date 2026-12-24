import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelLoad, taskGroups, sectionOf } from '../public/work.js';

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
