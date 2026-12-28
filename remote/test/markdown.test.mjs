import { test } from 'vitest';
import assert from 'node:assert/strict';
import { lexer } from 'marked';
import { changeSet, changesView, completionNote, createMarkdown } from '../public/markdown.js';

function el(tag, cls, ...children) {
  return {
    tag, cls, children,
    append(...items) { children.push(...items); },
    get text() { return children.map(c => typeof c === 'string' ? c : c.text).join(''); },
  };
}
const markdown = createMarkdown(lexer, el);
function find(node, tag) {
  if (typeof node === 'string') return [];
  return [...(node.tag === tag ? [node] : []), ...node.children.flatMap(c => find(c, tag))];
}

test('formats Markdown, keeping list structure, headings, explicit breaks and table alignment', () => {
  const node = markdown([
    '## **发布** 计划', '', '> 第一行', '> 下一行', '', '3. *测试*', '   - [x] 执行',
    '', '| 类型 | 结果 |', '|:--|--:|', '| TUI | ~~待测~~ 通过 |',
  ].join('\n'));
  assert.equal(find(node, 'h2')[0].text, '发布 计划');
  assert.equal(find(node, 'strong')[0].text, '发布');
  assert.equal(find(find(node, 'blockquote')[0], 'br').length, 1);
  assert.equal(find(node, 'ol')[0].start, 3);
  assert.equal(find(node, 'li')[1].text, '☑ 执行');
  assert.equal(find(node, 'em')[0].text, '测试');
  assert.equal(find(node, 'th').length, 2);
  assert.equal(find(node, 'td')[1].cls, 'right');
  assert.equal(find(node, 'del')[0].text, '待测');
});

test('shows unfinished code fences literally while streaming and offers a copy button', () => {
  const text = '  **code** <b>plain text</b>\n    2 + 3';
  const node = markdown('~~~ts\n' + text);
  assert.equal(find(node, 'code')[0].text, text);
  assert.equal(find(node, 'button')[0].text, '复制');
  assert.equal(find(node, 'strong').length, 0);
});

test('HTML is text, images never load automatically and links require HTTP(S)', () => {
  const node = markdown([
    '<b>原文</b>', '', '[本机](file:///tmp/sample) [站点](https://example.test/docs)',
    '', '![说明](https://example.test/diagram.svg)',
  ].join('\n'));
  assert.ok(node.text.includes('<b>原文</b>'));
  assert.equal(find(node, 'b').length, 0);
  assert.equal(find(node, 'img').length, 0);
  const links = find(node, 'a');
  assert.deepEqual(links.map(l => l.href), ['https://example.test/docs', 'https://example.test/diagram.svg']);
  assert.ok(links.every(l => l.rel === 'noopener noreferrer'));
});

test('only completed reports fold optional technical notes, leaving the decision visible', () => {
  const s = '建议先发布。\n\n## 需要你决定\n\n是否共享？\n\n## 技术细节\n\n仓库配置';
  const view = markdown(s, true);
  assert.match(find(view,'section')[0].text, /是否共享/);
  assert.equal(find(view,'summary')[0].text,'技术细节');
  assert.match(find(view,'details')[0].text, /仓库配置/);
  assert.equal(find(markdown(s),'details').length,0);
  assert.equal(find(markdown('~~~md\n## 技术细节\n~~~',true),'details').length,0);
  assert.equal(find(markdown(s+'\n\n## 风险\n\n不能遗漏',true),'details').length,0);
  const long = markdown('建议先试用。\n\n## 需要你决定\n\n重要风险。'+'说明'.repeat(900), true);
  assert.equal(find(long, 'details').length, 0);
  assert.equal(find(markdown(s.replace('需要你决定','不需要你决定'),true),'section').length, 0);
});
test('late decision headings offer a marked excerpt and the original reply', () => {
  const text='背景'.repeat(900)+'\n\n### 二、仍需你拍板的取舍\n\n选择发布版。\n\n### 三、测试\n\n补充材料';
  const view=markdown(text,true);
  const focus=find(view,'section')[0];
  assert.match(focus.text,/选择发布版/);
  assert.doesNotMatch(focus.text,/背景|补充材料/);
  assert.equal(find(view,'summary')[0].text,'查看完整方案');
  assert.match(find(view,'details')[0].text,/背景.*选择发布版.*补充材料/s);
  assert.equal(find(view,'button').length,0);
});

test('task receipts start collapsed on every screen, preserve literal details and distinguish outcomes', () => {
  for (const [marker,label] of [['DONE','已交付'],['DONE','失败 · 1 项中止待补交'],['NOTE','失败'],
      ['DONE','等待处理 · 待答复'],['DONE','部分完成'],['NOTE','已取消']]) {
    const text = label+' · wave-demo-123\n<script>example</script>\n'+'明'.repeat(2000);
    const line = '['+marker+'] '+text;
    const node = completionNote(line,el);
    assert.equal(node.tag, 'details');
    assert.ok(!node.open);
    assert.equal(node.replySource, line);
    assert.equal(find(node,'summary')[0].text, label+' · 执行详情');
    assert.equal(find(node,'div')[0].text, text);
    assert.equal(find(node,'script').length, 0);
  }
  assert.equal(completionNote('[DONE] 已交付 · wave-short',el).tag, 'details');
  for (const note of ['失败 · 无法启动服务','审批未生效','普通通知\n失败 · wave-other'])
    assert.equal(completionNote('[NOTE] '+note,el).tag, 'div');
});

const report = `web · feature/x
 M "src/a b.ts"
A  src/new.ts
R  src/old.ts -> src/moved.ts
?? notes/
 M logo.png
diff --git a/src/a b.ts b/src/a b.ts
index 1..2 100644
--- a/src/a b.ts
+++ b/src/a b.ts
@@ -1,3 +1,3 @@
 same
--- a removed line that looks like a header
+++ an added one
diff --git a/logo.png b/logo.png
index 3..4 100644
Binary files a/logo.png and b/logo.png differ
…（其余 3 个文件未列出）`;

test('a report of changes becomes files with their marks and counts', () => {
  const { head, files, notes } = changeSet(report);
  assert.equal(head, 'web · feature/x');
  assert.deepEqual(files.map(({ path, mark, added, removed, binary }) => [path, mark, added, removed, !!binary]), [
    ['src/a b.ts', 'M', 1, 1, false], ['src/new.ts', 'A', 0, 0, false], ['src/moved.ts', 'R', 0, 0, false], ['notes/', '?', 0, 0, false], ['logo.png', 'M', 0, 0, true]]);
  assert.deepEqual(notes, ['…（其余 3 个文件未列出）']);
  assert.deepEqual(changeSet('web · main\n工作区干净').files, []);
  // Quoted, renamed, in another language, below a folder with a space, and with the letters that some settings use.
  const names = ['"a/quo\\"te.txt" "b/quo\\"te.txt"', 'a/old name.ts b/moved.ts', 'a/说明.md b/说明.md', 'a/my b/x.ts b/my b/x.ts', 'c/src/a.ts w/src/a.ts', 'src/z.ts src/z.ts'];
  const odd = changeSet('web · main\n M "quo\\"te.txt"\nR  "old name.ts" -> moved.ts\n M 说明.md\n M "my b/x.ts"\n M src/a.ts\n M src/z.ts\n' +
    names.map((name) => 'diff --git ' + name + '\n@@ -1 +1 @@\n-a\n+b').join('\n'));
  assert.deepEqual(odd.files.map(({ path, added, removed }) => [path, added, removed]),
    ['quo"te.txt', 'moved.ts', '说明.md', 'my b/x.ts', 'src/a.ts', 'src/z.ts'].map((path) => [path, 1, 1]));
  for (const text of ['补充指令已送达', '已完成 · 3 项', 'web · main\n说明文字', '失败 · wave-1\ntask-1 · core/store\n  模型中断'])
    assert.equal(changeSet(text), undefined, text);
});

test('no text that a member writes keeps a report of changes from being read', () => {
  // A reply under way can stop anywhere, also in the middle of a header.
  assert.deepEqual(changeSet('a · b\n M x\ndiff --git x').files.map(({ path }) => path), ['x']);
  let seed = 11;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 3000; round++) {
    const from = next(report.length), to = from + next(40);
    const text = next(2) ? report.slice(0, from) : report.slice(0, from) + '"\\/ ab\n@+-'.repeat(next(3)).slice(next(9)) + report.slice(to);
    const found = changeSet(text);
    for (const file of found?.files ?? []) assert.equal(typeof file.path, 'string');
  }
});

test('a diff is built when its file is opened, once, and text in it stays text', () => {
  // The page leaves out what a file does not have, such as lines removed.
  const view = changesView(report, (tag, cls, ...children) => el(tag, cls, ...children.filter(Boolean)));
  assert.equal(find(view, 'details').length, 1, 'only a file with a diff opens');
  const [file] = find(view, 'details'), pre = file.children[1];
  assert.equal(pre.children.length, 0);
  Object.assign(file, { open: true, lastChild: Object.assign(pre, { childNodes: pre.children }) });
  file.ontoggle({ currentTarget: file });
  file.ontoggle({ currentTarget: file });
  assert.deepEqual(pre.children.map(({ cls, text }) => [cls, text]), [
    ['hunk', '@@ -1,3 +1,3 @@'], ['same', ' same'], ['removed', '--- a removed line that looks like a header'], ['added', '+++ an added one']]);
  assert.equal(changesView('补充指令已送达', el), undefined);
});

test('a long note scrolls in a box of its own, a short one stands as it is', () => {
  assert.equal(completionNote('[NOTE] 补充指令已送达', el).cls, 'literal');
  assert.equal(completionNote('[NOTE] ' + 'x\n'.repeat(20), el).cls, 'literal long');
  assert.equal(completionNote('[NOTE] ' + 'x'.repeat(1600), el).cls, 'literal long');
});
