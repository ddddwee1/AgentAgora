import test from 'node:test';
import assert from 'node:assert/strict';
import { lexer } from 'marked';
import { completionNote, createMarkdown } from '../public/markdown.js';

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
