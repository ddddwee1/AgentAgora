import { expect, it } from 'vitest';
import { completionLine, parseReport, ReportDeltas } from '../report-protocol.js';
import { clippedReply } from '../store/records.js';
import { makeGitWorkspace } from './reliability-fixtures.js';

const taskId = 'task-test';
const marker = completionLine(taskId);
// Reports of earlier releases can hold lines like this one.
const lesson = '[[agora:lesson]] {"claim":"test","scope":"workspace"}';

it('requires actual body text and a validated final marker for this task',()=>{
  for (const raw of [
    lesson+'\n'+marker+'|passed', 'text\n'+completionLine('other')+'|passed',
    'text\n'+marker+'|unknown', 'text\n'+marker+'|local_passed', 'text\n'+marker+'|passed,',
    'text\n'+marker+'|passed\nmore', 'text\n'+marker+'\n'+lesson, '~~~\ntext\n'+marker,
  ]) {
    const report = parseReport(raw,taskId);
    expect(report.confirmed).toBe(false);
    expect(report.assessment).toBeUndefined();
  }
  expect(parseReport('text\r\n'+lesson+'\r\n'+marker+'|failed,unverified\r\n',taskId))
    .toMatchObject({text:'text',confirmed:true,assessment:['failed','unverified']});
  expect(parseReport('text\n'+marker+'|local_passed',taskId,true))
    .toMatchObject({confirmed:true,localPassed:true,assessment:['unverified']});
});

it('preserves prose and fenced examples, filtering split markers at every chunk boundary',()=>{
  const body = ['关于 '+marker+' 的用法','~~~json',marker,'~~~','```',marker,'```','    '+marker,'已完成'].join('\n');
  const raw = body+'\n'+marker+'|passed';
  expect(parseReport(raw,taskId)).toMatchObject({text:body,confirmed:true});
  expect(parseReport([body,lesson,'  '+lesson,marker].join('\n'),taskId)).toMatchObject({text:body,confirmed:true});
  const stream = new ReportDeltas(taskId);
  expect([...raw].map(c=>stream.push(c)).join('').trimEnd()).toBe(body);
  for (let i=0;i<=raw.length;i++) {
    const deltas = new ReportDeltas(taskId);
    expect((deltas.push(raw.slice(0,i))+deltas.push(raw.slice(i))).trimEnd()).toBe(body);
  }
});

it('cleans legacy events, summaries and clipped reports on read, leaving user messages and notes intact',async()=>{
  const env = makeGitWorkspace();
  const store = env.org.store;
  const {waveId} = store.createWave({goal:'legacy'});
  store.createTask({taskId,waveId,projectId:'main',title:'report',assignee:'chief',acceptanceCriteria:'done'});
  const {attemptId,turnId} = store.createAttempt({taskId,taskRevision:1,executorAgentId:'chief',turnId:'turn-old'});
  const context = {taskId,attemptId,turnId,agentId:'chief'};
  const raw = 'report\n'+lesson+'\n'+marker+'|passed';
  store.appendEvent('channel.message',{body:lesson,fromActor:'user:cli',toActor:'agent:chief'});
  store.appendEvent('turn.message_final',{...context,text:raw});
  store.appendEvent('turn.terminal',{...context,finalText:raw});
  const artifact = store.createArtifact({taskId,attemptId,kind:'report',versionRef:'reply-1',
    evidence:'report\n'+lesson.slice(0,-8)+clippedReply+'\n检查记录 ok'});
  store.markArtifactDelivered(artifact.artifactId);
  store.updateAttemptStatus(attemptId,'succeeded');
  store.updateTask(taskId,{status:'succeeded'});

  const org = await env.restart();
  const {events} = org.store.listEventsPage(0,org.store.getLatestWorkspaceSeq());
  expect(events.find(e=>e.eventType==='channel.message')?.payload.body).toBe(lesson);
  expect(events.find(e=>e.eventType==='turn.message_final')?.payload.text).toBe('report');
  expect(events.find(e=>e.eventType==='turn.terminal')?.payload.finalText).toBe('report');
  const snapshot = org.buildWorkspaceSnapshot();
  expect(snapshot.recentTurnOutputs).toMatchObject([{text:'report'}]);
  expect(snapshot.tasks[0]?.summary).toBe('report'+clippedReply+'\n检查记录 ok');
  expect(snapshot.artifacts[0]?.evidence).toBe('report'+clippedReply+'\n检查记录 ok');
  expect(org.store.readEvidence(org.store.getArtifact(artifact.artifactId)!)).toBe('report\n检查记录 ok');
});
