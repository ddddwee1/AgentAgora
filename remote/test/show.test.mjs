import { test } from 'vitest';
import assert from 'node:assert/strict';
import { show } from '../public/show.js';

// As much of a document as `show` uses.
class Fake {
  constructor(name, data) {
    Object.assign(this, { nodeName: name.toUpperCase(), nodeType: data === undefined ? 1 : 3, childNodes: [], parentNode: null, map: new Map(), style: {} });
    if (data !== undefined) this.data = data;
  }
  get attributes() { return [...this.map].map(([name, value]) => ({ name, value })); }
  getAttribute(name) { return this.map.get(name) ?? null; }
  hasAttribute(name) { return this.map.has(name); }
  setAttribute(name, value) { this.map.set(name, String(value)); }
  removeAttribute(name) { this.map.delete(name); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
  insertBefore(node, next) {
    assert.ok(!next || next.parentNode === this, 'the reference is a child');
    node.parentNode?.removeChild(node);
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, node);
    node.parentNode = this;
  }
  appendData(more) {
    this.data += more;
    this.grown = (this.grown ?? 0) + 1;
  }
  get text() { return this.data ?? this.childNodes.map((child) => child.text).join(''); }
}
function el(name, { key, ...attributes } = {}, ...children) {
  const node = new Fake(name);
  if (key !== undefined) node.key = key;
  for (const [attribute, value] of Object.entries(attributes)) {
    if (attribute.startsWith('on')) node[attribute] = value;
    else node.setAttribute(attribute, value);
  }
  for (const child of children) node.insertBefore(typeof child === 'string' ? new Fake('#text', child) : child, null);
  return node;
}
const texts = (parent) => parent.childNodes.map((child) => child.text);

test('an update keeps the elements that stay, moves those with a key and drops the rest', () => {
  const box = el('div');
  const row = (key, text = key) => el('button', { key, class: 'row' }, text);
  show(box, ['a', 'b', 'c', 'd'].map((key) => row(key)));
  const [a, b, c, d] = box.childNodes;
  show(box, [row('d'), row('a', 'changed'), row('new'), row('c')]);
  assert.deepEqual(texts(box), ['d', 'changed', 'new', 'c']);
  assert.deepEqual([box.childNodes[0], box.childNodes[1], box.childNodes[3]], [d, a, c]);
  assert.equal(b.parentNode, null);
  show(box, []);
  assert.deepEqual(box.childNodes, []);
});

test('text that grows is added to, so that a selection in it stays, and other text is replaced', () => {
  const box = el('div');
  show(box, [el('p', {}, '正在补')]);
  const [line] = box.childNodes, [words] = line.childNodes;
  show(box, [el('p', {}, '正在补提示')]);
  assert.equal(box.childNodes[0], line);
  assert.equal(line.childNodes[0], words);
  assert.equal(words.data, '正在补提示');
  assert.equal(words.grown, 1);
  show(box, [el('p', {}, '正在补提示')]);
  assert.equal(words.grown, 1, 'the same text is left alone');
  show(box, [el('p', {}, '已完成')]);
  assert.equal(words.data, '已完成');
});

test('attributes and handlers follow the new element, and what the user opened stays open', () => {
  const box = el('div'), calls = [];
  show(box, [el('button', { class: 'old', title: 'x', onclick: () => calls.push('old') }, 'go'), el('details', {}, 'more')]);
  const [button, details] = box.childNodes;
  details.setAttribute('open', '');
  show(box, [el('button', { class: 'old on', 'aria-pressed': 'true', style: 'flex-grow: 2', onclick: () => calls.push('new') }, 'go'), el('details', {}, 'more')]);
  button.onclick();
  assert.deepEqual(calls, ['new']);
  assert.deepEqual([...button.map.keys()].sort(), ['aria-pressed', 'class']);
  assert.equal(button.style.cssText, 'flex-grow: 2', 'the policy of the page allows a style, but no style attribute');
  assert.equal(button.getAttribute('class'), 'old on');
  assert.ok(details.hasAttribute('open'));
  // The page decides how a list starts. Afterwards it is the user's.
  show(box, [el('button', { class: 'old' }, 'go'), el('details', { open: '' }, 'more')]);
  details.removeAttribute('open');
  show(box, [el('button', { class: 'old' }, 'go'), el('details', { open: '' }, 'more')]);
  assert.equal(details.hasAttribute('open'), false);
});

test('elements without a key take over only from their own kind, and never from one that is still needed', () => {
  const box = el('div'), kept = el('div', { class: 'message' }, 'kept');
  show(box, [kept, el('div', { class: 'typing' }, '…')]);
  const typing = box.childNodes[1];
  show(box, [kept, el('div', { class: 'message' }, 'next'), el('div', { class: 'typing' }, '…')]);
  assert.deepEqual(texts(box), ['kept', 'next', '…']);
  assert.equal(box.childNodes[0], kept);
  assert.equal(box.childNodes[2], typing);
  // A row in front of the kept ones leaves: they stay the same elements.
  show(box, [el('div', { class: 'notice' }, 'first'), kept]);
  assert.deepEqual(texts(box), ['first', 'kept']);
  assert.equal(box.childNodes[1], kept);
});

test('one key can name another sort of element later', () => {
  const box = el('div');
  show(box, [el('div', { key: 'older' }, 'loading')]);
  show(box, [el('button', { key: 'older' }, 'more')]);
  assert.deepEqual(box.childNodes.map((node) => node.nodeName + ' ' + node.text), ['BUTTON more']);
});

test('a list to choose from keeps the choice of the new one, although its options move over', () => {
  // Like a real one: it holds no choice of its own, only the options do.
  const choice = (value, ...options) => {
    const node = el('select', {}, ...options.map((name) => el('option', { value: name }, name)));
    let chosen = value;
    Object.defineProperty(node, 'value', {
      get() { return this.childNodes.some((option) => option.getAttribute('value') === chosen) ? chosen : this.childNodes[0]?.getAttribute('value') ?? ''; },
      set(next) { chosen = next; },
    });
    return node;
  };
  const box = el('div');
  show(box, [choice('b', 'a', 'b')]);
  const [list] = box.childNodes;
  show(box, [choice('b', 'a', 'new', 'b')]);
  assert.equal(box.childNodes[0], list);
  assert.equal(list.value, 'b');
  show(box, [choice('new', 'a', 'new', 'b')]);
  assert.equal(list.value, 'new');
});

test('any change of a list ends in exactly that list', () => {
  // The same sequence each time, long enough to meet the odd cases.
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const box = el('div');
  let pool = [];
  for (let round = 0; round < 800; round++) {
    const keys = new Set(), nodes = [];
    for (let i = next(9); i > 0; i--) {
      const key = next(3) ? 'k' + next(8) : undefined;
      if (key !== undefined && keys.has(key)) continue;
      if (key !== undefined) keys.add(key);
      const old = !next(3) && pool.find((node) => node.parentNode === box && !nodes.includes(node) && (node.key === undefined || !keys.has(node.key)));
      if (old && old.key !== undefined) keys.add(old.key);
      nodes.push(old || el(next(4) ? 'div' : 'button', { key, class: 'c' + next(3) }, 't' + next(50)));
    }
    const wanted = nodes.map((node) => [node.nodeName, node.key, node.text].join(' '));
    show(box, nodes);
    assert.deepEqual(box.childNodes.map((node) => [node.nodeName, node.key, node.text].join(' ')), wanted, 'round ' + round);
    pool = [...box.childNodes];
  }
});
