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

it('accepts a separate final token after prose, including a split assessment',()=>{
  const body='已完成本地状态复核，未重复执行写操作。]]';
  for (const [suffix,assessment] of [
    [marker,undefined],
    [marker.slice(0,-2)+'|passed]]',['passed']],
    [marker+'|failed,unverified',['failed','unverified']],
  ] as const) {
    const raw=body+'  \t'+suffix+'\r\n\n';
    const report=parseReport(raw,taskId);
    expect(report).toMatchObject({text:body,confirmed:true});
    expect(report.assessment).toEqual(assessment);
    const stream=new ReportDeltas(taskId);
    expect([...raw].map(c=>stream.push(c)).join('').trimEnd()).toBe(body);
    for (let i=0;i<=raw.length;i++) {
      const deltas=new ReportDeltas(taskId);
      expect((deltas.push(raw.slice(0,i))+deltas.push(raw.slice(i))).trimEnd()).toBe(body);
    }
  }
  const local=body+' '+marker+'|local_passed';
  expect(parseReport(local,taskId,true))
    .toMatchObject({text:body,confirmed:true,localPassed:true,assessment:['unverified']});
  const review=new ReportDeltas(taskId,true);
  expect([...local].map(c=>review.push(c)).join('').trimEnd()).toBe(body);
  expect(new ReportDeltas(taskId).push('~~ '+marker).trimEnd()).toBe('~~');
});

it.each(['。','！','？','.','!','?'])('recognizes a marker immediately after %s even across chunks', end=>{
  const body='已完成本地检查，仍缺设备验证'+end;
  const raw=body+marker.replace(']]','|unverified]]')+'\r\n';
  expect(parseReport(raw,taskId)).toEqual({text:body,confirmed:true,assessment:['unverified'],localPassed:false});
  for (let i=0;i<=raw.length;i++) {
    const stream=new ReportDeltas(taskId);
    expect(stream.push(raw.slice(0,i))+stream.push(raw.slice(i))).toBe(body);
  }
  const stream=new ReportDeltas(taskId);
  expect([...raw].map(c=>stream.push(c)).join('')).toBe(body);
});

it('keeps examples and invalid inline markers visible even across chunks',()=>{
  for (const raw of [
    '示例。'+completionLine('other'), '示例。'+marker+'还在继续', '示例。'+marker+'|unknown',
    '~~~\n示例。'+marker, '文本'+marker, '示例。['+marker,
    'text'+marker, 'text '+marker+' and more', 'text '+marker+'\r\n\nnext',
    'text '+completionLine('other'), 'text '+marker+'|unknown', 'text '+marker+'|local_passed',
    'text\n    '+marker, '   ```md\ntext '+marker, '~~~\ntext '+marker+'\n~~~',
  ]) {
    expect(parseReport(raw,taskId)).toEqual({text:raw,confirmed:false});
    const stream=new ReportDeltas(taskId);
    expect([...raw].map(c=>stream.push(c)).join('')).toBe(raw);
  }
  for (const raw of [marker,'   '+marker,' \r\n'+marker,lesson+' '+marker])
    expect(parseReport(raw,taskId).confirmed).toBe(false);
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
