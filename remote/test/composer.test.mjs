import test from 'node:test';
import assert from 'node:assert/strict';
import { enterAction } from '../public/composer.js';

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
