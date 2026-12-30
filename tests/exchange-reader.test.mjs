import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterAll, test } from 'vitest';
import { renderMarkdown, jumpTo, renderDiff, renderEntryTimes } from '../packages/cli/knowledge-ui/reader.js';

const { lexer } = createRequire(new URL('../packages/cli/package.json', import.meta.url))('marked');

// The production renderer accepts tokens and creates DOM nodes, not HTML.
class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; }
  append(...children) {
    for (const child of children) {
      if (child instanceof Node) child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this),1); }
  get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
  set textContent(text) { this.replaceChildren(text); }
  scrollIntoView() { this.scrolled = true; }
  querySelectorAll(tag) {
    return this.children.filter(c=>c instanceof Node).flatMap(c => {
      const match = tag === '[data-anchor]' ? c.dataset.anchor : c.tag === tag;
      return [...(match ? [c] : []), ...c.querySelectorAll(tag)];
    });
  }
}
globalThis.document = {createElement: tag => new Node(tag)};
afterAll(() => { delete globalThis.document; });

test('entry times use local calendar dates, preserve exact instants and distinguish missing edits', () => {
  const createdAt=new Date(2026,0,9,8,5,4).getTime(), editedAt=new Date(2026,1,2,19,1,7).getTime();
  const row=renderEntryTimes({createdAt,editedAt},true);
  assert.deepEqual(row.querySelectorAll('time').map(n=>n.textContent),['2026-01-09 08:05','2026-02-02 19:01']);
  const detail=renderEntryTimes({createdAt,editedAt});
  assert.deepEqual(detail.querySelectorAll('time').map(n=>n.dateTime),[createdAt,editedAt].map(t=>new Date(t).toISOString()));
  assert.match(detail.textContent,/入库时间2026-01-09 08:05:04编辑时间2026-02-02 19:01:07/);
  assert.match(renderEntryTimes({createdAt,editedAt:null}).textContent,/编辑时间未编辑/);
  assert.equal(renderEntryTimes({createdAt:null,editedAt:NaN}).textContent,'入库时间—编辑时间—');
});

test('heading navigation stays inside the current article and supports old references', () => {
  const arrived = [];
  const root = renderMarkdown([
    '<a id="old-target"></a>', '', '## **更新** 说明', '', '## 更新 说明', '',
    '[旧章节](#old-target) [旧链接](agora://project/guide#topic)', '',
    '正文 agora://kb/guide#新章节。', '', '~~~ts', 'agora://kb/code', '~~~',
  ].join('\n'),lexer,uri=>arrived.push(uri));
  assert.equal(jumpTo(root,'#old-target'),true);
  assert.equal(jumpTo(root,encodeURIComponent('更新 说明')),true);
  assert.equal(jumpTo(root,'更新-说明-1'),true);
  assert.equal(jumpTo(root,'missing'),false);
  assert.equal(root.querySelectorAll('h2').every(h=>h.scrolled),true);
  const links=root.querySelectorAll('button').filter(node=>node.className==='md-link');
  assert.equal(links.length,3);
  for (const link of links) link.onclick();
  assert.deepEqual(arrived,['agora://project/guide#topic','agora://kb/guide#新章节']);
});

test('Markdown tables, lists, inline code and explicit line breaks keep their structure', () => {
  const root=renderMarkdown('> Quote  \n> Next\n\n3. **Step**\n\n| Name | Value |\n| --- | ---: |\n| x<br>y | `a+b` |',lexer);
  assert.equal(root.querySelectorAll('br').length,2);
  assert.equal(root.querySelectorAll('ol')[0].start,3);
  assert.equal(root.querySelectorAll('strong')[0].textContent,'Step');
  assert.equal(root.querySelectorAll('td')[1].className,'right');
  assert.equal(root.querySelectorAll('code')[0].textContent,'a+b');
});

test('article HTML and images remain inert and only explicit web links navigate off site', () => {
  const root=renderMarkdown([
    '<script>console.log("text")</script>', '', '<img src="example.png">', '',
    '[example](https://example.org/) [unknown](file:///tmp/a) ![logo](https://example.org/one.png)',
  ].join('\n'),lexer);
  assert.equal(root.querySelectorAll('script').length,0);
  assert.equal(root.querySelectorAll('img').length,0);
  const links=root.querySelectorAll('a');
  assert.equal(links.length,1);
  assert.equal(links[0].rel,'noopener noreferrer');
  assert.match(root.textContent,/logo/);
});

test('line comparison keeps context separate from changes and treats CRLF as LF', () => {
  assert.equal(renderDiff('same\r\n','same\n').textContent,'两版正文相同');
  const view=renderDiff('before\nstay\nremove\nlast','after\nstay\nlast\nadded');
  assert.match(view.textContent,/新增 2 行　删除 2 行/);
  assert.deepEqual(view.querySelectorAll('pre').map(n=>n.textContent),
    ['− before','+ after','  stay','− remove','  last','+ added']);
  assert.match(renderDiff(null,'a\nb').textContent,/新增 2 行　删除 0 行/);
});

test('large documents keep repeated text out of the diff and page many separate edits', () => {
  const repeated='a\n'.repeat(65530);
  assert.match(renderDiff('X\n'+repeated+'tail','Y\n'+repeated+'tail').textContent,/新增 1 行　删除 1 行/);
  const edits=Array.from({length:240},(_,i)=>'item '+i+'\nend '+i).join('\n');
  const view=renderDiff(edits,edits.replaceAll('item ','new '));
  assert.match(view.textContent,/新增 240 行　删除 240 行/);
  const load=()=>view.querySelectorAll('button')[0];
  assert.doesNotMatch(view.textContent,/new 239/);
  load().onclick();
  load().onclick();
  assert.equal(load(),undefined);
  assert.match(view.textContent,/new 239/);
});
