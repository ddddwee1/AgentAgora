'use strict';
const $ = id => document.getElementById(id);
const node = (tag, text = '', className = '') => {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
};
const box = (...children) => {
  const panel = node('section', '', 'panel');
  panel.append(...children);
  return panel;
};
const actions = (...children) => {
  const line = node('div', '', 'actions');
  line.append(...children);
  return line;
};
const button = (title, handler, cls = '') => {
  const btn = node('button', title, cls);
  btn.onclick = () => run(handler);
  return btn;
};
const note = (message = '', error = false) => {
  $('notice').hidden = !message;
  $('notice').className = error ? 'error' : '';
  $('notice').textContent = message;
};
const modes = {self:'管理员自审',direct:'管理员直接准入',review:'独立审核'};
const states = {pending:'待审核', approved:'已发布', rejected:'已驳回', withdrawn:'已撤回'};
const date = stamp => new Date(stamp).toLocaleString('zh-CN', {hour12:false});
let key, profile, view = 'pending', busy = false;
async function run(task) {
  if (busy) return;
  busy = true;
  note();
  try { await task(); }
  catch (error) { note(error.message, true); }
  finally { busy = false; }
}
async function api(path, payload) {
  const response = await fetch('/v1/libraries/' + key.sourceId + '/' + path, {
    method:payload ? 'POST' : 'GET',
    headers:{Authorization:'Bearer ' + key.token, 'Content-Type':'application/json'},
    body: payload ? JSON.stringify(payload) : undefined, redirect:'error', cache:'no-store',
    signal: AbortSignal.timeout(30000),
  });
  // A denied request may have no JSON body. Report the HTTP status in that case.
  const data = await response.json().catch(() => null);
  if (!data || !response.ok) throw new Error(data?.message || (response.status === 403 ? '凭证无效或已撤销' : '服务暂时不可用，请稍后重试'));
  return data;
}
function heading(data) {
  $('library').textContent = key.sourceId;
  $('version').textContent = '已发布  /  v' + data.revision + '  ·  ' + data.version.slice(0,12);
  $('identity').textContent = profile.name + ' · ' + ({admin:'管理员',reviewer:'审核员',contributor:'投稿人'}[profile.role]);
  $('login').hidden = true;
  $('leave').hidden = $('work').hidden = false;
}
function tab(value) {
  view = value;
  for (const id of ['pending','history','articles']) $(id).classList.toggle('active', view === id);
}
function row(title, subtitle, click, state) {
  const control = button('', click, 'row');
  const titleBox = node('span', title);
  titleBox.append(node('small', subtitle));
  control.append(titleBox, state ? node('span',states[state],'badge '+state) : node('span','→'));
  return control;
}

function appendInline(parent, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let cursor = 0, match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) parent.append(document.createTextNode(text.slice(cursor, match.index)));
    const token = match[0];
    if (token.startsWith('`')) parent.append(node('code', token.slice(1, -1)));
    else if (token.startsWith('**')) parent.append(node('strong', token.slice(2, -2)));
    else {
      const link = node('a', token.slice(1, token.indexOf('](')));
      link.href = match[2];
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      parent.append(link);
    }
    cursor = pattern.lastIndex;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function renderMarkdown(raw) {
  const container = node('div', '', 'md');
  let body = raw.replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body);
  if (front) {
    container.append(node('div', front[1], 'md-meta'));
    body = body.slice(front[0].length);
  }
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith('```')) {
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) { codeLines.push(lines[i]); i++; }
      i++;
      const pre = node('pre');
      pre.append(node('code', codeLines.join('\n')));
      container.append(pre);
      continue;
    }
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const h = node('h' + headingMatch[1].length);
      appendInline(h, headingMatch[2]);
      container.append(h);
      i++;
      continue;
    }
    if (/^[-*_]{3,}\s*$/.test(line)) { container.append(node('hr')); i++; continue; }
    if (line.startsWith('> ')) {
      const q = node('blockquote');
      while (i < lines.length && lines[i].startsWith('> ')) {
        const p = node('p');
        appendInline(p, lines[i].slice(2));
        q.append(p);
        i++;
      }
      container.append(q);
      continue;
    }
    if (/^[-*+]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const ordered = /^\d+\.\s+/.test(line);
      const list = node(ordered ? 'ol' : 'ul');
      const itemRe = ordered ? /^\d+\.\s+(.+)$/ : /^[-*+]\s+(.+)$/;
      while (i < lines.length && itemRe.test(lines[i])) {
        const li = node('li');
        appendInline(li, itemRe.exec(lines[i])[1]);
        list.append(li);
        i++;
      }
      container.append(list);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|> |[-*+]\s|\d+\.\s|[-*_]{3,}\s*$)/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    const p = node('p');
    appendInline(p, para.join(' '));
    container.append(p);
  }
  return container;
}

function diffOps(a, b) {
  let start = 0, end = 0;
  const min = Math.min(a.length, b.length);
  while (start < min && a[start] === b[start]) start++;
  while (end < min - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const ma = a.slice(start, a.length - end), mb = b.slice(start, b.length - end);
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({t:' ', line:a[i], a:i+1, b:i+1});
  if (ma.length * mb.length <= 220000) {
    const n = ma.length, m = mb.length;
    const dp = Array.from({length:n+1}, () => new Uint32Array(m+1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = ma[i] === mb[j] ? dp[i+1][j+1] + 1 : Math.max(dp[i+1][j], dp[i][j+1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (ma[i] === mb[j]) { ops.push({t:' ', line:ma[i], a:start+i+1, b:start+j+1}); i++; j++; }
      else if (dp[i+1][j] >= dp[i][j+1]) { ops.push({t:'-', line:ma[i], a:start+i+1}); i++; }
      else { ops.push({t:'+', line:mb[j], b:start+j+1}); j++; }
    }
    while (i < n) { ops.push({t:'-', line:ma[i], a:start+i+1}); i++; }
    while (j < m) { ops.push({t:'+', line:mb[j], b:start+j+1}); j++; }
  } else {
    for (let i = 0; i < ma.length; i++) ops.push({t:'-', line:ma[i], a:start+i+1});
    for (let j = 0; j < mb.length; j++) ops.push({t:'+', line:mb[j], b:start+j+1});
  }
  for (let k = 0; k < end; k++) {
    const ai = a.length - end + k, bi = b.length - end + k;
    ops.push({t:' ', line:a[ai], a:ai+1, b:bi+1});
  }
  return ops;
}

function renderDiff(before, content) {
  const a = before === null ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = content === null ? [] : content.replace(/\r\n/g, '\n').split('\n');
  const ops = diffOps(a, b);
  const boxEl = node('div', '', 'diff');
  const changed = ops.map((op, i) => op.t !== ' ' ? i : -1).filter(i => i >= 0);
  if (!changed.length) {
    boxEl.append(node('div', '（内容无行级差异）', 'diff-hunk'));
    return boxEl;
  }
  const hunks = [];
  for (const idx of changed) {
    const lo = Math.max(0, idx - 3), hi = Math.min(ops.length - 1, idx + 3);
    if (hunks.length && lo <= hunks[hunks.length - 1][1] + 1) hunks[hunks.length - 1][1] = hi;
    else hunks.push([lo, hi]);
  }
  for (const [lo, hi] of hunks) {
    const slice = ops.slice(lo, hi + 1);
    const aStart = slice.find(o => o.a)?.a ?? 1, bStart = slice.find(o => o.b)?.b ?? 1;
    const aCount = slice.filter(o => o.t !== '+').length, bCount = slice.filter(o => o.t !== '-').length;
    boxEl.append(node('div', `@@ -${aStart},${aCount} +${bStart},${bCount} @@`, 'diff-hunk'));
    for (const op of slice) {
      const cls = op.t === '-' ? 'diff-line diff-del' : op.t === '+' ? 'diff-line diff-ins' : 'diff-line diff-ctx';
      const lineEl = node('div', '', cls);
      lineEl.append(node('span', op.t, 'diff-sign'), node('span', op.line));
      boxEl.append(lineEl);
    }
  }
  return boxEl;
}

async function queue(which = 'pending', page = 0) {
  const data = await api('proposals?state=' + which + '&page=' + page);
  profile = data.actor;
  heading(data);
  tab(which);
  const list = data.items.map(item => row(item.title,
    [item.author, date(item.created), '基于 v' + item.baseRevision, modes[item.decisionMode], item.appliedBase && '无冲突变基'].filter(Boolean).join('  ·  '),
    () => review(item.id,page), item.state));
  if (!list.length) list.push(box(node('p', which === 'pending' ? '暂无待审核提案。' : '暂无处理记录。')));
  if (page || data.more) {
    const pager = actions();
    if (page) pager.append(button('上一页',()=>queue(which,page-1)));
    if (data.more) pager.append(button('下一页',()=>queue(which,page+1)));
    list.push(pager);
  }
  $('body').replaceChildren(...list);
}

function compare({path, before, content}) {
  const change = before === null ? '新增' : content === null ? '删除' : '编辑';
  const header = node('div', '', 'bar');
  header.append(node('h2', change + ' · ' + path));
  const holder = node('div');
  let mode = 'diff';
  const show = () => {
    holder.replaceChildren(mode === 'diff' ? renderDiff(before, content) : renderMarkdown(content ?? before ?? ''));
  };
  if (content !== null || before !== null) {
    const toggle = node('button', 'Markdown 预览');
    toggle.onclick = () => {
      mode = mode === 'diff' ? 'preview' : 'diff';
      toggle.textContent = mode === 'diff' ? 'Markdown 预览' : '查看差异';
      show();
    };
    header.append(toggle);
  }
  show();
  return box(header, holder);
}

async function review(id,page) {
  const item = await api('proposals/' + id);
  const info = box(node('h2',item.title),node('p',[states[item.state],item.author,date(item.created),'基于 v'+item.baseRevision,item.appliedBase && '无冲突变基'].filter(Boolean).join(' · ')),
    node('small','内容摘要 ' + item.fingerprint));
  if (item.description) info.append(node('div', item.description, 'desc-box'));
  const footer = box();
  if (item.state !== 'pending') {
    footer.append(node('h2',[states[item.state], modes[item.decisionMode], item.reviewer].filter(Boolean).join(' · ')),node('p',item.reason),node('small',date(item.decided)));
    if (item.version) footer.append(node('p','发布版本 ' + item.version));
  } else {
    const own = profile.name === item.author;
    const self = own && profile.role === 'admin';
    const reason = node('textarea');
    reason.id = 'reason';
    reason.maxLength = 500;
    reason.placeholder = self ? '填写管理员自审或撤回理由' : own ? '说明撤回原因' : '记录核对依据或驳回原因';
    const decide = async (action,title,rebase = false) => {
      if (!reason.value.trim()) return reason.focus();
      if (!confirm(title + '「' + item.title + '」？')) return;
      const payload = {action, fingerprint:item.fingerprint, reason:reason.value.trim().replace(/\s+/g,' ')};
      if (rebase) payload.rebase = true;
      const result = await api('proposals/' + id, payload);
      await queue('history');
      note(result.revision ? (result.rebased ? '已无冲突变基并发布 v' : '已发布 v') + result.revision + '，各客户端同步后可见。' : states[result.state]);
    };
    const buttons = actions();
    const canApproveDirectly = item.base === item.current;
    const canRebaseApprove = !canApproveDirectly && item.rebaseable;
    if (own) {
      buttons.append(button('撤回提案',()=>decide('withdraw','撤回')));
      if (self && canApproveDirectly)
        buttons.append(button('自审并发布',()=>decide('approve','以管理员身份自审并发布'),'primary'));
      else if (self && canRebaseApprove)
        buttons.append(button('无冲突变基并自审发布',()=>decide('approve','以管理员身份变基并自审发布',true),'primary'));
    } else if (['reviewer','admin'].includes(profile.role)) {
      buttons.append(button('驳回',()=>decide('reject','驳回'),'negative'));
      if (canApproveDirectly) buttons.append(button('批准并发布',()=>decide('approve','批准并发布'),'primary'));
      else if (canRebaseApprove) buttons.append(button('无冲突变基并发布',()=>decide('approve','无冲突变基并发布',true),'primary'));
    }
    if (!canApproveDirectly) {
      footer.append(node('p', canRebaseApprove
        ? '发布版本已更新，但本提案改动的路径与最新版无冲突，可选择无冲突变基并发布。'
        : '发布版本已改变且存在文件或引用冲突。请基于最新版本重新提交。'));
    }
    const label = node('label',own && !self ? '撤回说明' : '审核意见');
    label.htmlFor = 'reason';
    footer.append(label,reason,buttons);
  }
  $('body').replaceChildren(button('← 返回列表',()=>queue(view,page)),info,...item.changes.map(compare),footer);
}

async function articles() {
  const {manifest,bodies} = await api('snapshot');
  heading(manifest);
  tab('articles');
  const input = node('input'), list = node('div');
  input.placeholder = '筛选文档路径或 ID';
  input.type = 'search';
  const display = () => $('body').replaceChildren(input,list);
  input.oninput = () => {
    const rows = [];
    manifest.articles.forEach(({path,id}, i) => {
      if (!(path + ' ' + id).toLowerCase().includes(input.value.toLowerCase())) return;
      rows.push(row(path, id, () => {
        const content = new TextDecoder('utf-8',{ignoreBOM:true}).decode(Uint8Array.from(atob(bodies[i]), c=>c.charCodeAt(0)));
        let preview = true;
        const holder = node('div');
        const toggle = node('button', '查看源码');
        const render = () => holder.replaceChildren(preview ? renderMarkdown(content) : node('pre', content));
        toggle.onclick = () => { preview = !preview; toggle.textContent = preview ? '查看源码' : 'Markdown 预览'; render(); };
        render();
        $('body').replaceChildren(actions(button('← 文档列表',display),toggle,button('提议修改',()=>editor(manifest.version,[{path,content,original:true}]))),
          box(node('h2',path),holder));
      }));
    });
    list.replaceChildren(...(rows.length ? rows : [box(node('p',manifest.articles.length ? '没有匹配的文档。' : '这个库还没有已发布文档。'))]));
  };
  input.oninput();
  display();
}

function editor(base, initial = [{path:'knowledge/', content:'', original:false}]) {
  const title = node('input'), desc = node('textarea');
  const form = box(node('h2', initial.length === 1 && initial[0].original ? '修订文档' : '新建提案'));
  title.placeholder = '简短概述改动（限 160 字）';
  title.maxLength = 160;
  desc.id = 'description';
  desc.maxLength = 2000;
  desc.placeholder = '可选：补充改动背景、验证依据、关联文档或复现说明（限 2000 字）';
  for (const [name,field,id] of [['提案标题',title,'title'],['详细说明（可选）',desc,'description']]) {
    const label = node('label',name);
    field.id = label.htmlFor = id;
    form.append(label,field);
  }
  const items = initial.map(entry => ({...entry, remove:false, crlf:Boolean(entry.content?.includes('\r\n'))}));
  const cards = node('div');
  const renderCards = () => {
    cards.replaceChildren(...items.map((item, idx) => {
      const card = node('div', '', 'change-card');
      const head = node('div', '', 'change-head');
      head.append(node('label', `文档 ${idx + 1} · 相对路径（以 .md 结尾）`));
      const controls = node('div', '', 'actions');
      controls.style.marginTop = '0';
      if (item.original) {
        const delBtn = node('button', item.remove ? '取消删除' : '标记删除', item.remove ? '' : 'negative');
        delBtn.onclick = () => { item.remove = !item.remove; renderCards(); };
        controls.append(delBtn);
      }
      if (items.length > 1) {
        const rmBtn = node('button', '移除此项');
        rmBtn.onclick = () => { items.splice(idx, 1); renderCards(); };
        controls.append(rmBtn);
      }
      head.append(controls);
      const pathInput = node('input');
      pathInput.value = item.path;
      pathInput.readOnly = Boolean(item.original);
      pathInput.oninput = () => { item.path = pathInput.value; };
      card.append(head, pathInput);
      if (item.remove) {
        card.append(node('p', '此文档将在提案批准后删除。'));
      } else {
        const area = node('textarea');
        area.value = item.content;
        area.placeholder = '在此填写 Markdown 正文';
        area.oninput = () => { item.content = area.value; };
        card.append(node('label', '提议正文'), area);
      }
      return card;
    }));
  };
  renderCards();
  form.append(cards);
  const addMore = node('button', '＋ 添加另一篇文档');
  addMore.onclick = () => {
    if (items.length >= 64) return note('单个提案最多包含 64 篇文档', true);
    items.push({path:'knowledge/', content:'', original:false, remove:false, crlf:false});
    renderCards();
  };
  const send = async (direct = false) => {
    if (!title.value.trim()) return title.focus();
    const changes = [];
    for (const item of items) {
      if (!item.path.trim()) return note('请填写所有文档的相对路径', true);
      if (!item.remove && !item.content.trim()) return note('请填写 ' + item.path + ' 的 Markdown 正文', true);
      const value = item.crlf ? item.content.replace(/\n/g,'\r\n') : item.content;
      changes.push({path:item.path.trim(), content:item.remove ? null : value});
    }
    if (changes.some(c => c.content === null) && !confirm('提案包含删除文档操作，确认提交？')) return;
    const proposal = {
      base,
      title:title.value.trim().replace(/\s+/g,' '),
      ...(desc.value.trim() ? {description:desc.value.trim()} : {}),
      changes,
    };
    if (direct) {
      const reason = prompt('将立即发布 ' + changes.length + ' 篇变更。请填写管理员准入理由');
      const cleaned = reason?.trim().replace(/\s+/g,' ');
      if (!cleaned) return;
      const result = await api('admissions',{...proposal,reason:cleaned});
      await queue('history');
      note('已直接准入并发布 v' + result.revision + '。请在 Agora 中同步。');
    } else {
      await api('proposals',proposal);
      await queue();
      note('已提交至待审核队列。');
    }
  };
  const buttons = actions(button('提交审核',()=>send(false),'primary'), addMore, button('取消',()=>queue()));
  if (profile.role === 'admin') buttons.append(button('直接准入并发布',()=>send(true)));
  form.append(buttons);
  $('body').replaceChildren(form);
}

$('choose').onclick = () => $('credential').click();
$('credential').onchange = event => run(async()=>{
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (file.size > 4096) throw new Error('请选择有效的个人凭证文件');
  try {
    key = JSON.parse(await file.text());
    if (key.origin !== location.origin || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key.sourceId) || !/^[A-Za-z0-9_-]{43}$/.test(key.token))
      throw new Error('凭证与此站点不匹配');
    await queue();
  } catch (error) {
    key = undefined;
    throw new Error(error instanceof SyntaxError ? '无法解析个人凭证' : error.message);
  }
});
$('leave').onclick = () => location.reload();
$('pending').onclick = () => run(()=>queue());
$('history').onclick = () => run(()=>queue('history'));
$('articles').onclick = () => run(articles);
$('refresh').onclick = () => run(()=>view === 'articles' ? articles() : queue(view));
$('compose').onclick = () => run(async()=>{
  const data = await api('proposals');
  heading(data);
  editor(data.version);
});
