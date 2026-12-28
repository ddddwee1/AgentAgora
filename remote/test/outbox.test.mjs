import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createOutbox, setLoginScope } from '../public/outbox.js';

const MINUTE = 60_000;
function storage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key), values };
}
const request = (id, extra = {}, body = {}) => ({ id, host: 'h1', workspace: 'w', args: ['auto', id], body: { id, args: ['auto', id], ...body }, ...extra });
const ids = (list) => list.map((entry) => entry.id);

test('a new share of a reset workspace replays no commands or approvals from its former share', () => {
  const tab=storage(), original=createOutbox(tab);
  original.add(request('former'));
  original.add(request('approval', {}, {approvalId:'old-decision'}));
  const next=createOutbox(tab);
  assert.deepEqual(next.due('replacement'), []);
  assert.deepEqual(ids(next.held('replacement','w')), ['former']);
});

test('a sent message survives a reload until the computer has it, and goes out again only to its own session', () => {
  let time = 0;
  const store = storage(), open = () => createOutbox(store, () => time);
  let box = open();
  box.add(request('a'));
  box.add(request('b', { host: 'h2' }));
  box.add(request('c', {}, { approvalId: 'apr' }));
  box = open();
  assert.deepEqual(ids(box.due('h1')), ['a', 'c']);
  // The terminal was started again. Its session has another id, so the user decides.
  assert.deepEqual(ids(box.held('h3', 'w')), ['a', 'b']);
  assert.deepEqual(box.held('h3', 'other'), []);
  assert.equal(box.remove('a').id, 'a');
  assert.equal(box.has('a'), false);
  assert.equal(box.remove('a'), undefined);

  // Nothing old runs by itself. An approval has expired by then and is not offered.
  time = 11 * MINUTE;
  assert.deepEqual(box.due('h2'), []);
  assert.deepEqual(ids(box.held('h2', 'w')), ['b']);
  assert.deepEqual(ids(box.held('h1', 'w')), ['b']);
  // Sending it again starts a new period.
  box.add(request('b', { host: 'h2' }));
  assert.deepEqual(ids(box.due('h2')), ['b']);
  // What the computer refused stays with the user, however new it is.
  box.add(request('d', { refused: '没有该成员' }));
  assert.deepEqual(box.due('h1'), []);
  assert.deepEqual(ids(box.held('h1', 'w')), ['b', 'd']);
  // Something for another workspace is not forgotten while this one is open.
  box.add(request('e', { host: 'h9', workspace: 'other' }));
  assert.deepEqual(ids(box.elsewhere('w')), ['e']);
  assert.deepEqual(ids(box.elsewhere('other')), ['b', 'd']);
  box.clear();
  assert.equal(store.values.size, 0);
});

test('damaged, foreign or refused storage never stops the page', () => {
  const store = storage();
  for (const text of ['{', '{"a":1}', '[null,{"id":1},{"id":"x"},{"id":"x","body":{"id":"y"}}]', 'null']) {
    store.setItem('agora.outbox', text);
    assert.deepEqual(createOutbox(store).due('h1'), []);
  }
  const fail = () => { throw new Error('denied'); };
  const box = createOutbox({ getItem: fail, setItem: fail, removeItem: fail });
  box.add(request('a'));
  assert.deepEqual(ids(box.due('h1')), ['a']);
  for (let i = 0; i < 40; i++) box.add(request('n' + i));
  assert.equal(box.due('h1').length, 30);
  box.clear();
  assert.equal(box.has('n39'), false);
});

test('a login change discards previous drafts, receipts and pending approvals before hydration', () => {
  const tab = storage();
  const seed = () => {
    createOutbox(tab).add(request('queued', {}, { approvalId: 'a' }));
    tab.setItem('agora.view', 'draft');
    tab.setItem('agora.session', 'h1');
  };
  seed();
  setLoginScope(tab, 'one');
  assert.deepEqual([...tab.values.keys()], ['agora.scope']);
  seed();
  setLoginScope(tab, 'one');
  assert.equal(createOutbox(tab).due('h1').length, 1);
  setLoginScope(tab, 'two');
  assert.equal(createOutbox(tab).due('h1').length, 0);
  assert.deepEqual([...tab.values.keys()], ['agora.scope']);
  seed();
  setLoginScope(tab);
  assert.equal(tab.values.size, 0);
});
