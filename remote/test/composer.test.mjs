import test from 'node:test';
import assert from 'node:assert/strict';
import { bindEditor, chatDestination, completing, enterAction, onlyReads, search, tidy } from '../public/composer.js';

test('chat follows the selected member or explicit mention, preserving multiline text and commands', () => {
  const agents = ['chief','ui/alice','ui/pm','api/pm'].map(agentId=>({agentId,active:true,running:agentId==='chief'}));
  const send=(text,mode='auto')=>chatDestination(agents,'ui/alice',mode,text);
  assert.deepEqual(send('检查\n计划'),{target:'ui/alice',running:false,body:'@ui/alice 检查\n计划'});
  assert.deepEqual(send('@chief 改计划'),{target:'chief',running:true,body:'@chief 改计划'});
  assert.equal(chatDestination(agents,'chief','auto','@alice 请回复').target,'ui/alice');
  assert.equal(send('@pm 有歧义').body,'@pm 有歧义');
  assert.equal(send('/status').body,'/status');
  assert.equal(send('仅查询','inspect').body,'@ui/alice 仅查询');
  assert.equal(send('留到下轮','message').body,'留到下轮');
  assert.equal(send('配置','setup').target,'chief');
  // Pasted code keeps the indentation of its first line.
  assert.equal(tidy('\n  \n    if a:\n        b\n\n'),'    if a:\n        b');
  assert.equal(chatDestination(agents,'chief','auto','    if a:\n        b').body,'    if a:\n        b');
  assert.equal(tidy('  one line '),'one line');
  assert.equal(tidy(' /status\n'),'/status');
});

test('Enter inserts a newline on phones and during composition, and sends on desktop', () => {
  const enter = { key: 'Enter' };
  for (const narrow of [false, true]) {
    for (const coarse of [false, true]) {
      assert.equal(enterAction(enter, narrow, coarse), !narrow && !coarse ? 'send' : 'newline');
      assert.equal(enterAction({ ...enter, shiftKey: true }, narrow, coarse), 'newline');
      for (const change of [{ key: 'Space' }, { keyCode: 229 }, { isComposing: true }])
        assert.equal(enterAction({ ...enter, ...change }, narrow, coarse), undefined);
    }
  }
});

test('native keyboard editing survives the document listener and touch never submits', () => {
  const field = new EventTarget();
  field.ownerDocument = new EventTarget();
  let sent = 0, closed = 0, touch = true;
  bindEditor(field, () => sent++, () => closed++, () => touch);
  const key = (key, more = {}) => {
    const e = Object.assign(new Event('keydown', { cancelable: true }), { key, ...more });
    field.dispatchEvent(e);
    field.ownerDocument.dispatchEvent(e);
    return e.defaultPrevented;
  };
  for (const k of ['Backspace', 'Delete', 'Process', 'Enter', 'a', 'ArrowLeft']) assert.equal(key(k), false);
  assert.equal(sent, 0);
  touch = false;
  field.dispatchEvent(new Event('compositionstart'));
  assert.equal(key('Enter'), false);
  field.dispatchEvent(new Event('compositionend'));
  assert.equal(key('Enter', { shiftKey: true }), false);
  assert.equal(key('Backspace'), false);
  assert.equal(key('Enter'), true);
  assert.equal(key('Escape'), false);
  assert.equal(sent, 1);
  assert.equal(closed, 1);
});

test('a leading @ or / asks for a completion, up to the caret and nowhere else', () => {
  const at = (text, caret = text.length) => completing(text, caret);
  assert.deepEqual(at('@'), { kind: 'member', query: '', from: 0 });
  assert.deepEqual(at('  @core/p'), { kind: 'member', query: 'core/p', from: 2 });
  assert.deepEqual(at('@core/pm 请看', 8), { kind: 'member', query: 'core/pm', from: 0 });
  assert.deepEqual(at('/status\n下一行', 7), { kind: 'command', query: 'status', from: 0 });
  assert.deepEqual(at('/model li'), { kind: 'command', query: 'model li', from: 0 });
  for (const text of ['', '你好', '@core/pm ', '请 @core', 'a/b', '/status\n下一行']) assert.equal(at(text), undefined, text);
  // Whoever is inside a word, or before the rest of a command, corrects it. Nothing takes the place of what is there.
  for (const [text, caret] of [['@core/pm 请看', 5], ['@core/pm', 1], ['/model list', 6], ['/model list', 3]]) assert.equal(at(text, caret), undefined, text + ' at ' + caret);
});

test('a search needs every word, and puts the closest name first', () => {
  const entries = [
    { title: '列出所有模型', sub: '/model list' }, { title: '项目资料', sub: '/library list --project core' },
    { title: 'core/pm', sub: '空闲 · GPT-6.2 Sol' }, { title: 'web/core-helper', sub: '执行中' }, { title: '读取历史', keys: 'history' },
  ];
  const found = (query) => search(entries, query).map((entry) => entry.title);
  assert.deepEqual(found(''), entries.map((entry) => entry.title));
  assert.deepEqual(found('core'), ['core/pm', 'web/core-helper', '项目资料']);
  assert.deepEqual(found('LI'), ['项目资料', '列出所有模型'], 'a command that starts so comes before one that holds it');
  assert.deepEqual(found('list project'), ['项目资料']);
  assert.deepEqual(found('history'), ['读取历史']);
  assert.deepEqual(found('没有'), []);
});

test('only commands that change nothing run without a question', () => {
  const free = (line) => onlyReads(line.split(' '));
  for (const line of ['status', 'help', 'changes --project web', 'model list', 'worktree list', 'kb search 消息', 'kb show id', 'library sources', 'library search 优惠券', 'task report task-1'])
    assert.ok(free(line), line);
  for (const line of ['', 'auto 修复', 'model set core/pm gpt', 'model', 'worktree clean', 'kb edit', 'kb push', 'kb admin purge', 'library publish x', 'task retry task-1', 'project pause web',
    'upgrade', 'setup', 'status --wave wave-1', 'approve a1', 'answer q1 yes'])
    assert.equal(free(line), false, line);
});
