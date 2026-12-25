import test from 'node:test';
import assert from 'node:assert/strict';
import { bindEditor, enterAction, chatDestination, tidy } from '../public/composer.js';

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
