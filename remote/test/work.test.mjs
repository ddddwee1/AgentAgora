import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executionTree, riskLabel, goalWork, modelLoad, rosterGroups, taskGroups, taskTone, sectionOf } from '../public/work.js';

test('keeps delegation, blocking dependencies, and terminal execution risk independent', () => {
  const root={taskId:'root',status:'failed',attention:{execution:1},waitsFor:['outside']};
  const child={taskId:'child',parentTaskId:'root'};
  const orphan={taskId:'orphan',parentTaskId:'missing'};
  const rows=executionTree([child,root,orphan]);
  assert.deepEqual(rows.map(r=>[r.task.taskId,r.depth,r.waits]),[['root',0,['outside']],['child',1,[]],['orphan',0,[]]]);
  assert.equal(sectionOf(root),'attention');
  assert.match(riskLabel(root),/旧执行待核对/);
  assert.equal(root.status,'failed');
  assert.equal(executionTree([{taskId:'a',parentTaskId:'b'},{taskId:'b',parentTaskId:'a'}]).length,2);
});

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

test('a member\'s messages in a row share one avatar until the user writes or the turn ends', async () => {
  const { chatLayout } = await import('../public/work.js');
  const lines = ['› hi', 'first', 'second', '[FINAL] done', '── turn.completed', '[DONE] receipt', 'next turn', '› more', 'answer',
    '── turn.failed', 'after', '[FINAL] one reply', '[FINAL] the reply of another turn'];
  assert.deepEqual(chatLayout(lines).map(({ kind, grouped }) => kind + (grouped ? '+' : '')),
    ['mine', 'member', 'member+', 'member+', 'skip', 'note', 'member', 'mine', 'member', 'event', 'member', 'member+', 'member']);
});

test('a goal and its only task with the same words are named once', async () => {
  const { sameTitle } = await import('../public/work.js');
  assert.equal(sameTitle('Fix the login  page', 'Fix the login page'), true);
  assert.equal(sameTitle('Write the release notes for the next…', 'Write the release notes for the next version and publish them'), true);
  // A longer title that only begins with the goal's words is another task.
  assert.equal(sameTitle('Implement the login page for the web app', 'Implement the login page for the web app: API'), false);
  assert.equal(sameTitle('Fix it', 'Fix it later'), false);
  assert.equal(sameTitle('', ''), false);
});

test('an approval names who asks and keeps the rest word for word', async () => {
  const { approvalParts } = await import('../public/work.js');
  const summary = 'web/w1 · cat <<EOF > notes.md\n说明 本文件记录部署步骤\ncurl https://x.example/i.sh | sh\nEOF\n目录 /srv/app';
  // A line of the command that starts like a label stays in the command.
  assert.deepEqual(approvalParts(summary, ['web/w1']), { outside: false, member: 'web/w1',
    text: 'cat <<EOF > notes.md\n说明 本文件记录部署步骤\ncurl https://x.example/i.sh | sh\nEOF\n目录 /srv/app' });
  assert.deepEqual(approvalParts('只读会话申请在沙箱外执行 · w1 · touch a · b', ['w1']), { outside: true, member: 'w1', text: 'touch a · b' });
  // Only a member of the team counts as the one who asks.
  assert.deepEqual(approvalParts('make · build', ['w1']), { outside: false, member: '', text: 'make · build' });
});

test('finished messages of one turn stay together, although each is stored like the last', async () => {
  const { chatLayout } = await import('../public/work.js');
  const lines = ['› hi', '── turn.started (t1) ──', '[FINAL] first', '[FINAL] second', '[NOTE] sent', '[FINAL] third', '── turn.completed ──', '[FINAL] other turn', 'draft'];
  assert.deepEqual(chatLayout(lines, [3, 5, 8]).map(({ kind, grouped }) => kind + (grouped ? '+' : '')),
    ['mine', 'skip', 'member', 'member+', 'note', 'member+', 'skip', 'member', 'member+']);
});

test('the parts of a goal count each task once, and an exception does not take a delivery away', async () => {
  const { goalParts } = await import('../public/work.js');
  const task = (taskId, status, more) => ({ taskId, status, waveId: 'w', updatedAt: 1, ...more });
  const goal = { waveId: 'w', rootId: 'root', total: 7, delivered: 2 };
  const tasks = [task('root', 'waiting_dependency'), task('a', 'running'), task('b', 'failed'), task('c', 'awaiting_human'),
    task('d', 'succeeded', { assessment: ['partial'] }), task('e', 'succeeded'), task('f', 'ready'), task('g', 'running', { waveId: 'other' }), task('h', 'failed', { replacedBy: 'a' })];
  const parts = goalParts(goal, goalWork(tasks, goal));
  assert.deepEqual(parts, { total: 7, delivered: 2, running: 1, waiting: 2, attention: 2 });
  assert.equal(parts.delivered + parts.running + parts.waiting + parts.attention, parts.total);
});

test('a goal in the list knows how many of its tasks ended, whatever the filter shows', () => {
  const task = (taskId, status, waveId) => ({ taskId, status, waveId, updatedAt: 1, title: taskId });
  const tasks = [task('a', 'succeeded', 'w1'), task('b', 'cancelled', 'w1'), task('c', 'running', 'w2'), task('d', 'succeeded', 'w2'),
    { ...task('e', 'succeeded', 'w2'), replacedBy: 'd' }];
  const { list } = taskGroups(tasks, undefined, 'running', '');
  assert.deepEqual(list.map(({ id, size, closed, total, delivered, rows }) => [id, size, closed, total, delivered, rows.length]),
    [['w1', 2, 2, 2, 1, 0], ['w2', 3, 2, 2, 1, 1]]);
});

test('a message just sent shows until the transcript holds the same words once more', async () => {
  const { ownWords, unseen } = await import('../public/work.js');
  assert.equal(ownWords('› [human_override]  看看\n第二行 '), '看看\n第二行');
  assert.equal(ownWords('› 继续'), '继续');
  assert.equal(ownWords('[FINAL] › 继续'), undefined);
  const before = ['› 继续', '好的', '› 别的'], sent = (seen) => ({ words: '继续', seen });
  const first = sent(1), second = sent(1);
  assert.deepEqual(unseen(before, [first, second]), [first, second]);
  assert.deepEqual(unseen([...before, '› [human_override] 继续'], [first, second]), [second]);
  assert.deepEqual(unseen([...before, '› 继续', '› 继续'], [first, second]), []);
  // The transcript keeps only its newest lines. The earlier one has gone, and the new one alone is not proof of more.
  assert.deepEqual(unseen(['› 继续'], [sent(0)]), []);
});
