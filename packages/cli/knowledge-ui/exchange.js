import { lexer } from './marked.js';
import { sharingIssue } from './screen.js';
import { GuestSession, Session, readCredential, searchEntries } from './session.js';
import { renderMarkdown, renderDiff, renderEntryTimes, jumpTo } from './reader.js';

const $ = id => document.getElementById(id);
function el(tag, cls='', ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...children.filter(c=>c!==null && c!==undefined && c!==false));
  return n;
}
const box = (cls, ...children) => el('div',cls,...children);
const span = (cls, ...children) => el('span',cls,...children);
const para = (...children) => el('p','',...children);
const paths = {
  search:'M17 17l5 5 M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0',
  copy:'M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2ZM16 5V4q0-2-2-2H5Q3 2 3 4v11q0 2 2 2',
  book:'M3 4q5-1 9 2 4-3 9-2v15q-5-1-9 2-4-3-9-2ZM12 6v15',
  article:'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h5',
  user:'M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  note:'M20 15a2 2 0 0 1-2 2H9l-6 5V5q0-2 2-2h13q2 0 2 2z M7 8h9 M7 12h5',
  flag:'M4 22V3q3-2 8 0t8 0v10q-3 2-8 0t-8 0',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 15v2',
  hide:'M2 2l20 20M9 5q7-2 13 7l-3 4M5 7l-3 5q6 9 14 6M9 10a3 3 0 0 0 5 4',
  trash:'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  plus:'M12 5v14M5 12h14', close:'M6 6l12 12M6 18L18 6', right:'M9 6l6 6-6 6',
  menu:'M3 6h18M3 12h18M3 18h18', back:'M20 12H4M11 5l-7 7 7 7',
  edit:'M4 16L17 3l4 4L8 20l-5 1z M14 6l4 4M13 21h8',
  history:'M3 4v6h6M3 10a9 9 0 1 1 1 7M12 7v5l4 2',
  sync:'M3 10a9 9 0 0 1 16-4l2 3m0-6v6h-6M21 14a9 9 0 0 1-16 4l-2-3m0 6v-6h6',
  out:'M10 3H4v18h6M8 12h13m-5-5 5 5-5 5', tag:'M3 3h10l9 9-10 10-9-9zM8 8h.2',
  more:'M5 12h.2m6.8 0h.2m6.8 0h.2', shield:'M12 2l8 3v7q0 6-8 10-8-4-8-10V5zM8 12l3 3 5-6',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const path = document.createElementNS(svg.namespaceURI,'path');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('class','ico '+name);
  path.setAttribute('d',paths[name]);
  svg.append(path);
  return svg;
}

const modal=$('modal'), confirmBox=$('confirm'), workspace=$('workspace');
const publicRead=document.body.hasAttribute('data-public-read');
const audience=publicRead?'所有访客和成员':'全体成员';
let session, active, scope='all', tag='', search='', serial=0, offsetY=0, dirty=false, sending=false, toastTimer;
const labels={all:'全部知识',mine:'我维护的',notes:'补充与更正',reports:'收到举报',hidden:'已隐藏',withdrawn:'已撤回'};
const reasons={sensitive:'含敏感信息',incorrect:'内容有误',spam:'重复或垃圾内容',unsafe:'可疑指令'};
const votes={useful:'有用',unhelpful:'没用',wrong:'错误',tested:'已实测'};
const kindName=k=>({article:'知识条目',note:'补充',correction:'更正'})[k];
const admin=()=>session.me.role==='admin';
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent=message;
  $('toast').hidden=false;
  toastTimer=setTimeout(()=>$('toast').hidden=true,3500);
}
function errorMessage(err) {
  if (err.name==='AbortError') return;
  const region=(confirmBox.open ? confirmBox : modal.open ? modal : workspace).querySelector('[role=alert]');
  if (region) { region.textContent=err.message; region.scrollIntoView({block:'nearest'}); }
  else toast(err.message);
}
function action(text, fn, cls='btn', glyph) {
  const button=el('button',cls,glyph && icon(glyph),text);
  button.type='button';
  button.onclick=async event=>{
    if (button.disabled) return;
    button.disabled=true;
    try { await fn(event); } catch(e) { errorMessage(e); }
    finally { button.disabled=false; }
  };
  return button;
}
function glyphButton(name, title, fn, cls='bare') {
  const node=action('',fn,cls,name);
  node.title=title;
  node.setAttribute('aria-label',title);
  return node;
}
function alertBox() { return Object.assign(box('alert'),{role:'alert'}); }
const field=(text,control)=>el('label','field',span('',text),control);
function select(options) {
  const node=el('select');
  for (const [key,label] of options) node.add(new Option(label,key));
  return node;
}
const input=(value='',placeholder='')=>Object.assign(el('input'),{value,placeholder});
const tagsOf=e=>box('tags',...(e.tags||[]).map(t=>span('pill',t)));
const version=e=>span('version','v'+e.version);
const fieldsOf=e=>({title:e.title,content:e.content,scope:e.scope,tags:e.tags,kind:e.kind,...(e.target && {target:e.target})});
function copy(text) { return navigator.clipboard.writeText(text).then(()=>toast('已复制'),()=>toast('无法复制，请手动选择文字')); }

function dismiss() {
  if (sending) return;
  if (dirty && !window.confirm('关闭后将放弃未发布的改动。确定关闭？')) return;
  dirty=false;
  modal.close();
  modal.replaceChildren();
}
function dialog(title, body, footer, wide=false) {
  modal.className=wide?'wide':'';
  const top=box('dialog-top',el('h2','',title),glyphButton('close','关闭',dismiss));
  modal.replaceChildren(top,body,box('dialog-end',alertBox(),footer));
  if (!modal.open) modal.showModal();
  else body.scrollTop=0;
}
modal.oncancel=e=>{e.preventDefault();dismiss();};
confirmBox.oncancel=e=>{if(sending) e.preventDefault();};
window.addEventListener('beforeunload',e=>{
  if (dirty || sending || session?.pending) { e.preventDefault(); e.returnValue=true; }
});

function guide() {
  dialog('使用指南',box('dialog-body guide',
    publicRead && el('h3','','访客浏览'),
    publicRead && para('无需凭证即可搜索和阅读当前共享正文及附注。查看历史或参与维护，请用个人凭证登录。'),
    el('h3','','个人凭证'),para('向管理员领取个人凭证。在已经配置 Agora 的电脑上，默认文件位于'),
    el('code','path-label','~/.agora/operator/exchange.json'),
    para('在 macOS 选择文件时按 ⇧ ⌘ G，在 Linux 按 Ctrl+L，粘贴完整路径。请勿把凭证发给其他人。'),
    el('h3','','查阅和分享'),para('搜索覆盖标题、正文、标签和附注。可以复制条目链接。本机私稿和受限资料不会出现在这里。'),
    para('在网页发布后，'+audience+'均可查阅。编辑会创建新版本。其他成员可补充或更正。个人凭证设置为 off 时仅能查阅。'),
    el('h3','','撤回与治理'),para('本人可以撤回独立维护的内容。涉及他人贡献时请联系管理员。管理员可以隐藏、恢复和转交条目，清除正文及历史前需要再次确认。')
  ), action('知道了',dismiss,'btn primary'));
}
const help=()=>action('使用指南',guide,'bare guide-button','book');
function loggedOut(message='') {
  serial++;
  clearTimeout(toastTimer);
  $('toast').hidden=true;
  $('toast').textContent='';
  session?.close();
  session=null;
  offsetY=0;
  active=null;
  tag=search='';
  scope='all';
  dirty=sending=false;
  for (const n of [modal,confirmBox]) { n.close(); n.replaceChildren(); }
  for (const id of ['quick','workspace','nav']) $(id).replaceChildren();
  $('account').replaceChildren(help());
  $('desk').hidden=true;
  $('login').hidden=false;
  $('login-error').textContent=message;
  $('file').value='';
  $('choose').disabled=false;
  $('choose').textContent='选择凭证文件';
  $('browse').disabled=false;
  $('browse').querySelector('span').textContent='免凭证只读浏览';
  document.title='Agora · 知识库';
}
window.addEventListener('pagehide',()=>loggedOut());
function exit() {
  if (session.guest) return location.replace('/'+location.hash);
  if (session.pending && !window.confirm('仍有未核对的写入。退出会清空当前页的重试信息，确定退出？')) return;
  history.replaceState(null,'',location.pathname);
  loggedOut();
}
async function signIn(file,guest=false) {
  if (session || $('choose').disabled || (guest ? !publicRead : !file)) return;
  $('browse').disabled=$('choose').disabled=true;
  const label=guest?$('browse').querySelector('span'):$('choose');
  label.textContent='正在连接…';
  $('login-error').textContent='';
  const attempt=++serial;
  try {
    let next;
    if (guest) {
      next=new GuestSession(()=>loggedOut('本站已关闭访客浏览，请使用个人凭证登录。'));
    } else {
      if (file.size>4096) throw Error('文件过大，请选择个人凭证 exchange.json。');
      const credential=readCredential(await file.text(),location.origin);
      if (attempt!==serial) return;
      $('file').value='';
      next=new Session(credential,()=>loggedOut('凭证已失效，请重新登录。'));
    }
    session=next;
    await next.sync();
    if (session!==next) return;
    history.replaceState(null,'',(guest?'/read':'/')+location.hash);
    $('login').hidden=true;
    $('desk').classList.toggle('guest',guest);
    $('desk').hidden=false;
    header();
    await route();
  } catch (e) { if (attempt===serial) loggedOut(e.message || '连接失败，请重试。'); }
}
if (publicRead) {
  $('gate-title').textContent='共享知识库';
  $('gate-intro').textContent='访客可查阅共享内容，登录后可参与维护。';
  $('visitor').hidden=false;
  $('browse').prepend(icon('book'));
  $('browse').onclick=()=>signIn(null,true);
}
$('choose').onclick=()=>$('file').click();
$('file').onchange=()=>signIn($('file').files[0]);
$('drop').onclick=e=>{if (!e.target.closest('button,input')) $('choose').click();};
for (const type of ['dragover','drop']) document.addEventListener(type,event=>event.preventDefault());
$('drop').ondragover=()=>$('drop').classList.add('drag');
$('drop').ondragleave=()=>$('drop').classList.remove('drag');
$('drop').ondrop=e=>{ $('drop').classList.remove('drag'); signIn(e.dataTransfer.files[0]); };
$('lock').append(icon('lock'));
$('copy-path').append(icon('copy'));
$('copy-path').onclick=()=>copy('~/.agora/operator/exchange.json');
$('path-tip').textContent=/Mac/.test(navigator.platform)?'选择文件时按 ⇧ ⌘ G，可粘贴上方路径。':'在 Linux 选择文件时按 Ctrl+L，可粘贴上方路径。Agora 装在 WSL 时，从 \\\\wsl.localhost 打开发行版的主目录。';
$('home').onclick=()=>{if(session?.me) listView('all');};
loggedOut();
if (location.pathname==='/read') {
  if (publicRead) signIn(null,true);
  else loggedOut('本站未开放访客浏览，请使用个人凭证登录。');
}

function header() {
  const query=input(search,session.guest?'搜索知识库':'搜索标题、正文或标签');
  query.type='search';
  query.id='query';
  query.ariaLabel='搜索知识库';
  query.oninput=()=>{
    search=query.value;
    if (active) listView('all',false);
    else showRows();
  };
  const menu=glyphButton('menu','展开导航',()=>{
    $('nav').classList.toggle('expanded');
    menu.setAttribute('aria-expanded',String($('nav').classList.contains('expanded')));
  },'bare toggle');
  $('quick').replaceChildren(menu,box('query',icon('search'),query,el('kbd','',/Mac/.test(navigator.platform)?'⌘ K':'Ctrl K')));
  if (session.guest) {
    $('account').replaceChildren(help(),span('guest-label',icon('book'),'访客只读'),action('登录',exit,'bare'));
    return;
  }
  $('account').replaceChildren(help(),box('person',span('avatar',session.account.at(0).toUpperCase()),
    box('identity',el('strong','',session.account),span('muted',admin()?'管理员':'成员'))),
    glyphButton('out','退出登录',exit));
}
document.addEventListener('keydown',e=>{
  if (!modal.open && !confirmBox.open && session?.me && (e.metaKey||e.ctrlKey) && e.key.toLowerCase()==='k') {
    e.preventDefault();
    $('query').select();
  }
});
function publicNotes() { return [...session.entries.values()].filter(e=>e.target); }
function filtered(view) {
  const rows=[...session.entries.values()];
  if (view==='notes') return rows.filter(e=>e.target && !e.accepted);
  if (view==='mine') return rows.filter(e=>e.author===session.account && !e.accepted);
  if (view==='all') return rows.filter(e=>!e.target);
  return (session.admin?.items||[]).filter(e=>view==='reports'?e.reports>0:e.state===view)
    .map((e,i)=>({...session.entries.get(e.id),...e,seq:-i}));
}
function sidebar() {
  const items=[];
  const nav=(key,glyph)=>{
    const button=action(labels[key],()=>listView(key),'nav-item',glyph);
    button.append(span('count',String(filtered(key).length)));
    if (key===scope && !tag) button.setAttribute('aria-current','page');
    items.push(button);
  };
  if (!session.locked) items.push(action('新建知识',()=>editor(),'btn primary create','plus'));
  items.push(el('h3','eyebrow','知识库'));
  nav('all','book');
  if (!session.guest) nav('mine','user');
  nav('notes','note');
  if (admin()) {
    items.push(el('h3','eyebrow','内容管理'));
    nav('reports','flag');nav('hidden','hide');nav('withdrawn','history');
  }
  const labelsUsed=new Map();
  for (const e of filtered('all')) for (const t of e.tags) labelsUsed.set(t,(labelsUsed.get(t)||0)+1);
  const tags=el('details','tag-list',el('summary','eyebrow','标签'));
  tags.open=true;
  for (const [t,n] of [...labelsUsed].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0]))) {
    const button=action('',()=>listView('all',true,t),'nav-item label-item','tag');
    button.append(span('',t),span('count',String(n)));
    if (t===tag) button.setAttribute('aria-current','page');
    tags.append(button);
  }
  if (labelsUsed.size) items.push(tags);
  $('nav').replaceChildren(...items);
  $('nav').classList.remove('expanded');
  $('quick').firstChild.setAttribute('aria-expanded','false');
}
function setPath(uri) {
  const hash=uri?'#'+encodeURIComponent(uri):'';
  if (location.hash!==hash) history.pushState(null,'',location.pathname+hash);
}
function listView(view=scope,clear=true,newTag='') {
  scope=view;
  tag=newTag;
  if (clear) search=$('query').value='';
  setPath('');
  renderList();
}
function renderList() {
  serial++;
  active=null;
  sidebar();
  document.title=(tag||labels[scope])+' · Agora';
  const heading=el('h1','',tag? '# '+tag:labels[scope],span('total'));
  const tools=box('actions',action('刷新',refresh,'btn small','sync'));
  if (!session.locked) tools.append(action('新建知识',()=>editor(),'btn primary small mobile-new','plus'));
  workspace.replaceChildren(box('toolbar',heading,tools),alertBox(),
    ...(session.locked && !session.guest?[box('banner',icon('lock'),session.me.readOnly?'服务维护中，暂时只读。':'个人凭证已关闭共享写入，当前仅可查阅。')]:[]),
    ...(session.pending?[pendingMessage()]:[]),box('rows'));
  showRows();
  workspace.scrollTop=0;
}
function showRows() {
  const rows=searchEntries(filtered(scope),search,tag,publicNotes());
  workspace.querySelector('.total').textContent=String(rows.length);
  const list=workspace.querySelector('.rows');
  list.replaceChildren();
  if (!rows.length) {
    list.append(box('empty',icon(search?'search':'book'),el('h2','',search?'没有匹配的知识':'这里还没有条目'),
      search?action('清空搜索',()=>listView(scope,true,tag),'bare'):para(scope==='reports'?'成员举报的内容会显示在这里。':'选择其他分类或刷新列表。')));
    return;
  }
  const head=box('grid headings',span('','标题与标签'),!session.guest && span('','维护人'),span('','版本'),
    span('time-head','入库时间'),span('time-head','编辑时间'),span('',''));
  list.append(head);
  for (const e of rows) {
    const row=action('',()=>openEntry(e.id),'grid record');
    const flags=[];
    if (e.target) flags.push(span('pill amber',kindName(e.kind)||'附注'));
    if (e.state==='hidden' || e.state==='withdrawn') flags.push(span('pill amber',labels[e.state]));
    if (e.reports || e.feedback?.reports) flags.push(span('pill warn','举报 '+(e.reports||e.feedback.reports)));
    const cats=(e.tags||[]).slice(0,3).map(t=>span('pill',t));
    if (e.tags?.length>3) cats.push(span('pill','+'+(e.tags.length-3)));
    const summary=span('summary',el('strong','',e.title),span('tags',...flags,...cats));
    row.append(span('record-name',span('file-icon',icon(e.target?'note':'article')),summary));
    if (!session.guest) row.append(span('owner',e.author,e.agent?span('agent','Agent'):null));
    row.append(version(e),renderEntryTimes(e,true),icon('right'));
    list.append(row);
  }
  workspace.scrollTop=0;
}
async function refresh() {
  const s=session;
  await s.sync();
  if (session!==s) return;
  if (active) await openEntry(active.id,false);
  else renderList();
  toast('已同步最新内容');
}
function openEntry(id, push=true) {
  return navigate(id.startsWith('agora://')?id:'agora://kb/'+id,push);
}
async function navigate(uri,push=true) {
  if (!session?.me) return;
  if (modal.open) { dismiss(); if(modal.open) return; }
  const requested=++serial;
  const [address,anchor]=uri.split('#');
  const id=address.replace(/^agora:\/\/kb\//,'');
  const meta=session.admin?.items.find(e=>e.id===id);
  try {
    const item=meta?.state==='withdrawn'?meta:await session.read(uri);
    if (requested!==serial) return;
    if (!active) offsetY=workspace.scrollTop;
    active=item;
    if (push) setPath(uri);
    const dest=item.anchor??item.aliases?.find(a=>a.startsWith(uri+'#'))?.split('#')[2]??anchor;
    detail(item,dest);
  } catch(e) {
    if (!session || requested!==serial) return;
    if (e.status!==404 && workspace.children.length) return errorMessage(e);
    if (e.status===404) session.entries.delete(id);
    history.replaceState(null,'',location.pathname);
    renderList();
    errorMessage(e.status===404 ? Error('该条目已移除，或当前无权查看。') : e);
  }
}
async function route() {
  if (!session?.me) return;
  if (location.hash.length>1) {
    let uri;
    try { uri=decodeURIComponent(location.hash.slice(1)); } catch { /* Bad fragment opens the list. */ }
    if (uri?.startsWith('agora://') && uri.length<650) return navigate(uri,false);
  }
  renderList();
  workspace.scrollTop=offsetY;
}
window.addEventListener('popstate',()=>{
  if (modal.open || confirmBox.open) return history.pushState(null,'',active?'#'+encodeURIComponent('agora://kb/'+active.id):location.pathname);
  route().catch(errorMessage);
});
const md=content=>renderMarkdown(content,lexer,uri=>navigate(uri).catch(errorMessage));
function detail(e,anchor) {
  sidebar();
  document.title=e.title+' · Agora';
  const actions=box('actions');
  const visible=e.state==='live';
  const owner=!session.guest && e.author===session.account;
  const writable=visible && !session.locked && !e.accepted;
  const editable=writable && (owner||admin());
  if (visible) actions.append(glyphButton('copy','复制条目链接',()=>copy(publicRead?location.origin+'/read'+location.hash:location.href),'btn small'));
  if (e.content && !session.guest) actions.append(action('版本历史',()=>versions(e),'btn small','history'));
  if (editable) actions.append(action('编辑',()=>editor(e),'btn primary small','edit'));
  if (!session.locked && (owner || admin())) actions.append(glyphButton('more','更多操作',()=>more(e),'btn small'));
  const nav=box('toolbar',action('返回列表',()=>{listView(scope,false,tag);workspace.scrollTop=offsetY;},'bare','back'),actions);
  const title=el('h1','',e.title);
  const attrs=box('byline',e.author && span('','维护人 '+e.author),version(e),e.agent && span('agent','Agent 代写'),
    e.target && span('pill amber',kindName(e.kind)), e.accepted && span('pill','已采纳 · v'+e.accepted),
    !visible && span('pill warn',labels[e.state]),renderEntryTimes(e));
  const notice=session.admin?.items.find(item=>item.id===e.id)?.reasons||[];
  const doc=el('article','document',title,attrs,tagsOf(e),
    box('id-line',el('code','',e.id),glyphButton('copy','复制编号',()=>copy(e.id))),
    e.scope && box('conditions',el('strong','','适用条件'),span('',e.scope)),
    e.contributors?.length>1 && para('贡献者 · '+e.contributors.join('、')),
    notice.length>0 && box('banner',icon('flag'),notice.map(r=>reasons[r.reason]+' '+r.total).join(' · ')),
    e.target && action('查看原条目',()=>openEntry(e.target),'bare','back'));
  const content=e.content ? md(e.content) : para('这条知识已撤回，共享端不再展示正文。');
  doc.append(content);
  if (visible) {
    const notes=e.notes??publicNotes().filter(n=>n.target===e.id);
    if (!session.guest) {
      const feedback=box('actions feedback');
      for (const [vote,text] of Object.entries(votes)) {
        const voteBtn=action(text+' '+(e.feedback?.[vote]||0),()=>signalEntry(e,'feedback',vote),'btn small');
        voteBtn.disabled=session.locked;
        feedback.append(voteBtn);
      }
      if (!session.locked) feedback.append(action('举报',()=>signalEntry(e,'report'),'bare','flag'));
      doc.append(feedback);
    }
    if (!e.target) {
      const heading=box('note-head',el('h2','','补充与更正 · '+notes.length));
      if (!session.locked) heading.append(box('actions',action('补充',()=>editor(null,{target:e,kind:'note'}),'btn small','plus'),
        action('更正',()=>editor(null,{target:e,kind:'correction'}),'btn small','edit')));
      doc.append(heading);
      for (const n of notes) {
        const block=box('annotation',box('byline',span('pill amber',kindName(n.kind)),n.author && span('',n.author),version(n),
          n.accepted && span('pill','已采纳 · v'+n.accepted),renderEntryTimes(n)),
          el('h3','',n.title),md(n.content));
        const controls=box('actions',action('打开附注',()=>openEntry(n.id),'bare','right'));
        if (!n.accepted && editable) controls.append(action('采纳到正文',()=>editor(e,{accept:n}),'btn small'));
        block.append(controls);
        doc.append(block);
      }
      if (!notes.length) doc.append(para(session.locked?'还没有附注。':'还没有附注。可在这里提供新的适用条件、实测依据或不同结论。'));
    }
  }
  const outline=el('aside','outline',el('h3','eyebrow','本页目录'));
  const headers=[...content.querySelectorAll('h2[data-anchor],h3[data-anchor]')];
  for (const h of headers) outline.append(action(h.textContent,()=>h.scrollIntoView(),h.tagName==='H3'?'sub':''));
  workspace.replaceChildren(nav,alertBox(),...(session.pending?[pendingMessage()]:[]),
    box('detail',doc,headers.length>1 && outline));
  workspace.scrollTop=0;
  if (anchor && !jumpTo(content,anchor)) toast('没有找到对应小节，已打开完整条目。');
}

const pathFor = e => '/v1/entries/'+encodeURIComponent(e.id);
const actionNames={created:'已发布',updated:'已更新',accepted:'已采纳',merged:'已合并',incorporated:'已并入其他条目',
  reused:'已有相同内容，保留原版本',feedback:'已反馈',report:'举报已提交',withdrawn:'已撤回',hide:'已隐藏',
  restore:'已恢复',purge:'已彻底清除',transfer:'已转交',rollback:'已回滚',undo:'已撤销合并'};
function pendingMessage() {
  return box('banner','上一次操作结果待核对。',action('核对并按原请求重试',()=>finish(()=>session.recover()),'btn small'));
}
async function finish(send, onConflict) {
  if (sending) return;
  sending=true;
  const s=session;
  try {
    const receipt=await send();
    if (session!==s) return;
    sending=dirty=false;
    confirmBox.close();
    confirmBox.replaceChildren();
    dismiss();
    const result=actionNames[receipt.status]||'操作成功';
    try { await s.sync(); }
    catch {
      if (session===s) {
        loggedOut(result+'，请重新登录以同步最新内容。');
      }
      return;
    }
    if (session!==s) return;
    const e=s.entries.get(receipt.id);
    if (e) await openEntry(e.id);
    else listView(scope,false,tag);
    toast(result);
  } catch (error) {
    if (session!==s) return;
    sending=false;
    if (s.pending) {
      const region=confirmBox.open?confirmBox:modal.open?modal:workspace;
      const target=region.querySelector('[role=alert]');
      if (target) target.replaceChildren(pendingMessage(),el('code','',s.pending));
      else toast('提交结果待核对，请刷新列表。');
    } else if (error.status===409 && onConflict) {
      confirmBox.close();
      await onConflict(error);
    } else errorMessage(error);
  } finally { sending=false; }
}
function confirmAction({name,text,extra,method='POST',path,payload,danger=false,phrase='',onConflict}) {
  if (session.pending) return errorMessage(Error('请在列表中核对未决请求，再开始新操作。'));
  const choice=input('',phrase);
  const cancel=action('取消',()=>{if(!sending)confirmBox.close();},'btn');
  const yes=action(name,()=>{
    if (phrase && choice.value!==phrase) throw Error('请输入匹配的条目编号。');
    return finish(()=>session.publish(method,path,payload),onConflict);
  },'btn '+(danger?'danger':'primary'));
  if (phrase) {
    yes.disabled=true;
    choice.autocomplete='off';
    choice.oninput=()=>yes.disabled=choice.value!==phrase;
  }
  confirmBox.replaceChildren(box('dialog-top',el('h2','',name)), box('dialog-body',
    para(text),extra,phrase && field('输入以下编号确认清除',choice),phrase && el('code','path-label',phrase)),
    box('dialog-end',alertBox(),box('actions',cancel,yes)));
  confirmBox.showModal();
  (phrase?choice:cancel).focus();
}
function signalEntry(e,type,vote) {
  if (vote) {
    confirmAction({name:'提交反馈',text:'将「'+e.title+'」的个人反馈记为「'+votes[vote]+'」。每个账号保留最近一票。',
      path:pathFor(e)+'/feedback',payload:{vote}});
  } else {
    const why=select(Object.entries(reasons));
    dialog('举报条目',box('dialog-body',para(e.title),field('举报原因',why),para('管理员将看到举报类型和票数。')),
      action('提交举报',()=>finish(()=>session.publish('POST',pathFor(e)+'/report',{reason:why.value})),'btn primary'));
  }
}
const commands={
  hide:['隐藏条目','条目将退出共享浏览和检索。管理员可以恢复。'],
  restore:['恢复展示','这条内容将重新对'+audience+'可见。'],
  undo:['撤销合并','将恢复双方的原编号与反馈归属。存在后续编辑或反馈时将停止。'],
  rollback:['回滚版本','将用选定版本的正文生成新版本，保留现有历史。'],
  transfer:['转交维护','原编号和贡献记录会保留。'],
  purge:['彻底清除','将清除正文、相关版本、合并来源及已采纳附注。此操作无法回滚，离线设备将在下一次同步时移除内容。']
};
function moderate(e,command,data={}) {
  const [name,desc]=commands[command];
  confirmAction({name,text:'「'+e.title+'」 v'+e.version+'。'+desc,
    extra:data.version?para('目标版本 v'+data.version):data.to?para('新的维护人 · '+data.to):null,
    danger:command==='purge' || command==='hide',phrase:command==='purge'?e.id:'',
    path:'/v1/admin/'+command,payload:{id:e.id,base:e.version,...data}});
}
function more(e) {
  const controls=box('dialog-body menu');
  const visible=e.state==='live';
  const command=(name,fn,destructive=false)=>controls.append(action(name,fn,'menu-link'+(destructive?' destructive':'')));
  if (visible && !e.accepted && !e.target && (e.author===session.account||admin())) {
    const others=filtered('all').filter(r=>r.id!==e.id && (admin()||r.author===session.account));
    if (others.length) command('合并其他条目',()=>{
      const source=select(others.map(r=>[r.id,r.title+' · v'+r.version]));
      dialog('选择合并来源',box('dialog-body',para('保留「'+e.title+'」的编号。请在编辑器中核对并合并内容，再确认发布。'),
        field('并入此处的条目',source)),action('核对正文',()=>editor(e,{merge:session.entries.get(source.value)}),'btn primary'));
    });
  }
  if (admin()) {
    if (visible) command('隐藏条目',()=>moderate(e,'hide'));
    if (e.state==='hidden') command('恢复展示',()=>moderate(e,'restore'));
    if (visible && session.admin.merges.some(m=>m.id===e.id)) command('撤销合并',()=>moderate(e,'undo'));
    if (visible && !e.accepted) command('转交维护权',()=>{
      const options=session.admin.maintainers.filter(n=>n!==e.author);
      if (!options.length) throw Error('没有其他可接收维护权的活跃成员。');
      const next=select(options.map(n=>[n,n]));
      dialog('转交维护权',box('dialog-body',para(e.title),field('接收成员',next)),
        action('下一步',()=>moderate(e,'transfer',{to:next.value}),'btn primary'));
    });
  }
  if (e.canWithdraw) command('撤回条目',()=>confirmAction({
    name:'确认撤回',text:'「'+e.title+'」 v'+e.version+' 将退出共享检索。保留历史记录，原编号不再展示正文。',
    method:'DELETE',path:pathFor(e),payload:{base:e.version},danger:true}),true);
  if (admin() && !e.accepted) command('彻底清除',()=>moderate(e,'purge'),true);
  if (!controls.childElementCount || (visible && !e.canWithdraw && e.author===session.account)) {
    controls.append(para(e.accepted?'已采纳的附注随原文保留。':e.author===session.account?'此条目含其他成员贡献，不能单方撤回。可联系管理员隐藏或转交。':'可在原条目下添加补充或更正。'));
  }
  dialog('更多操作',controls,action('关闭',dismiss));
}

function comparison(before,after) {
  const content=box('comparison');
  for (const [key,label] of [['title','标题'],['tags','标签'],['scope','适用条件']]) {
    const fmt=r=>key==='tags'?r.tags.join('、'):r[key];
    if (fmt(before)!==fmt(after)) content.append(para(label+' · '+(fmt(before)||'无')+' → '+(fmt(after)||'无')));
  }
  content.append(renderDiff(before.content,after.content));
  return content;
}
async function versions(e) {
  const s=session, current=active;
  const data=await s.request(pathFor(e)+'?history=1');
  if (s!==session || current!==active) return;
  const items=data.versions;
  const choices=items.map(row=>[String(row.version),'v'+row.version+' · '+row.author+(row.agent?' · Agent 代写':'')]);
  const old=select(choices), next=select(choices);
  if (items.length>1) old.selectedIndex=1;
  const view=box('history-content');
  const picker=box('compare-picker',field('查看版本',old));
  const footer=box('actions');
  const redraw=()=>{
    const a=items[old.selectedIndex], b=items[next.selectedIndex];
    view.replaceChildren(a===b ? md(a.content) : comparison(a,b));
    footer.replaceChildren(action('关闭',dismiss));
    if (admin() && !s.locked && e.state==='live' && !e.accepted && a.version<e.version) {
      footer.prepend(action('回滚到 v'+a.version,()=>moderate(e,'rollback',{version:a.version}),'btn','history'));
    }
  };
  if (items.length>1) picker.append(icon('right'),field('对比版本',next),action('只看原文',()=>{next.value=old.value;redraw();},'bare'));
  else picker.append(para('当前只有一个版本。'));
  old.onchange=next.onchange=redraw;
  dialog('版本历史',box('dialog-body',para(e.title),picker,view),footer,true);
  redraw();
}

function editor(existing, {kind='article',target,merge,accept}={}) {
  if (session.pending) return errorMessage(Error('请在列表中核对未决请求后再编辑。'));
  let source=existing;
  const extra=merge||accept;
  const original=existing?.content||'';
  const title=input(existing?.title||'',target?'一句话概括这条附注':'输入知识标题');
  title.maxLength=300;
  const tags=input(existing?.tags.join('，')||'','用逗号分隔');
  const condition=input(existing?.scope||'','硬件、版本或其他限制');
  const content=Object.assign(el('textarea'),{
    value:original+(extra?'\n\n## '+extra.title+'\n\n'+extra.content:''),
    placeholder:'在这里输入 Markdown 正文…',spellcheck:false
  });
  const write=box('draft',
    field('标题',title),box('two',field('标签',tags),field('适用条件',condition)),field('正文 · Markdown',content));
  const titleLine=merge?'合并条目':accept?'采纳附注':existing?'编辑条目':target?'添加'+kindName(kind):'新建知识';
  const preview=box('preview');
  const count=span('size');
  const textSize=()=>new TextEncoder().encode(content.value).length;
  const notice=box('editor-notice');
  const bar=box('tabs');
  const buttons=box('actions');
  const getArticle=()=>({
    title:title.value.trim(),scope:condition.value.trim(),
    kind:existing?.kind??kind,
    tags:[...new Set(tags.value.split(/[,，]/).map(v=>v.trim()).filter(Boolean))],
    content:content.value,...((existing?.target||target) && {target:existing?.target||target.id})
  });
  const selectTab=tab=>{
    for (const btn of bar.querySelectorAll('button')) btn.setAttribute('aria-pressed',String(btn.textContent===tab));
    write.hidden=tab!=='编辑';
    preview.hidden=!write.hidden;
    if (write.hidden) preview.replaceChildren(tab==='预览'?md(content.value):comparison(source,getArticle()));
  };
  function countText() {
    count.textContent=(textSize()/1024).toFixed(1)+' / 128 KiB';
    count.classList.toggle('destructive',textSize()>131072);
  }
  write.oninput=()=>{dirty=true;countText();};
  for (const tab of ['编辑','预览',...(existing?['查看差异']:[])]) bar.append(action(tab,()=>selectTab(tab),'bare'));
  bar.append(count);
  const context=target?'关联「'+target.title+'」':extra?'已将「'+extra.title+'」的内容附在末尾，请去重并核对后再发布。':'';
  const body=box('dialog-body editor',context && box('banner',context),notice,bar,write,preview);
  const onConflict=async error=>{
    if (!source) return errorMessage(error);
    const remote=await session.request(pathFor(source));
    if (!modal.open || !body.isConnected) return;
    if (remote.version===source.version || remote.state!=='live') return errorMessage(error);
    notice.replaceChildren(box('banner','原文已更新至 v'+remote.version+'。当前改稿仍在，请核对后手动合并。',
      action('核对最新差异',()=>{
        write.hidden=true;preview.hidden=false;
        preview.replaceChildren(comparison(remote,getArticle()),action('已核对，基于 v'+remote.version+' 继续编辑',()=>{
          source=remote;
          selectTab('编辑');
          notice.replaceChildren(para('已改用 v'+source.version+' 作为基准，请保留其他成员的新内容。'));
        },'btn'));
      },'bare')));
    notice.scrollIntoView();
  };
  const submit=()=>{
    const a=getArticle();
    if (!a.title || !a.content.trim()) throw Error('请填写标题和正文。');
    if (textSize()>131072) throw Error('正文超过 128 KiB，请按主题拆分。');
    const issue=sharingIssue([a.title,a.scope,...a.tags,a.content].join('\n'));
    if (issue) throw Error(issue);
    const payload={...a,...(source && {base:source.version}),
      ...(merge && {merge:merge.id,mergeBase:merge.version}),...(accept && {accept:accept.id,acceptBase:accept.version})};
    const similar=filtered('all').filter(r=>r.title===a.title && r.id!==source?.id);
    confirmAction({name:'确认发布',text:'「'+a.title+'」将对'+audience+'可见。'+(source?'基于 v'+source.version+' 更新。':''),
      extra:box('',context && para(context),similar.length>0 && !target && para('已有同名条目，请先核对是否重复。'),tagsOf(a)),
      method:source?'PUT':'POST',path:source?pathFor(source):'/v1/entries',payload,onConflict});
  };
  buttons.append(action('取消',dismiss),action('发布',submit,'btn primary'));
  dialog(titleLine,body,buttons,true);
  selectTab('编辑');
  countText();
  (existing?content:title).focus();
}
