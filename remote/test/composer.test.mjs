import test from 'node:test';
import assert from 'node:assert/strict';
import { bindEditor, enterAction } from '../public/composer.js';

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
