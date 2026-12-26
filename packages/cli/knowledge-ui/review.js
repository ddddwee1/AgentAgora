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
    signal: AbortSignal.timeout(16000),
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
async function queue(which = 'pending', page = 0) {
  const data = await api('proposals?page=' + page);
  profile = data.actor;
  heading(data);
  tab(which);
  const shown = data.items.filter(item => (item.state === 'pending') === (which === 'pending'));
  const list = shown.map(item => row(item.title,
    [item.author, date(item.created), '基于 v' + item.baseRevision, modes[item.decisionMode]].filter(Boolean).join('  ·  '),
    () => review(item.id,page), item.state));
  if (!list.length) list.push(box(node('p', data.more ? '本页没有对应提案，可查看下一页。' : which === 'pending' ? '暂无待审核提案。' : '暂无处理记录。')));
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
  const panel = box(node('h2',change + ' · ' + path));
  const grid = node('div','','compare');
  const original = before?.split('\n') ?? [], proposed = content?.split('\n') ?? [];
  let first = 0, last = 0;
  const common = Math.min(original.length,proposed.length);
  while (first < common && original[first] === proposed[first]) first++;
  while (last < common-first && original.at(-last-1) === proposed.at(-last-1)) last++;
  for (const [name, lines, mark] of [['原文',original,'del'],['提案',proposed,'ins']]) {
    if (!lines.length) continue;
    const half = node('div'), pre = node('pre');
    pre.append(lines.slice(0,first).join('\n'),node(mark,lines.slice(first,lines.length-last).join('\n')),lines.slice(lines.length-last).join('\n'));
    half.append(node('small',name),pre);
    grid.append(half);
  }
  panel.append(grid);
  return panel;
}
async function review(id,page) {
  const item = await api('proposals/' + id);
  const info = box(node('h2',item.title),node('p',[states[item.state],item.author,date(item.created),'基于 v'+item.baseRevision].join(' · ')),
    node('small','内容摘要 ' + item.fingerprint));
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
    const decide = async (action,title) => {
      if (!reason.value.trim()) return reason.focus();
      if (!confirm(title + '「' + item.title + '」？')) return;
      const result = await api('proposals/' + id,{action, fingerprint:item.fingerprint, reason:reason.value.trim().replace(/\s+/g,' ')});
      await queue('history');
      note(result.revision ? '已发布 v' + result.revision + '，各客户端同步后可见。' : states[result.state]);
    };
    const buttons = actions();
    if (own) {
      buttons.append(button('撤回提案',()=>decide('withdraw','撤回')));
      if (self && item.base === item.current)
        buttons.append(button('自审并发布',()=>decide('approve','以管理员身份自审并发布'),'primary'));
    } else if (['reviewer','admin'].includes(profile.role)) {
      buttons.append(button('驳回',()=>decide('reject','驳回'),'negative'));
      if (item.base === item.current) buttons.append(button('批准并发布',()=>decide('approve','批准并发布'),'primary'));
    }
    if (item.base !== item.current) footer.append(node('p','发布版本已改变。请基于最新版本重新提交。'));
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
        $('body').replaceChildren(actions(button('← 文档列表',display),button('提议修改',()=>editor(manifest.version,path,content))),
          box(node('h2',path),node('pre',content)));
      }));
    });
    list.replaceChildren(...(rows.length ? rows : [box(node('p',manifest.articles.length ? '没有匹配的文档。' : '这个库还没有已发布文档。'))]));
  };
  input.oninput();
  display();
}
function editor(base, original, content) {
  const title = node('input'), path = node('input'), text = node('textarea');
  const form = box(node('h2',original ? '修订文档' : '新增文档'));
  title.placeholder = '概述改动和证据来源';
  title.maxLength = 160;
  path.value = original || 'knowledge/';
  path.readOnly = Boolean(original);
  text.value = content || '';
  text.placeholder = '在此填写 Markdown 正文';
  for (const [name,field,id] of [['提案标题',title,'title'],['相对路径 · 以 .md 结尾',path,'path'],['提议正文',text,'content']]) {
    const label = node('label',name);
    field.id = label.htmlFor = id;
    form.append(label,field);
  }
  const send = async (remove, direct = false) => {
    if (!title.value.trim()) return title.focus();
    if (!remove && !text.value.trim()) return text.focus();
    if (remove && !confirm('提交删除「' + original + '」的提案？')) return;
    const value = content?.includes('\r\n') ? text.value.replace(/\n/g,'\r\n') : text.value;
    const proposal = {base,title:title.value.trim(),changes:[{path:path.value,content:remove ? null : value}]};
    if (direct) {
      const reason = prompt('将立即发布「' + path.value + '」。请填写管理员准入理由');
      if (!reason?.trim()) return;
      const result = await api('admissions',{...proposal,reason:reason.trim()});
      await queue('history');
      note('已直接准入并发布 v' + result.revision + '。请在 Agora 中同步。');
    } else {
      await api('proposals',proposal);
      await queue();
      note('已提交至待审核队列。');
    }
  };
  const buttons = actions(button('提交审核',()=>send(false),'primary'),button('取消',()=>queue()));
  if (profile.role === 'admin') buttons.append(button('直接准入并发布',()=>send(false,true)));
  if (original) buttons.append(button('提议删除',()=>send(true),'negative'));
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
