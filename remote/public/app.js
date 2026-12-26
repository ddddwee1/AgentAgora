import { approvalParts, chatLayout, goalWork, modelLoad, rosterGroups, sameTitle, sections, sectionOf, taskGroups, taskTone } from './work.js';
import { stateReceiver } from './sync.js';
import { bindEditor, chatDestination, tidy } from './composer.js';
import { createOutbox } from './outbox.js';
import { lexer } from './marked.js';
import { createMarkdown, completionNote } from './markdown.js';

// ── DOM & UI Primitives ──────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
// Dark, light, or as the system says. The address bar follows the page.
const themeKey = 'agora.theme';
// The choice also lives here, for a browser that keeps nothing.
let themeChoice = (() => { try { return localStorage.getItem(themeKey) || 'system'; } catch { return 'system'; } })();
const savedTheme = () => themeChoice;
function applyTheme(choice = savedTheme()) {
  themeChoice = choice;
  if (choice === 'dark' || choice === 'light') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  const color = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
  if (color) document.querySelector('meta[name=theme-color]')?.setAttribute('content', color);
}
applyTheme();
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => applyTheme());
const markdown = createMarkdown(lexer, el);
const icons = {
  eye: 'M2 12 Q12 -4 22 12 Q12 28 2 12Z M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  menu: 'M3 6h18M3 12h18M3 18h18',
  layers: 'm12 3 10 5-10 5L2 8z M2 12l10 5 10-5M2 16l10 5 10-5',
  logout: 'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',
  help: 'M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0 M9 9a3 3 0 1 1 5 2.2Q12 12 12 14m0 3v.1',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M6 18 18 6',
  search: 'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0m-2 5 6 6',
  sliders: 'M3 7h6m4 0h8M3 17h9m4 0h5M13 7a2 2 0 1 0-4 0 2 2 0 1 0 4 0m3 10a2 2 0 1 0-4 0 2 2 0 1 0 4 0',
  panel: 'M3 4h18v16H3zM15 4v16',
  command: 'M10 10V6a3 3 0 1 0-3 3h10a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H7a3 3 0 1 0 3 3z',
  clock: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0m-9-5v5l4 2',
  send: 'M12 20V4m-7 7 7-7 7 7',
  play: 'M6 4v16l14-8z',
  team: 'M15 8a4 4 0 1 0-8 0 4 4 0 1 0 8 0M3 21v-2a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v2M18 5q5 3 0 6m1 4q3 1 3 5',
  branch: 'M6 3v13m3 2a3 3 0 1 0-6 0 3 3 0 1 0 6 0M20 6a3 3 0 1 0-6 0 3 3 0 1 0 6 0m-3 3q0 9-8 9',
  chief: 'm3 6 4 5 5-8 5 8 4-5-3 11H6zm3 15h12',
  pm: 'M4 6h16v14H4zM9 6V3h6v3M4 12h16M12 11v3',
  worker: 'm7 6-6 6 6 6m10-12 6 6-6 6M14 3l-4 18',
  folder: 'M2 5h7l3 3h10v12H2Z',
  chat: 'M3 4h18v13H9l-6 4zM8 9h8M8 13h4',
  spark: 'm11 3 2.5 7 7 2.5-7 2.5L11 22l-2.5-7-7-2.5 7-2.5zM19 2v5m-2.5-2.5h5',
  claude: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4',
  shield: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 1 0 10 0M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_ATTRS = { viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '1.7' };
function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries(SVG_ATTRS)) svg.setAttribute(k, v);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', icons[name] || icons.spark);
  svg.append(path);
  return svg;
}
for (const item of document.querySelectorAll('[data-icon]')) item.append(icon(item.dataset.icon));

function el(tag, cls = '', ...children) {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
  return node;
}
const div = (cls, ...children) => el('div', cls, ...children);
const p = (text, cls = '') => el('p', cls, text);
const tag = (text, tone = '') => el('span', tone ? 'tag ' + tone : 'tag', text);
const stack = (title, sub, subCls = '') => div('stack', el('b', '', title), el('small', subCls, sub));
const field = (label, control) => el('label', 'field', label, control);
const gap = () => el('span', 'spacer');
const select = (opts, value, props) => Object.assign(el('select', '', ...opts.map(([l, v]) => new Option(l, v))), { value, ...props });
const button = (label, onClick, cls = '', image) => Object.assign(el('button', cls, image && icon(image), label), { type: 'button', onclick: onClick });
const listButton = (title, sub, onClick, image, cls = 'listBtn', subCls = '') => button(stack(title, sub, subCls), onClick, cls, image);

let noticeTimer;
function notify(text, failure = false) {
  Object.assign($('notice'), { textContent: text, className: failure ? 'danger' : '', hidden: false });
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($('notice').hidden = true), 4000);
}
function modal(title, ...body) {
  $('modalTitle').textContent = title;
  $('modalBody').replaceChildren(...body.filter(node => node != null && node !== false));
  if (!$('modal').open) $('modal').showModal();
}
const closeModal = () => $('modal').close();
$('dismiss').onclick = closeModal;
function confirmAction(title, description, callback, label = '确认执行') {
  modal(title, p(description), div('actions', gap(), button('取消', closeModal, 'secondary'), button(label, () => {
    closeModal();
    callback();
  }, 'primary')));
}
const confirmBtn = (label, title, desc, fn, cls = '', image, okLabel) => button(label, () => confirmAction(title, desc, fn, okLabel), cls, image);

// ── Static Maps & Formatters ─────────────────────────────────────────────────
const TASK_LABELS = {
  pending: '排队中', ready: '已派单', running: '执行中', waiting_dependency: '等待协作',
  awaiting_human: '等答复', awaiting_review: '待补交付', paused: '已暂停', needs_reconciliation: '待核对',
  succeeded: '已交付', failed: '失败', timed_out: '已超时',
  cancelled: '已取消',
};
const taskLabel = (task) => task.status === 'ready' && task.queueReason ? '排队中' : task.statusLabel ?? TASK_LABELS[task.status];
const ACTIVE_STATUSES = new Set(['running', 'awaiting_human', 'ready', 'pending', 'waiting_dependency', 'awaiting_review']);
const WORKTREE_PHASES = { preparing: '准备依赖', writing: '独立副本', approved: '待合并', verifying: '验证合并版本' };
const TURN_EVENTS = { started: '开始处理', completed: '本轮结束', failed: '本轮失败', cancelled: '已取消' };
const STAGE_NAMES = {
  build: '构建', test: '测试', package: '打包', stage: '验证镜像', publish: '发布代码', drain: '等待轮次结束',
  switch: '重启', check: '验证本机', deploy: '切换远端', verify: '核验公网版本',
  rollback: '回滚', done: '完成', failed: '升级未完成',
};
const ROLE_NAME = { chief: 'Chief', pm: 'PM', worker: 'Worker', codex: 'Codex', gemini: 'Gemini', claude: 'Claude' };
const ENGINE_NAME = { 'agy-acp': 'Gemini', 'codex-app-server': 'Codex', 'claude-code': 'Claude' };
/** The engine default in the workspace's profiles. */
const profileOf = (adapter) => adapter === 'agy-acp' ? 'gemini' : adapter === 'claude-code' ? 'claude' : 'codex';
const HINTS = {
  auto: '描述目标，@ 指定成员，/ 查看命令…',
  inspect: '描述需要分析或审核的内容，不修改文件…', message: '给选中的成员补充指令…',
  setup: '描述团队分工，留空让 Chief 分析目录…', command: '输入工作区命令，例如 /model list',
};
const name = (id) => (id === 'chief' ? 'Chief' : id);
const modelFor = (id) => state.models?.find((m) => m.agentId === id);
const nodeFor = (id) => state.orgNodes.find((m) => m.agentId === id);
const statusText = (n) => (!n.active ? '停用' : n.running ? '执行中' : n.resident ? '空闲' : '休眠');
const currentProject = () => nodeFor(agent)?.projectId || state.orgNodes.find((n) => n.projectId)?.projectId || 'main';
const nearBottom = (area) => area.scrollHeight - area.scrollTop - area.clientHeight < 85;
const modelName = (m) =>
  m.model
    .replace(/^gemini-4-(neon|carbon|hydrogen)-(low|medium|high|xhigh|max)$/, (_, f) => 'Gemini 4 ' + f[0].toUpperCase() + f.slice(1))
    .replace(/^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/, (_, v, f) => 'GPT-' + v + ' ' + f[0].toUpperCase() + f.slice(1))
    .replace(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/, (_, f, major, minor) => f[0].toUpperCase() + f.slice(1) + ' ' + major + (minor ? '.' + minor : ''));
const modelLabel = (m) => (m?.model ? [modelName(m), m.effort, m.pending && '下轮生效'].filter(Boolean).join(' · ') : '尚未载入');

// ── Sign-In Orb Animation ────────────────────────────────────────────────────
// Project latitude rings onto a tilted sphere. Stop animation after sign-in.
const canvas = $('orb');
const ctx = canvas.getContext('2d');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let animation, tilt = 0, lastDraw = 0;

function resize() {
  const scale = Math.min(2, devicePixelRatio);
  Object.assign(canvas, { width: canvas.clientWidth * scale, height: canvas.clientHeight * scale });
  lastDraw = 0;
  if (reduced.matches) draw(0);
}
function draw(time) {
  if ($('entry').hidden) return;
  if (!reduced.matches) animation = requestAnimationFrame(draw);
  if (time && time - lastDraw < 42) return;
  lastDraw = time;
  const w = canvas.width, h = canvas.height, compact = innerWidth <= 760;
  const radius = Math.min(w * 0.288, h * (compact ? 0.33 : 0.265));
  if (radius < 1) return;
  ctx.resetTransform();
  ctx.clearRect(0, 0, w, h);
  ctx.translate(w * (compact ? 0.64 : 0.5), h * (compact ? 0.57 : 0.495));
  ctx.scale(radius, radius);

  const phi = time * 0.00013 + tilt;
  const colors = ['#73f5df', '#81acff', '#b59bff'];
  const orbit = (i) => [1.51 + i * 0.048, 0.65 + i * 0.08, i * 1.04 - 0.44];
  const grad = (g, stops) => {
    for (const [o, c] of stops) g.addColorStop(o, c);
    return g;
  };
  const arc = (x, y, r, color, stroke = false) => {
    ctx[stroke ? 'strokeStyle' : 'fillStyle'] = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx[stroke ? 'stroke' : 'fill']();
  };

  ctx.fillStyle = grad(ctx.createRadialGradient(-0.42, -0.61, 0, 0, 0, 1.36), [[0, '#47d9d320'], [0.68, '#5a65fa18'], [1, '#26346200']]);
  ctx.fillRect(-2, -2, 4, 4);
  for (let i = 0; i < 230; i++) {
    const x = 2.5 * Math.sin(i * 57.43), y = 2.4 * Math.sin(i * 282.97);
    if (x * x + y * y > 1.2) arc(x, y, i % 9 ? 0.002 : 0.004, '#a7bdff66');
  }
  ctx.lineWidth = 0.004;
  for (let j = 0; j < 3; j++) {
    const [rx, ry, rot] = orbit(j);
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, rot, 0, Math.PI * 2);
    ctx.strokeStyle = colors[j] + '48';
    ctx.stroke();
  }
  ctx.save();
  ctx.rotate(0.36);
  const sphere = grad(ctx.createLinearGradient(-0.8, -0.8, 0.9, 0.8), [[0, colors[0]], [0.48, '#59cbfd'], [1, colors[2]]]);
  for (let i = -42; i <= 42; i++) {
    const a = (i * Math.PI) / 86, r = Math.cos(a), y = Math.sin(a), count = Math.round(152 * r);
    for (let j = 0; j < count; j++) {
      const b = (j * 2 * Math.PI) / count + phi + 0.32 * Math.sin(y * 6 - phi);
      const wave = 1 + 0.032 * Math.sin(a * 13 + 3 * b + phi) * Math.cos(a * 4);
      const x = r * Math.sin(b) * wave, z = r * Math.cos(b) * wave;
      ctx.globalAlpha = 0.12 + 0.82 * Math.max(0, z) + 0.3 * Math.pow(1 - Math.abs(z), 4);
      arc(x, 0.946 * y - 0.325 * z, 0.0048 + 0.0028 * Math.cos(a * 12 + 2 * b) + 0.001 * z, sphere);
    }
  }
  ctx.restore();
  for (let i = 0; i < 3; i++) {
    const [rx, ry, rot] = orbit(i);
    const b = phi * 0.66 + i * 1.9 + 0.17;
    const x = rx * Math.cos(b), y = ry * Math.sin(b);
    ctx.save();
    ctx.rotate(rot);
    ctx.shadowColor = colors[i];
    ctx.shadowBlur = 26;
    arc(x, y, 0.028, colors[i]);
    arc(x, y, 0.011, '#fff');
    ctx.shadowBlur = 0;
    arc(x, y, 0.056, colors[i] + '80', true);
    ctx.restore();
  }
}
window.addEventListener('resize', resize);
canvas.onpointermove = (e) => {
  if (!reduced.matches) tilt = (e.offsetX / canvas.clientWidth) * 0.5;
};

// ── State, Auth & Transport ──────────────────────────────────────────────────
const post = (route, body) => fetch('/api/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const cache = new Map();
const dirty = (slot, value) => {
  const key = JSON.stringify(value);
  if (cache.get(slot) === key) return false;
  cache.set(slot, key);
  return true;
};
const RESET_IDS = ['content', 'roster', 'summary', 'liveWork', 'identity', 'mobileMember', 'context', 'request', 'pending', 'unsent', 'modalBody'];
// Sent and not yet answered, by request ID. Each entry names its session. A lost connection or a restart of the computer
// keeps them: once the session is back, the page asks again and gets the result, and nothing runs twice.
const awaiting = new Map();
const mine = () => [...awaiting.values()].filter((entry) => entry.host === host);
const outbox = createOutbox({
  getItem: (key) => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
  removeItem: (key) => sessionStorage.removeItem(key),
});
let workspaces = new Map();
let receiveState = stateReceiver();
let socket, reconnect, host, state, agent, receiver, older, dismissedUpgrade;
let active = false, tab = 'chat', preview = false, handoff = false;

// A refresh restores the editor and its recipient. What was sent and not confirmed is in the outbox.
let release, resume, reloaded;
// Requests already announced, the session they belong to, and the tab's own title.
const title = document.title, alerted = new Set();
let alertsReady = false, alertSession;
const viewKey = 'agora.view';
try {
  const saved = JSON.parse(sessionStorage.getItem(viewKey));
  sessionStorage.removeItem(viewKey);
  if (saved?.until > Date.now()) {
    resume = saved.view;
    reloaded = saved.web;
    // A reload for a new version goes on announcing what arrives, and does not announce again what it did.
    if (saved.web && typeof saved.alerts?.session === 'string' && Array.isArray(saved.alerts.ids)) {
      for (const id of saved.alerts.ids) alerted.add(String(id));
      alertSession = saved.alerts.session;
      alertsReady = true;
    }
  }
} catch { /* Nothing saved, or storage is off: the page starts fresh. */ }
function remember() {
  if (!host) return;
  resume = { host, agent, receiver, tab, mode: $('mode').value, draft: $('draft').value };
}
// A refresh by hand keeps the draft and its recipient, as a refresh for a new version does.
let reloading = false;
addEventListener('pagehide', () => {
  if (reloading) return;
  remember();
  // What is open now, an empty draft included, so that no older draft comes back.
  if (resume) try { sessionStorage.setItem(viewKey, JSON.stringify({ view: resume, until: Date.now() + 120000 })); } catch { /* storage off: a reload starts fresh */ }
});
// A page that the browser kept and shows again goes on as it was. What it saved on leaving is not for later.
addEventListener('pageshow', (event) => {
  if (event.persisted) try { sessionStorage.removeItem(viewKey); } catch { /* storage off: nothing was saved */ }
});
function updateRelease(next) {
  release = next;
  const web = next?.web;
  if (!web || web === document.documentElement.dataset.web) return false;
  if (web === reloaded) {
    notify('网页版本尚未同步，请稍后刷新', true);
    return false;
  }
  remember();
  try {
    // The page may be between connections now, with no session open. The alerts belong to the last one announced.
    sessionStorage.setItem(viewKey, JSON.stringify({ web, view: resume, until: Date.now() + 120000,
      ...(alertsReady && alertSession && { alerts: { session: alertSession, ids: [...alerted] } }) }));
  } catch {
    notify('浏览器未允许保存草稿，请手动刷新加载新版', true);
    return false;
  }
  reloading = true;
  location.reload();
  return true;
}

function reset() {
  requestedReport = catalogRequest = libraryRequest = undefined;
  handoff = preview = false;
  receiveState = stateReceiver();
  host = state = agent = older = receiver = undefined;
  tab = 'chat';
  taskScope = ''; taskFilter = 'all';
  cache.clear();
  $('upgrade').hidden = $('upgradeProgress').hidden = $('notice').hidden = $('layout').hidden = true;
  $('waiting').hidden = false;
  $('upgradeAfter').checked = false;
  $('draft').value = $('query').value = $('notice').textContent = '';
  $('draft').style.height = '';
  $('mode').value = 'auto';
  closeModal();
  closePanels();
  for (const id of RESET_IDS) $(id).replaceChildren();
  document.title = title;
  $('unsent').hidden = true;
  noteUnsent(resume?.host);
  layoutControls();
}
function noteUnsent(id, others) {
  const count = outbox.due(id).length;
  $('unsentNote').hidden = !count;
  $('unsentNote').textContent = count + ' 项内容尚未送达，' + (others ? '原会话恢复后自动发送。也可在上方选择其他会话，再决定是否重发。' : '连上后自动发送');
}
function signIn() {
  resume = undefined;
  awaiting.clear();
  active = false;
  clearTimeout(reconnect);
  socket?.close();
  reset();
  $('workspace').hidden = true;
  $('entry').hidden = false;
  cancelAnimationFrame(animation);
  resize();
  draw(0);
}
function net(text, offline) {
  $('connection').textContent = text;
  $('network').classList.toggle('wait', offline);
}
function onSessions(list, next) {
  if (updateRelease(next)) return;
  if (host && !list.some(s => s.id === host)) { remember(); reset(); }
  const fmt = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  $('sessions').replaceChildren(...list.map((s) => new Option(`${s.workspace}  ·  ${fmt(s.since)}`, s.id)));
  workspaces = new Map(list.map((s) => [s.id, s.workspace]));
  if (!state?.offline) net('已连接', false);
  $('waitingTitle').textContent = '等待本机连接';
  if (!list.length) {
    $('sessions').append(new Option('暂无在线会话', ''));
    return reset();
  }
  if (resume && !list.some(s => s.id === resume.host)) {
    $('waitingTitle').textContent = '等待原会话重连';
    $('sessions').prepend(new Option('等待原会话重连', '', true, true));
    return noteUnsent(resume.host, true);
  }
  if (!host) selectSession(resume?.host ?? (list.find((s) => s.id === lastSession()) ?? list[0]).id);
  else $('sessions').value = host;
  if (list.find((s) => s.id === host)?.restarting) {
    handoff = true;
    closeModal();
    renderUpgrade();
  }
  // The list changes whenever a computer connects. What went into its old connection, or came out of it, may be lost.
  flush();
}

const WS_HANDLERS = {
  state(frame) {
    let b;
    try { b = receiveState(frame); }
    catch {
      receiveState = stateReceiver();
      send('watch', { agent, updates: true, rows: true });
      return;
    }
    if (!b?.orgNodes?.length) return;
    if (agent && b.agent !== agent && b.orgNodes.some((n) => n.agentId === agent)) return;
    state = b;
    // The first state after a restart or a change of session, or the first one over a new connection of the computer.
    // A result may have gone into the old one. Only now is it known whether the computer confirms requests.
    const back = handoff || !synced || b.revision === 1;
    handoff = false;
    synced = true;
    attempts = 0;
    net(b.offline ? '后台已断开' : '已连接', !!b.offline);
    agent = b.agent;
    renderUpgrade();
    $('layout').hidden = false;
    $('waiting').hidden = true;
    layoutControls();
    render();
    if (back) flush(true);
  },
  result(b) {
    if (libraryRequest && b.id === libraryRequest.id) return libraryRequest.done(b);
    if (b.library) return;
    if (b.report) {
      if (b.id === requestedReport) {
        const r = b.report;
        requestedReport = undefined;
        modal('任务交付', p(r.assignee + ' · ' + r.version, 'muted'), r.deliveryLabel && p(r.deliveryLabel), markdown(r.evidence || '暂无正文', true),
          r.review && el('h3', '', '验收意见'), r.review && markdown(r.review));
      }
      return;
    }
    if (catalogRequest && b.id === catalogRequest.id) return catalogRequest.done(b.catalog);
    if (b.catalog) return;
    const req = awaiting.get(b.id);
    if (b.accepted) {
      outbox.remove(b.id);
      return refreshComposer();
    }
    awaiting.delete(b.id);
    sentOver.delete(b.id);
    if (b.undelivered) {
      // An older computer confirms nothing, so its requests are kept only now that nobody has received this one.
      if (req && !outbox.has(b.id)) outbox.add(req);
      refreshComposer();
      return notify('正在重启，完成后自动发送');
    }
    outbox.remove(b.id);
    if (req?.args[0] === 'setup' && b.ok) preview = req.args.includes('--dry-run');
    if (b.refused && req?.draft) {
      // Nothing ran. The words go back to the editor, or stay beside it while it is in use.
      if ($('draft').value) outbox.add({ ...req, refused: b.message });
      else edit(req);
    }
    refreshComposer();
    notify(b.message, !b.ok);
  },
  history(b) {
    if (b.agent !== agent) return;
    older = b.before;
    const dividers = new Set(b.dividers);
    const items = b.entries.length
      ? b.entries.map((entry, i) => {
          const seq = entry.match(/^#\d+  /)?.[0] || '';
          return div(dividers.has(i) ? 'historyItem continuation' : 'historyItem',
            el('small', 'muted', seq.trim()), markdown(entry.slice(seq.length), !entry.startsWith('› ', seq.length)));
        })
      : [p('这一页没有该成员的对话')];
    modal('历史记录 · ' + name(agent), ...items, older ? button('更早记录', () => historyPage(), 'secondary', 'clock') : p('已经到达开头'));
  },
};

// ── Connection ───────────────────────────────────────────────────────────────
// A phone that changes its network keeps a socket that looks open. Only silence shows that the path is gone.
// How long an answer may take follows from what the link has shown so far: the time for the first full state and for the
// latest answers. Every loss by silence doubles it. Behind a large frame, which the relay announces, it can take longer.
const QUIET = 14000, PATIENCE = 3000, LONGEST = 60000, SLOWEST = 20; // bytes per millisecond
let heard = 0, patience = PATIENCE, attempts = 0, asked = 0, arrival = 0, question, synced;
const pace = (took) => { patience = Math.min(LONGEST, Math.max(PATIENCE, took * 2, patience / 2)); };
function check(now) {
  const ws = socket;
  if (!active) return;
  if (!ws) return now === true && connect();
  // An attempt that began on the old network does not come through.
  if (now === true && ws.readyState === WebSocket.CONNECTING && Date.now() - heard > 1500) return lost(ws);
  if (ws.readyState !== WebSocket.OPEN || question || (now !== true && Date.now() - heard < QUIET)) return;
  asked = Date.now();
  ws.send('{"type":"beat"}');
  question = setTimeout(() => {
    question = undefined;
    if (ws !== socket) return;
    patience = Math.min(patience * 2, LONGEST);
    lost(ws);
  }, Math.max(patience, state ? 0 : 12000, arrival - asked));
}
setInterval(check, 4000);
window.addEventListener('online', () => check(true));
window.addEventListener('offline', () => socket && lost(socket));
document.addEventListener('visibilitychange', () => { if (!document.hidden) check(true); });

async function lost(ws, code) {
  if (socket !== ws || !active) return;
  const refused = !ws.opened;
  socket = ws.onclose = undefined;
  clearTimeout(question);
  question = undefined;
  ws.close();
  remember();
  reset();
  $('sessions').replaceChildren();
  net('重新连接中', true);
  $('waitingTitle').textContent = '正在重新连接';
  if (code === 4001) return signIn();
  // Only a login that has ended keeps a connection from opening while the relay answers.
  if (refused) try {
    if ((await fetch('/api/session', { signal: AbortSignal.timeout?.(5000) })).status === 401) return signIn();
  } catch { /* The server is out of reach as well. Reconnecting goes on below. */ }
  if (active && !socket) reconnect = setTimeout(connect, attempts++ ? 3000 : 200);
}
function connect() {
  active = true;
  clearTimeout(reconnect);
  $('entry').hidden = true;
  $('workspace').hidden = false;
  cancelAnimationFrame(animation);
  net('连接中', true);
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ui');
  socket = ws;
  const started = heard = Date.now();
  arrival = 0;
  // Over a path that is gone even the attempt can hang for minutes.
  reconnect = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) lost(ws); }, 10000);
  ws.onopen = () => (ws.opened = true);
  ws.onmessage = (e) => {
    if (ws !== socket || !active) return;
    heard = Date.now();
    // The relay answers a new connection at once. How fast it did shows what this link can do now, whatever it did before.
    if (!ws.heard) {
      ws.heard = true;
      patience = Math.min(LONGEST, Math.max(PATIENCE, (heard - started) * 2));
    }
    if (question) {
      clearTimeout(question);
      question = undefined;
      pace(heard - asked);
    }
    const msg = JSON.parse(e.data);
    arrival = msg.bytes ? heard + Math.min(LONGEST, msg.bytes / SLOWEST) : 0;
    if (msg.type === 'sessions') return onSessions(msg.list, msg.release);
    if (msg.host && msg.host === host) WS_HANDLERS[msg.type]?.(msg.body);
  };
  ws.onclose = (e) => lost(ws, e.code);
}
function send(type, body) {
  const err = handoff && type !== 'watch' ? '正在重启，操作未发送' : !host || socket?.readyState !== WebSocket.OPEN ? '连接中断，操作未发送' : '';
  if (err) {
    notify(err, true);
    return false;
  }
  socket.send(JSON.stringify({ type, host, body }));
  return true;
}
// A refresh comes back to the session that was open.
const sessionKey = 'agora.session';
const lastSession = () => { try { return sessionStorage.getItem(sessionKey); } catch { /* storage off: no session to go back to */ } };
function selectSession(id) {
  // Another session's requests are not news: its first state only shows them. The same session again, as after a
  // reconnect, still announces what arrived in between.
  if (id !== alertSession) alertsReady = false;
  alertSession = id;
  reset();
  host = id;
  try { sessionStorage.setItem(sessionKey, id); } catch { /* storage off: a reload opens the first session */ }
  $('sessions').value = id;
  if (id === resume?.host) {
    ({ agent, receiver } = resume);
    tab = Object.hasOwn(TAB_VIEWS, resume.tab) ? resume.tab : 'chat';
    $('mode').value = resume.mode;
    $('draft').value = resume.draft;
    $('draft').dispatchEvent(new Event('input'));
  }
  resume = undefined;
  noteUnsent(id);
  synced = false;
  send('watch', { agent, updates: true, rows: true });
}
function selectAgent(id, destination = 'chat') {
  if (!nodeFor(id)) return;
  closePanels();
  closeModal();
  if (agent !== id) {
    older = undefined;
    if (!$('draft').value) receiver = null;
    agent = id;
    cache.delete('content');
    $('content').replaceChildren(div('muted', '正在加载对话…'));
    send('watch', { agent, updates: true, rows: true });
  }
  tab = destination;
  if (state.agent === agent) render();
  else renderRoster();
}
function action(args, target = agent, approval, draft) {
  const id = crypto.randomUUID();
  const body = { id, ack: true, args, agent: target, ...approval };
  if (new Blob([JSON.stringify(body)]).size > 31200) {
    notify('内容过长，请分段发送', true);
    return false;
  }
  return transmit({ id, body, args, draft });
}
function transmit(request) {
  if (!sendAction(request)) return false;
  const entry = { ...request, host, workspace: workspaces.get(host) };
  // An older computer confirms nothing. Its result is the only answer.
  if (state?.acks) outbox.add(entry);
  awaiting.set(entry.id, entry);
  refreshComposer();
  setTimeout(() => { if (awaiting.has(entry.id) && outbox.has(entry.id)) check(true); }, 4000);
  return true;
}
// One that has arrived is only asked for its result, by a computer that knows how to answer that. It does not run again.
// A few at a time, below the relay's limit, and not again over the same connection within a few seconds.
let flushing;
const sentOver = new Map(); // request ID → [socket, time]
function sendAction(entry) {
  if (!send('action', entry.body)) return false;
  sentOver.set(entry.id, [socket, Date.now()]);
  return true;
}
function flush(again = false) {
  clearTimeout(flushing);
  const recent = (entry) => { const [over, at] = sentOver.get(entry.id) ?? []; return !again && over === socket && Date.now() - at < 5000; };
  const asked = [...(state?.acks ? mine() : []), ...outbox.due(host)].filter((entry) => !recent(entry));
  const target = host, queue = [...new Map(asked.map((entry) => [entry.id, entry])).values()];
  const next = () => {
    if (!host || host !== target || handoff) return;
    for (const entry of queue.splice(0, 8)) if (sendAction(entry)) awaiting.set(entry.id, entry);
    refreshComposer();
    if (queue.length) flushing = setTimeout(next, 400);
  };
  next();
}
function edit({ draft, body }) {
  $('mode').value = draft.mode;
  $('draft').value = draft.text;
  receiver = state?.orgNodes.some((n) => n.agentId === body.agent) ? body.agent : undefined;
  resizeDraft();
}
// A form whose last word is free text. When it is refused, the text goes to the command editor.
function actionText(args, target) {
  const words = args.slice(0, -1).map((word) => /\s/.test(word) ? '"' + word + '"' : word);
  return action(args, target, { verbatim: true }, { mode: 'command', text: '/' + words.join(' ') + ' -- ' + args.at(-1) });
}
function historyPage(resetCursor = false) {
  if (resetCursor) older = undefined;
  send('history', { id: crypto.randomUUID(), before: older });
}

// ── Responsive Panels ────────────────────────────────────────────────────────
const mobile = matchMedia('(max-width:760px)');
const overlay = matchMedia('(max-width:1239px)');
function panelState() {
  const cls = $('layout').classList;
  $('menu').setAttribute('aria-expanded', String(cls.contains('showLeft')));
  $('details').setAttribute('aria-expanded', String(overlay.matches ? cls.contains('showRight') : !cls.contains('hideRight')));
}
function closePanels() {
  $('layout').classList.remove('showRight', 'showLeft');
  panelState();
}
function layoutControls() {
  const compact = mobile.matches && !$('layout').hidden;
  const header = document.querySelector('#workspace > header');
  const target = compact ? $('mobileOverview') : header;
  if ($('controls').parentElement !== target) target.append($('controls'));
  header.hidden = compact;
  panelState();
}
function toggleRight() {
  const opened = $('layout').classList.toggle(overlay.matches ? 'showRight' : 'hideRight');
  panelState();
  if (overlay.matches) {
    if (opened) $('right').scrollTop = 0;
    $(opened ? 'closeRight' : 'details').focus();
  }
}
const onMediaChange = () => {
  closePanels();
  layoutControls();
  if (state) render();
};
mobile.onchange = overlay.onchange = onMediaChange;

// ── View Renderers ───────────────────────────────────────────────────────────
function avatar(n) {
  // A worker shows its engine: Gemini and Claude apart from Codex.
  const engine = n.role === 'worker' ? modelFor(n.agentId)?.engineKind : undefined;
  const kind = engine === 'agy-acp' ? 'gemini' : engine === 'claude-code' ? 'claude' : n.role;
  return div('avatar ' + kind, icon(kind === 'gemini' ? 'spark' : kind),
    el('span', 'presence ' + (n.running ? '' : n.resident ? 'idle' : 'sleep')));
}
const memberView = (n, m, label = name(n.agentId)) => [avatar(n), stack(label, modelLabel(m))];
const heading = (title, btn) => div('heading', el('h3', '', title), gap(), btn);
const setTab = (next) => {
  tab = next;
  render();
};

function renderRoster() {
  const query = $('query').value.trim().toLowerCase();
  const list = state.orgNodes.filter((n) => (n.agentId + ' ' + modelLabel(modelFor(n.agentId))).toLowerCase().includes(query));
  if (!dirty('roster', [agent, list, state.models, state.retired])) return;
  $('teamSize').textContent = state.orgNodes.length;
  const rows = [];
  for (const [project, members] of rosterGroups(list)) {
    const epoch = members[0]?.epoch;
    if (project) rows.push(div('group', icon('folder'), project, epoch > 1 && tag('第 ' + epoch + ' 代')));
    for (const n of members) {
      const m = modelFor(n.agentId);
      const full = name(n.agentId);
      const label = project && full.startsWith(project + '/') ? full.slice(project.length + 1) : full;
      const node = button('', () => selectAgent(n.agentId, tab === 'models' ? 'models' : 'chat'),
        'person' + (agent === n.agentId ? ' active' : ''));
      node.title = [full, statusText(n), modelLabel(m), n.temporary && '临时'].filter(Boolean).join(' · ');
      node.setAttribute('aria-label',node.title);
      node.append(...memberView(n, m, label));
      if (n.temporary) node.append(tag('临时'));
      rows.push(node);
    }
  }
  if (state.retired?.length && !query) rows.push(el('details', 'pastMembers',
    el('summary', '', '已归档或暂停成员 · ' + state.retired.length), ...state.retired.map(id => p(id, 'muted'))));
  $('roster').replaceChildren(...(rows.length ? rows : [div('muted', '没有匹配的成员')]));
}
const elapsed = ms => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec>=3600) return Math.floor(sec/3600)+' 时 '+Math.floor(sec%3600/60)+' 分';
  return sec < 60 ? sec + ' 秒' : Math.floor(sec / 60) + ' 分 ' + sec % 60 + ' 秒';
};
const quantity = n => n == null ? '—' : n.toLocaleString();
function usageView(stats) {
  if (!stats) return null;
  return el('details', 'usage',
    el('summary', '', stats.turns + ' 轮 · 累计执行 ' + elapsed(stats.elapsedMs)),
    ...Object.entries(stats.engines).map(([engine, u]) =>
      div('meter', el('strong', '', engine + ' · ' + u.turns + ' 轮'),
        ...[['新增输入', u.freshInputTokens], ['缓存输入', u.cachedInputTokens], ['输出', u.outputTokens], ['推理', u.reasoningOutputTokens]].map(([label, value]) =>
          div('row', label, gap(), el('code', '', quantity(value)))),
        u.elapsedMs != null && div('row', '执行时间', gap(), el('code','',elapsed(u.elapsedMs))),
        u.contextUsedTokens != null && div('row', '上下文', gap(), el('code', '',
          quantity(u.contextUsedTokens) + ' / ' + quantity(u.contextWindowSize))))),
    p('推理量单列，不重复加入输出。引擎未报告时显示 —。', 'muted'));
}

function showTasks(filter = 'all') {
  closePanels();
  taskScope = state.goal?.waveId || '';
  taskFilter = filter;
  setTab('tasks');
}

function openRequest(t) {
  const input = state.pendingUserInputs.find(q => q.taskId === t.taskId);
  if (input) return openReply(input);
  if (modelFor(t.assignee)?.hold?.waveId === t.waveId) return selectAgent(t.assignee,'models');
  openTask(t);
}

// The narrow layout and a collapsed sidebar share this one-line summary.
function showLiveWork(work) {
  const { running, requests, waiting, issues } = work;
  const strip = $('liveWork'), badge = $('badge');
  badge.hidden = !requests.length;
  badge.textContent = requests.length || '';
  for (const extra of document.querySelectorAll('.navBadge')) Object.assign(extra, { hidden: !requests.length, textContent: requests.length || '' });
  badge.parentElement.setAttribute('aria-label', '任务' + (requests.length ? '，当前目标有 ' + requests.length + ' 项待处理' : ''));
  const parts = [];
  if (running.length) parts.push(button(running.length + ' 项执行中', () => showTasks('running'), 'shortLive'));
  else if (waiting.length) parts.push(button(waiting.length + ' 项等待中', () => showTasks('waiting'), 'shortWait'));
  if (requests.length) {
    const label = requests.every(t => t.status === 'awaiting_human') ? ' 项等你答复' : ' 项待处理';
    parts.push(button(requests.length + label, () => requests.length === 1 ? openRequest(requests[0]) : showTasks('attention'), 'warn'));
  } else if (issues.length) {
    const failed = issues.some(t => taskTone(t) === 'danger');
    parts.push(button(issues.length + ' 项有例外', () => showTasks('attention'), failed ? 'danger' : 'warn'));
  }
  const live = !parts.length && Object.keys(state.activity ?? {}).find(id => nodeFor(id));
  if (live) parts.push(button(name(live)+' · '+state.activity[live].phase, () => selectAgent(live), 'shortLive'));
  strip.hidden = !parts.length;
  strip.replaceChildren(...parts, gap(), button('详情 ›', () => live ? selectAgent(live) : showTasks(), 'openWork'));
}
setInterval(() => {
  if (!document.hidden && state && host) { refreshGoalTime(); updateTaskActivity(); }
}, 5000);

let requestedReport;
function briefTitle(title) {
  const line = title.replace(/\s+/g, ' ').trim();
  return line.length > 100 ? line.slice(0, 99) + '…' : line;
}
function taskCard(task) {
  const title = briefTitle(task.title);
  const live=task.status==='running' && (state.activity?.[task.assignee] ?? task.activity);
  const body=task.acceptanceCriteria && task.acceptanceCriteria.startsWith(task.title.replace(/…$/,'')) ? task.acceptanceCriteria : task.title;
  const showReport = () => {
    requestedReport = crypto.randomUUID();
    if (!send('history', {id: requestedReport, reportTaskId: task.taskId})) requestedReport = undefined;
  };
  const question = state.pendingUserInputs.find(q => q.taskId === task.taskId);
  const taskCmd = (title, verb) => confirmBtn(title, title, task.title, () => action(['task', verb, task.taskId]));
  return div(
    'tile',
    div('cardHead', tag(taskLabel(task), taskTone(task)), el('b', '', title)),
    body !== title && el('details', '', el('summary', '', '完整任务'), p(body)),
    live && p(live.phase+' · 已运行 '+elapsed(Date.now()-live.since)+' · '+elapsed(Date.now()-live.at)+'前更新'),
    p(task.assignee),
    task.queueReason && p(task.queueReason, 'warn'),
    task.resource && p([task.resource.name, task.resource.access==='shared'?'共享':'独占', task.resource.held?'占用中':'未占用'].join(' · ')),
    task.summary && !task.deliveryState && p(task.summary,'muted'),
    task.repoWrite === false && !task.readOnly && tag('本地仓库只读 · 独立临时目录'),
    task.requestedBy && p('委派人 · ' + task.requestedBy, 'muted'),
    task.deliveryLabel && p(task.deliveryLabel),
    task.fileCount != null && p('可识别变更 · ' + task.fileCount + ' 个文件'),
    task.lastCheck && p(task.lastCheck.name + (task.lastCheck.ok ? ' 通过' : ' 失败') + (task.lastCheck.reused ? ' · 复用' : '')),
    usageView(task.progress),
    task.startupError && p(task.startupError, 'danger'),
    task.turnError && p(task.turnError, 'danger'),
    task.replacedBy && p('关联后续任务 '+task.replacedBy),
    task.coverageReason && p('补交依据  '+task.coverageReason),
    task.resumeOwner && p('接续时只唤醒负责人，保留已交付结果。'),
    task.readOnly && tag('只读任务'),
    task.worktree && p(`${task.worktree.id} · ${WORKTREE_PHASES[task.worktree.phase]}`),
    task.worktree?.issue && p(task.worktree.issue, 'warn'),
    body !== task.acceptanceCriteria && p('验收要求  ' + (task.acceptanceCriteria || '未指定')),
    el('small', '', `${task.taskId} · ${task.waveId}`),
    div(
      'actions',
      question && button('回答问题', () => openReply(question), 'warn'),
      task.deliveryState && button('查看交付', showReport),
      button('查看执行人', () => selectAgent(task.assignee)),
      button('补充要求', () => { closeModal(); selectAgent(task.assignee); compose('message'); }, 'secondary'),
      button('查看改动', () => action(['changes', '--project', task.projectId], task.assignee), 'secondary'),
      task.resumeOwner && confirmBtn('接续原目标', '接续原目标', task.title, () => action(['task', 'resume', task.taskId, '--run'], task.assignee)),
      task.status === 'paused' && taskCmd('恢复', 'resume'),
      ...(ACTIVE_STATUSES.has(task.status) ? [taskCmd('暂停', 'pause'), taskCmd('取消任务', 'cancel')] : []),
      !task.resumeOwner && !task.startupError && !task.turnError && confirmBtn('继续目标', '继续执行', task.waveId, () => action(['auto', '--wave', task.waveId], 'chief')),
    ),
  );
}
// The desktop computes counts before paging. Only age needs a local clock.
function refreshGoalTime() {
  const g=state?.goal, clock=$('summary').querySelector('.goalTime');
  if (!g || !clock) return;
  let at=g.updated;
  for (const task of state.tasks ?? []) {
    if (task.waveId===g.waveId && task.status==='running')
      at=Math.max(at,state.activity?.[task.assignee]?.at ?? task.activity?.at ?? 0);
  }
  const now=Date.now();
  clock.textContent=elapsed((g.open?now:g.updated)-g.started)+(g.open?' · '+elapsed(now-at)+'前更新':'');
}
function goalCard(g, tasks) {
  const root = tasks.find(t => t.taskId === g.rootId);
  const meter = Object.assign(el('progress','goalMeter'), {max:g.total, value:g.delivered});
  meter.setAttribute('aria-label','本目标已交付任务');
  const tone = g.label === '失败' ? 'danger' : g.exceptions || ['待处理','有例外'].includes(g.label)
    ? 'warn' : g.open && g.active ? 'good' : '';
  return div('goalCard',
    div('row', root ? button(g.title, () => openTask(root), 'goalTitle') : el('h3','goalTitle',g.title),
      el('small',tone,g.label)),
    div('row meterLabel', '已交付', gap(), el('b','',g.delivered+' / '+g.total)), meter,
    div('row goalMeta', el('small','goalTime'), gap(), button('查看全部 ›', () => showTasks(), 'allWork')),
    (g.history || g.exceptions) ? el('small','muted',[g.history,g.exceptions && g.exceptions+' 份验收有例外'].filter(Boolean).join(' · ')) : null);
}

function workLink(t) {
  const live = t.status === 'running' && (state.activity?.[t.assignee] ?? t.activity);
  const tone = taskTone(t);
  const row = button(div('sideInfo',
    div('row', div('tinyDot '+tone), el('b','',name(t.assignee)), gap(),
      el('span','phase '+tone, live?.phase || taskLabel(t))),
    el('small','',t.queueReason || briefTitle(t.title))), () => openTask(t), 'sideItem');
  row.title = [t.title,t.queueReason].filter(Boolean).join(' · ');
  if (live) row.dataset.liveTask = t.taskId;
  return row;
}

function renderSummary() {
  const {scheduler:s, goal, tasks = [], usage, activity} = state;
  if (!dirty('summary', [s, tasks, goal, usage, activity, state.models])) return;
  const work = goalWork(tasks,goal);
  showLiveWork(work);
  const {requests, running, rows} = work;
  const expanded = $('summary').querySelector('.usage')?.open;
  $('overviewTitle').textContent = goal ? '当前目标' : '工作区概览';
  const busy = s.daemon?.execution ?? s.execution;
  const active = running.length ? running.length+' 项执行中' : work.waiting.length ? work.waiting.length+' 项等待中' : '';
  const items = rows.slice(0,5);
  const rest = rows.length - items.length;
  $('summary').replaceChildren(
    ...(goal ? [goalCard(goal,tasks)] : []),
    ...requests.slice(0,2).map(t=>button(div('sideInfo',
      div('row',icon('chat'),el('strong','',t.status==='awaiting_human'?'等你答复':taskLabel(t)),gap(),el('span','',name(t.assignee))),
      div('row',el('b','',briefTitle(t.title)),gap(),icon('arrow'))),
      () => openRequest(t), 'needsYou')),
    ...(requests.length>2 ? [button('查看全部 '+requests.length+' 项待处理',()=>showTasks('attention'),'moreWork')] : []),
    ...(items.length ? [div('sectionLabel row',goal?.open ? '协作进度' : '任务记录',gap(),el('small',running.length?'good':'',active)),
      ...items.map(workLink)] : []),
    ...(rest ? [button('另有 '+rest+' 项 ›',()=>showTasks(),'moreWork')] : []),
    button(div('row',icon('sliders'),el('b','',s.daemon?'本机负载':'工作区负载'),gap(),
      el('span','','执行 '+busy.active+' / '+busy.limit), '›'),
      ()=>{closePanels();setTab('resources');},'sideLoad'),
    usageView(usage) ?? '');
  refreshGoalTime();
  const details = $('summary').querySelector('.usage');
  if (expanded && details) details.open = true;
}
let catalogRequest;
$('modal').addEventListener('close', () => { catalogRequest = undefined; });
function inviteReviewer(choice) {
  const projects = [...new Set(state.orgNodes.filter(n => n.projectId && n.active).map(n => n.projectId))].map(id => [id, id]);
  if (!projects.length) return modal('邀请审阅者', p('请先配置活跃的项目。'));
  const project = select(projects, currentProject());
  if (!project.value) project.selectedIndex = 0;
  const item = Object.assign(el('input'), { placeholder: '例如 design-plan', maxLength: 200 });
  const instructions = Object.assign(el('textarea'), { rows: 4, maxLength: 8000, placeholder: '请检查方案的风险并给出改进建议…' });
  const launch = () => {
    const text = instructions.value.trim();
    if (!text) return instructions.focus();
    const args = ['consult', project.value];
    if (choice) args.push('--adapter', choice.adapter, '--model', choice.model, '--effort', choice.effort);
    if (item.value.trim()) args.push('--item', item.value.trim());
    if (actionText([...args, text], 'chief')) { closeModal(); selectAgent('chief'); }
  };
  modal('邀请审阅者', p('本次只读审阅直接交给 Chief 验收。', 'muted'),
    div('modelPreview', el('code', '', choice?.model ?? '沿用项目预设'), choice && tag(choice.effort, 'good')),
    field('项目', project), field('审阅要求', instructions), field('联席看板条目 ID（可选）', item),
    div('actions', gap(), button('取消', closeModal, 'secondary'), button('开始审阅', launch, 'primary')));
}

function modelForm(id, profile = false, consult = false) {
  const current = consult ? state.profiles.worker : profile ? state.profiles[id] : modelFor(id);
  const engine = profile && (id === 'codex' || id === 'gemini' || id === 'claude');
  const adapter = select([['Gemini · AGY', 'agy-acp'], ['Codex', 'codex-app-server'], ['Claude Code', 'claude-code']], current.adapter ?? current.engineKind, { disabled: engine });
  const model = select([], '');
  model.setAttribute('aria-label', '模型');
  const effort = select([], '');
  const custom = Object.assign(el('input'), { placeholder: '输入模型 ID', maxLength: 140, spellcheck: false, autocapitalize: 'none' });
  custom.setAttribute('aria-label', '自定义模型 ID');
  const search = Object.assign(el('input'), { type: 'search', placeholder: '搜索名称或型号', maxLength: 100, hidden: true });
  search.setAttribute('aria-label', '搜索模型');
  const status = el('small', 'muted');
  status.setAttribute('role', 'status');
  const preview = div('modelPreview');
  const saveButton = button(consult ? '下一步' : '保存设置', () => save(false), 'primary');
  const refresh = button('刷新', () => load(true), 'secondary');
  const filter = button('搜索', () => {
    search.hidden = !search.hidden;
    if (search.hidden) { search.value = ''; renderOptions(); }
    else search.focus();
  }, 'secondary', 'search');
  const manual = button('', () => {
    if (custom.hidden) custom.value = exactId();
    setManual(custom.hidden);
    if (!custom.hidden) custom.focus();
  }, 'secondary');
  let rows = [], selected = '', preferred, message = '', loading = false;
  const active = () => rows.find(row => row.id === selected);
  const exactId = () => custom.hidden ? active()?.variants?.[effort.value] ?? selected : custom.value.trim();

  function update() {
    const value = exactId();
    const valid = !!value && !/\s/.test(value) && !value.startsWith('--') && !!effort.value;
    saveButton.disabled = !valid || (custom.hidden && (!model.value || loading));
    preview.replaceChildren(el('span', 'muted', '生效型号'), el('code', '', value || '请选择模型'), tag(effort.value || '—', 'good'));
  }
  function renderEfforts() {
    const row = custom.hidden && active();
    const levels = row?.efforts?.length ? row.efforts : adapter.value === 'agy-acp'
      ? ['none', 'low', 'medium', 'high', 'xhigh', 'max'] : adapter.value === 'claude-code'
      ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    effort.replaceChildren(...levels.map(v => new Option(v, v)));
    if (row?.efforts.length && preferred && !levels.includes(preferred)) {
      effort.prepend(new Option('请选择强度（不支持 ' + preferred + '）', ''));
      effort.value = '';
    } else effort.value = levels.includes(preferred) ? preferred : row?.defaultEffort ?? levels[0];
    update();
  }
  function setManual(enable) {
    custom.hidden = !enable;
    model.hidden = enable;
    filter.hidden = enable;
    manual.textContent = enable ? '从列表选择' : '手动输入';
    if (enable) { search.value = ''; search.hidden = true; }
    renderOptions();
    renderEfforts();
  }
  function renderOptions() {
    const query = search.value.trim().toLowerCase();
    const hits = rows.filter(row => (row.label + ' ' + row.id).toLowerCase().includes(query));
    const options = hits.map(row => new Option(row.label, row.id));
    const known = active();
    if (selected && !known && !query) options.unshift(new Option(selected + ' · 已配置', selected));
    if (!options.some(o => o.value === selected) || !selected) {
      options.unshift(new Option(loading ? '读取中…' : options.length ? '请选择模型' : '没有匹配的模型', ''));
    }
    model.replaceChildren(...options);
    model.value = options.some(o => o.value === selected) ? selected : '';
    model.disabled = loading || !rows.length;
    filter.disabled = !rows.length;
    status.textContent = message || (query ? '匹配 ' + hits.length + ' 个型号' :
      !custom.hidden ? '手动输入会使用指定的模型 ID' :
      selected && !known ? '当前型号未在目录中列出，已保留原配置' :
      known && !known.efforts.length ? '引擎未列出此型号的强度，实际支持情况由引擎决定' :
      '本机引擎 · ' + rows.length + ' 个型号');
    update();
  }
  function load(force = false) {
    const requestId = crypto.randomUUID();
    const original = exactId();
    loading = refresh.disabled = true;
    message = '正在读取本机模型目录…';
    renderOptions();
    const done = (catalog) => {
      if (catalogRequest?.id !== requestId || !model.isConnected) return;
      catalogRequest = undefined;
      loading = refresh.disabled = false;
      rows = catalog?.models ?? [];
      message = catalog?.status === 'missing' ? '本机未安装此引擎，可先填写预设' :
        catalog?.status === 'stale' ? '刷新失败，暂时使用上次的模型目录' :
        !rows.length ? '暂时无法读取目录，可手动输入或重试' : '';
      const match = rows.find(row => row.id === original || Object.values(row.variants ?? {}).includes(original));
      selected = match?.id ?? original;
      if (!rows.length && custom.hidden) { custom.value = original; setManual(true); }
      else { renderOptions(); renderEfforts(); }
    };
    catalogRequest = { id: requestId, done };
    if (!send('action', { id: requestId, catalog: adapter.value, refresh: force })) done();
    else setTimeout(() => { if (catalogRequest?.id === requestId) done(); }, 12000);
  }
  function resetModel(base) {
    preferred = base?.effort || 'high';
    rows = [];
    selected = base?.model || '';
    search.value = '';
    search.hidden = true;
    custom.value = selected;
    setManual(false);
    load();
  }
  adapter.onchange = () => resetModel(state.profiles?.[profileOf(adapter.value)]);
  search.oninput = renderOptions;
  model.onchange = () => {
    selected = model.value;
    search.value = '';
    renderOptions();
    renderEfforts();
  };
  custom.oninput = () => {
    if (adapter.value === 'agy-acp') {
      const level = custom.value.trim().match(/-(none|low|medium|high|xhigh|max)$/)?.[1];
      if (level) preferred = effort.value = level;
    }
    update();
  };
  effort.onchange = () => {
    preferred = effort.value;
    if (!custom.hidden && adapter.value === 'agy-acp')
      custom.value = custom.value.replace(/-(none|xhigh|max|high|medium|low)$/, '-' + preferred);
    update();
  };
  function save(inherit) {
    if (!inherit && saveButton.disabled) return;
    if (consult) return inviteReviewer(inherit ? undefined : { adapter: adapter.value, model: exactId(), effort: effort.value });
    const args = ['model', profile ? 'default' : 'set', id];
    if (!engine) args.push(adapter.value);
    if (!inherit) args.push(exactId(), '--effort', effort.value);
    if (action(args, profile ? 'chief' : id)) closeModal();
  }
  modal(
    consult ? '选择审阅模型' : (profile ? '编辑预设 · ' + ROLE_NAME[id] : '更换型号 · ' + name(id)),
    p(consult ? '只用于本次审阅，团队预设保持不变。' : profile ? '预设会写入工作区配置。成员独立设置优先。' : '保存后对下一轮生效，当前执行不会中断。', 'muted'),
    field('引擎', adapter),
    div('modelChoices', div('row', el('b', '', '模型'), gap(), filter, manual, refresh), search, model, custom, status),
    field('思考强度', effort), preview,
    div('actions modelActions',
      profile && !engine && button('跟随引擎', () => save(true), 'secondary'),
      consult && button('沿用项目预设', () => save(true), 'secondary'),
      !consult && !profile && confirmBtn('跟随预设', '跟随预设', `取消 ${name(id)} 的单独选择，改用工作区模型配置。`, () => action(['model', 'inherit', id], id), 'secondary'),
      gap(), button('取消', closeModal), saveButton),
  );
  resetModel(current);
}
function profiles() {
  if (!state.profiles) return notify('请在本机更新 Agora 后台服务', true);
  modal('引擎与角色预设', p('选择引擎或角色编辑型号和思考强度。'), ...Object.entries(state.profiles).map(([key, m]) =>
    listButton(ROLE_NAME[key], modelLabel(m), () => modelForm(key, true), icons[key] ? key : 'sliders'),
  ));
}
function modelCard(m) {
  const node = nodeFor(m.agentId);
  const info = el('details','moreInfo',el('summary','','配置详情'),
    p('引擎  '+(ENGINE_NAME[m.engineKind] || m.engineKind)),
    p('请求  '+(m.requestedModel || '沿用工作区配置')),
    p('绑定  '+(m.model || '尚未载入')),
    p('引擎确认  '+(m.confirmedModel || '暂无确认')));
  info.dataset.agent = m.agentId;
  return div('personLine', node && avatar(node),
    div('personInfo',div('row',el('b','',name(m.agentId)), node && node.role !== 'chief' && el('span','',ROLE_NAME[node.role])),
      p(modelLabel(m),'modelName'), m.hold && p(m.hold.message,'warn'), info),
    button('更换型号', () => modelForm(m.agentId), 'secondary smallModel', 'sliders'),
    m.fallbacks.length ? div('actions',
      ...m.fallbacks.map((choice, i) =>
        confirmBtn(`备用 ${i + 1} · ${modelLabel(choice)}`, '切换备用模型', `${m.agentId}\n${modelLabel(m)} → ${modelLabel(choice)}`,
          () => action(['model', 'backup', m.agentId, String(i + 1)], m.agentId)))) : null);
}
function openReply(q) {
  const input = Object.assign(el('textarea'), { rows: 4, placeholder: '输入回答，多条问题可填写 JSON' });
  modal('回答问题', p(q.summary), field('你的答复', input), div('actions', gap(), button('发送', () => {
    if (!state.pendingUserInputs.some(i => i.inputId === q.inputId)) return notify('该问题已处理', true);
    if (input.value.trim() && actionText(['answer', q.inputId, input.value.trim()])) closeModal();
  }, 'primary')));
}

function renderRequests() {
  const a = state.pendingApprovals[0], q = state.pendingUserInputs[0], hold = state.models?.find((m) => m.hold);
  const r = state.activeReorg;
  if (!dirty('request', [a, q, hold, r, state.pendingApprovals.length])) return;
  const callout = (...nodes) => $('request').replaceChildren(div('callout', ...nodes));
  if (a) {
    const allowed = (opt) => !a.allowOptions || a.allowOptions.includes(opt);
    const decide = (label, decision, cls) => confirmBtn(label, `${label} · ${a.approvalId}`, a.summary, () => {
      if (!state.pendingApprovals.some((v) => v.approvalId === a.approvalId)) return notify('该请求已处理', true);
      action([], agent, { approvalId: a.approvalId, decision });
    }, cls, undefined, label);
    const parts = approvalParts(a.summary, state.orgNodes.map((n) => n.agentId));
    const more = state.pendingApprovals.length - 1;
    // The request scrolls inside the card; its buttons stay in view.
    callout(div('calloutHead', icon('shield'), el('b', '', parts.outside ? '只读会话申请在沙箱外执行' : '等待审批'),
      parts.member && tag(name(parts.member)), gap(), more > 0 && el('small', '', '另有 ' + more + ' 项')),
      div('calloutBody', p(parts.text, 'command')),
      div('actions',
        allowed('allow_once') && decide('允许一次', 'allow_once', 'good'),
        allowed('allow_session') && decide('本会话允许', 'allow_session', 'warn'),
        decide('拒绝', 'deny', 'danger'),
      ));
  } else if (q) {
    callout(div('calloutHead', icon('chat'), el('b', '', '需要你的答复')), div('calloutBody', p(q.summary)), div('actions', button('回答问题', () => openReply(q), 'primary')));
  } else if (hold) {
    callout(p(hold.hold.message), button('选择模型', () => selectAgent(hold.agentId, 'models')));
  } else if (r) {
    const phases = { previewed: '待确认', committing: '切换中' };
    const title = r.sources.join('、') + ' → ' + (r.targets.join('、') || '归档');
    const execute = (verb) => { closeModal(); action(['reorg', verb, r.reorgId], 'chief'); };
    const inspect = () => modal('团队重组 · ' + phases[r.phase], p(title),
      r.error && p(r.error, 'warn'),
      p('阻塞 ' + r.blockers.length),
      ...[...r.warnings, ...r.blockers].map(text => p(text, 'muted')),
      r.details && markdown(r.details),
      div('actions', gap(), r.phase !== 'committing' && button('取消重组', () => execute('cancel'), 'secondary'),
        r.phase === 'previewed' && !r.blockers.length && button('确认切换团队', () => execute('commit'), 'primary')));
    callout(stack('团队重组 · ' + (phases[r.phase] || r.phase), title + ' · 阻塞 ' + r.blockers.length),
      button('查看', inspect));
  } else {
    $('request').replaceChildren();
  }
}
function renderChat(n) {
  if (!state.lines.length) {
    const isChief = agent === 'chief';
    return [div(
      'welcome',
      avatar(n),
      el('h2', '', n.running ? '正在处理…' : isChief ? '今天想完成什么？' : name(agent)),
      p(n.running ? '直接输入可以补充当前任务。' : isChief ? '和 Chief 讨论方案，或把任务交给团队。' : '直接输入任务，或查看当前使用的模型。'),
      div(
        'choices',
        button(n.running ? '补充要求' : '开始对话', () => compose('auto'), '', 'chat'),
        button('查看模型', () => setTab('models'), '', 'sliders'),
      ),
    )];
  }
  // Each entry is a complete logical message or its current streaming draft.
  const dividers = new Set(state.dividers);
  const layout = chatLayout(state.lines);
  const rows = state.lines.map((line, i) => {
    const { kind, grouped } = layout[i];
    if (kind === 'skip') return document.createDocumentFragment();
    if (kind === 'event') return div('event', TURN_EVENTS[line.match(/turn\.(\w+)/)?.[1]] || '处理结束');
    if (kind === 'mine') return div('message mine', div('bubble', markdown(line.replace(/^› (\[human_override\] )?/, ''))));
    if (kind === 'note') return div('message', completionNote(line, el));
    const body = markdown(line.replace(/^\[FINAL[^\]]*\] /, ''), line.startsWith('[FINAL'));
    return div('message' + (dividers.has(i) ? ' continuation' : '') + (grouped ? ' grouped' : ''), avatar(n),
      div('bubble', el('strong', '', name(agent)), body));
  });
  if (n.running) rows.push(div('typing', el('i', '', el('b'), el('b'), el('b')), name(agent) + ' 正在处理'));
  return rows;
}
function renderUpgrade() {
  const up = state?.upgrade;
  const busy = up && up.phase !== 'failed' && up.phase !== 'done';
  $('send').disabled = !!(handoff || (up && ['switch', 'check', 'deploy', 'verify', 'rollback'].includes(up.phase)));
  Object.assign($('upgrade'), {
    hidden: !state?.canUpgrade,
    textContent: busy || handoff ? '升级中' : state?.deployment?.automatic ? '升级 · 自动' : '升级',
    disabled: !!(busy || handoff),
    title: '当前版本 ' + (state?.version || ''),
  });
  const strip = $('upgradeProgress');
  strip.hidden = !handoff && (!up || dismissedUpgrade === up.id);
  if (strip.hidden) return;
  const version = up?.to && up.to !== up.from ? `${up.from} → ${up.to}` : state?.version;
  const dismiss = !busy && !handoff && button('关闭', () => {
    dismissedUpgrade = up.id;
    strip.hidden = true;
  });
  strip.replaceChildren(
    div('row', el('b', up?.phase === 'failed' ? 'warn' : 'good', handoff ? '重新连接' : STAGE_NAMES[up.phase]), el('small', '', version), gap(), dismiss),
    p(handoff ? '正在恢复当前会话和成员，请保持页面打开。' : up.message),
  );
  if (up?.commit) strip.append(el('small', 'muted', 'GitHub · ' + up.commit.slice(0, 9)));
  if (busy || handoff) {
    const bar = Object.assign(el('progress'), { max: Object.keys(STAGE_NAMES).indexOf('rollback') + 1 });
    if (!handoff && up.phase !== 'rollback') bar.value = Object.keys(STAGE_NAMES).indexOf(up.phase) + 1;
    strip.append(bar);
  }
}

let taskScope = '', taskFilter = 'all';
function openTask(task) {
  const linked = [
    ['上级任务', task.parentTaskId], ['上次交付', task.followUp],
    ...(state.tasks ?? []).filter(t => t.parentTaskId === task.taskId).map(t => ['子任务',t.taskId]),
  ];
  const byId = new Map(state.tasks.map(t => [t.taskId,t]));
  const links = linked.filter(([,id]) => byId.has(id)).map(([label,id]) => {
    const t = byId.get(id);
    return listButton(briefTitle(t.title), [label,name(t.assignee),taskLabel(t)].join(' · '), () => openTask(t), 'layers');
  });
  modal('任务详情',taskCard(task),...(links.length ? [el('h3','','相关任务'),...links] : []));
}
function updateTaskActivity() {
  const rows = $('summary').querySelectorAll('[data-live-task]');
  if (!rows.length && tab !== 'tasks') return;
  const byId = new Map((state.tasks ?? []).map(t => [t.taskId,t]));
  let quiet = false;
  for (const row of rows) {
    const t = byId.get(row.dataset.liveTask);
    const live = t && (state.activity?.[t.assignee] ?? t.activity);
    if (!live) continue;
    const age = Math.max(0,Date.now()-live.at);
    if (age >= 120000) quiet = true;
    row.classList.toggle('quiet', age >= 120000);
    row.querySelector('.phase').textContent = age >= 120000 ? elapsed(age)+'无更新' : live.phase;
    row.title = t.title+' · '+live.phase+' · '+elapsed(age)+'前更新';
  }
  const hint = $('liveWork').querySelector('.openWork');
  if (hint) {
    const text = quiet ? '有任务无更新 ›' : '详情 ›';
    if (hint.textContent !== text) hint.textContent = text;
    hint.classList.toggle('warn',quiet);
  }
  if (tab !== 'tasks') return;
  for (const row of $('content').querySelectorAll('[data-task]')) {
    const t = byId.get(row.dataset.task);
    if (!t) continue;
    const live = t.status === 'running' && (state.activity?.[t.assignee] ?? t.activity);
    const stamp = row.querySelector('time');
    const since = live?.at ?? t.updatedAt;
    stamp.textContent = elapsed(Math.max(0,Date.now()-since))+'前';
    stamp.dateTime = new Date(since).toISOString();
    stamp.title = new Date(since).toLocaleString();
    if (live) {
      const stale = Date.now() - live.at >= 120000;
      row.querySelector('.taskInfo').textContent = live.phase + (stale ? ' · 暂无新事件' : '');
      row.classList.toggle('quiet',stale);
    }
  }
}
function taskRow(t, goalTitle) {
  const status = sectionOf(t);
  const repeated = sameTitle(goalTitle, t.title);
  const summary = t.summary?.replace(/[*#`]/g,'').replace(/\s+/g,' ').trim();
  const reason = t.queueReason || t.startupError || t.turnError || modelFor(t.assignee)?.hold?.waveId === t.waveId &&
    (t.status === 'ready' || t.status === 'awaiting_human') && '等待重选模型';
  const label = taskLabel(t);
  // A delivery label that begins with the status says it once, beside the status.
  const delivery = t.deliveryLabel?.startsWith(label + ' · ') ? t.deliveryLabel.slice(label.length + 3) : t.deliveryLabel === label ? '' : t.deliveryLabel;
  const info = reason || (t.resource?.held && t.resource.name) || delivery || (t.parentTaskId && t.requestedBy && '来自 '+name(t.requestedBy)) || t.projectId;
  // Under a goal of the same words the row starts with who does it.
  const row = button(div('taskBody',
    !repeated && div('taskHeadline',el('b','',briefTitle(t.title)),tag(taskLabel(t),status)),
    div('taskLine',el('strong','',name(t.assignee)),repeated && tag(taskLabel(t),status),
      el('span','taskInfo',info === t.projectId && t.assignee.startsWith(info+'/') ? '' : info),el('time')),
    summary && summary !== t.title && el('span','taskSnippet',summary)),
    () => openTask(t),'taskRow '+status);
  row.title = t.title;
  row.dataset.task = t.taskId;
  if (taskTone(t) === 'danger') row.classList.add('failed');
  return row;
}
function taskList() {
  const tasks = state.tasks ?? [];
  const create = button('新建任务', () => compose('auto'), 'secondary', 'plus');
  if (!tasks.length) return [heading('任务',create),p('还没有任务。可以在这里下达第一个目标。','muted')];
  if (taskScope && !tasks.some(t => t.waveId === taskScope)) taskScope = '';
  const {list,counts} = taskGroups(tasks,state.goal,taskFilter,taskScope);
  const total = state.taskCount > tasks.length ? tasks.length+' / '+state.taskCount : tasks.length;
  const goals = select([['全部目标',''],...list.map(g=>[briefTitle(g.title || g.id),g.id])],taskScope);
  goals.setAttribute('aria-label','筛选目标');
  goals.onchange = () => { taskScope=goals.value; taskFilter='all'; render(); };
  const filters = div('workFilters', ...Object.entries({all:'全部',...sections}).map(([key,label]) => {
    const chip = button(label, () => { taskFilter=key; render(); });
    chip.append(el('b','',counts[key]));
    chip.setAttribute('aria-pressed',String(taskFilter===key));
    return chip;
  }));
  const groups = list.filter(g=>g.rows.length).map(g=>div('workGroup',
    div('groupTitle',icon('layers'),el('strong','',briefTitle(g.title || g.id)),el('small','',g.rows.length+' 项')),
    ...g.rows.map(t => taskRow(t, g.rows.length === 1 ? g.title : undefined))));
  return [
    heading('任务 · '+total, create), div('workTools',goals,filters),
    ...(groups.length ? groups : [p('当前范围内没有匹配的任务。','muted')]),
    ...(state.taskCount > tasks.length ? [button('加载更多任务', () => send('history', {
      id: crypto.randomUUID(), taskPage: true, snapshotSeq: state.taskSnapshotSeq, before: tasks.length,
    }), 'secondary')] : []),
  ];
}
function capacity(label, used, limit, global) {
  const meter = Object.assign(el('progress','goalMeter'),{value:used,max:limit});
  meter.setAttribute('aria-label',label);
  return div('capacity',el('span','',label),div('loadValue',el('b','',used),el('small','',' / '+limit)),meter,
    global && el('small','','本机 '+global.active+' / '+global.limit));
}
function resourceList() {
  const s = state.scheduler, d = s.daemon;
  const resources = (state.tasks ?? []).filter(t => t.resource).sort((a,b)=>
    a.resource.name.localeCompare(b.resource.name) || Number(b.resource.held)-Number(a.resource.held));
  const models = modelLoad(state.models,state.orgNodes,state.usage);
  const queue = (state.tasks ?? []).filter(t=>t.status==='ready' && t.queueReason);
  return [
    heading('工作区负载',button('查看任务',()=>setTab('tasks'),'secondary','layers')),
    div('capacities',
      capacity('执行轮次',s.execution.active,s.execution.limit,d?.execution),
      capacity('交互轮次',s.interaction.active,s.interaction.limit,d?.interaction),
      capacity('本机常驻会话',d?.residents ?? s.residentProcesses,d?.limit ?? s.maxResidentProcesses)),
    queue.length>0 && p(queue.length+' 项排队 · '+[...new Set(queue.map(t=>t.queueReason))].slice(0,3).join('、'),'muted'),
    heading('资源占用'),
    resources.length ? div('workGroup',...resources.map(t=>{
      const r=t.resource;
      return button(div('taskBody',
        div('taskHeadline',el('b','',r.name),tag(r.access==='shared'?'共享':'独占'),
          tag(r.held ? (t.status==='needs_reconciliation'?'待核对':'占用中') : t.status==='ready'?'排队中':'已释放',r.held && t.status!=='needs_reconciliation'?'good':'warn')),
        div('taskLine',el('strong','',name(t.assignee)),el('span','',t.queueReason || briefTitle(t.title)))),
        ()=>openTask(t),'taskRow '+(r.held?'running':'waiting'));
    })) : p('当前没有任务声明共享或独占资源。','emptyWork'),
    heading('模型用量',s.quotaWaiting ? tag(s.quotaWaiting+' 位等待重选','warn') : null),
    p('仅统计已结束轮次，未报告的用量显示为 —。配额耗尽按暂停重选计次。','muted'),
    ...models.map(m => {
      const split = m.id.indexOf('/');
      const data = [['已结束',quantity(m.turns)+' 轮'],['累计耗时',m.elapsedMs==null?'—':elapsed(m.elapsedMs)],
        ['新增输入',quantity(m.freshInputTokens)],['缓存输入',quantity(m.cachedInputTokens)],['输出',quantity(m.outputTokens)],
        ['推理',quantity(m.reasoningOutputTokens)],['配额耗尽',quantity(m.quotaHits??0)+' 次'],['不可用',quantity(m.unavailable??0)+' 次']];
      return div('tile modelLoad',
        div('taskHeadline',el('b','',m.id.slice(split+1)),tag(m.id.slice(0,split)),
          tag(m.active ? m.active+' 活跃':'空闲',m.active?'good':'')),
        div('usageGrid',...data.map(([k,v])=>div('stack',el('small','',k),el('code','',v)))),
        ...m.holds.map(h=>listButton(name(h.agentId)+' · '+(h.hold.reason==='quota'?'配额耗尽':'模型不可用'),'选择其他型号',()=>modelForm(h.agentId),'sliders','listBtn','warn')));
    }),
  ].filter(Boolean);
}

const TAB_VIEWS = {
  chat: renderChat,
  tasks: taskList,
  resources: resourceList,
  models: () => {
    const models = state.models || [];
    return [
      heading('团队与模型', button('引擎与角色预设', profiles, 'secondary', 'sliders')),
      ...[...models.filter((x) => x.agentId === agent), ...models.filter((x) => x.agentId !== agent)].map(modelCard),
    ];
  },
};

let heldSince;
function selecting() {
  const selection = getSelection();
  return !!selection && !selection.isCollapsed && selection.rangeCount > 0 && $('content').contains(selection.getRangeAt(0).commonAncestorContainer);
}
document.addEventListener('selectionchange', () => {
  if (heldSince !== undefined && !selecting() && state) render();
});

// The number of requests waiting in the tab's title, and on request a notice while the page is in the background.
const alertsOn = () => localStorage.getItem('agora.alerts') === 'on' && globalThis.Notification?.permission === 'granted';
function announceRequests() {
  const waiting = [...(state.pendingApprovals ?? []), ...(state.pendingUserInputs ?? [])];
  document.title = (waiting.length ? '(' + waiting.length + ') ' : '') + title;
  const fresh = waiting.filter((r) => !alerted.has(r.approvalId ?? r.inputId));
  // Only what still waits: a request that was answered never comes back. So the list that a reload for a new version
  // keeps holds every request still waiting, however long ago it came.
  const ids = new Set(waiting.map((r) => r.approvalId ?? r.inputId));
  for (const id of alerted) if (!ids.has(id)) alerted.delete(id);
  for (const r of fresh) alerted.add(r.approvalId ?? r.inputId);
  // What was already waiting when the page opened is on screen. Nothing on the lock screen names the command.
  if (!alertsReady) { alertsReady = true; return; }
  if (!fresh.length || !document.hidden || !alertsOn()) return;
  const member = asker(fresh[0].summary);
  const body = (fresh[0].approvalId ? (member ? member + ' 申请执行操作' : '有操作等待审批') : '有问题等待答复') + '，点按查看';
  showAlert(fresh[0].approvalId ? '等待审批' : '等待答复', body, fresh[0].approvalId ?? fresh[0].inputId);
}
// The member who asks, when the summary begins with one, as Agora writes it. No other part of a summary, which may hold
// the command, reaches the lock screen.
function asker(summary) {
  const parts = String(summary ?? '').split(' · ');
  if (parts[0] === '只读会话申请在沙箱外执行') parts.shift();
  // A member's name as Agora allows it, optionally after its project: `chief`, `api/pm`, `网页/小李`.
  return parts.length > 1 && /^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,39}(\/[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,39})?$/u.test(parts[0]) ? parts[0] : '';
}
async function showAlert(heading, body, tag) {
  try {
    const registration = await navigator.serviceWorker?.getRegistration('/');
    if (registration) return await registration.showNotification('Agora · ' + heading, { body, tag, icon: '/mark.svg' });
    new Notification('Agora · ' + heading, { body, tag, icon: '/mark.svg' });
  } catch { /* The browser took back the permission. The page shows the same news itself. */ }
}
async function toggleAlerts() {
  if (alertsOn()) {
    localStorage.removeItem('agora.alerts');
    closeModal();
    return notify('已关闭审批提醒');
  }
  if (!globalThis.Notification) return notify('这个浏览器不支持网页提醒。iPhone 需先把本页添加到主屏幕', true);
  if (await Notification.requestPermission() !== 'granted') return notify('浏览器未允许提醒，可在网站设置中开启', true);
  try { await navigator.serviceWorker?.register('/sw.js'); } catch { /* Then reminders come from the page while it is open. */ }
  localStorage.setItem('agora.alerts', 'on');
  closeModal();
  notify('已开启审批提醒：页面在后台时，新的审批和问题会弹出提醒');
}

function render() {
  const n = nodeFor(agent);
  if (!n) return;
  announceRequests();
  renderRoster();
  renderSummary();
  $('workspace').classList.toggle('globalView',tab!=='chat');
  renderRequests();
  const m = modelFor(agent);
  if (dirty('identity', [n, m])) {
    $('identity').replaceChildren(...memberView(n, m));
    $('identity').title = modelLabel(m);
    $('mobileMember').replaceChildren(...memberView(n, m));
  }
  for (const t of document.querySelectorAll('[data-tab]')) {
    t.classList.toggle('active',t.dataset.tab===tab);
    t.setAttribute('aria-pressed',String(t.dataset.tab===tab));
  }
  refreshComposer();
  const payload = tab === 'chat' ? [n, state.lines, state.dividers] :
    tab === 'tasks' ? [state.tasks,state.taskCount,state.taskSnapshotSeq,state.goal,state.models,taskScope,taskFilter] :
    tab === 'resources' ? [state.scheduler,state.tasks,state.models,state.orgNodes,state.usage] : [state.models,state.orgNodes];
  // Rebuilding the view would take away the text being selected. It waits until the selection ends, or half a minute.
  if ($('content').dataset.view === tab + agent && selecting()) {
    heldSince ??= Date.now();
    if (Date.now() - heldSince < 30000) return;
  }
  heldSince = undefined;
  if (!dirty('content', [tab, agent, mobile.matches, payload])) {
    updateTaskActivity();
    return;
  }
  const area = $('content');
  const viewChanged = area.dataset.view !== tab + agent;
  const atBottom = nearBottom(area);
  const y = area.scrollTop;
  area.dataset.view = tab + agent;
  if (viewChanged && tab === 'chat') resizeDraft();
  const previousDecision = [...area.querySelectorAll('.message:has(.markdown)')].at(-1)?.querySelector('.replyDecision')?.textContent;
  const open = new Set(viewChanged ? [] : [...area.querySelectorAll('details[open]')].map(d => d.dataset.agent || d.replySource));
  area.replaceChildren(...TAB_VIEWS[tab](n));
  updateTaskActivity();
  if (open.size) for (const d of area.querySelectorAll('.replyDetails, .moreInfo'))
    d.open = open.has(d.dataset.agent || d.replySource);
  if (viewChanged && !reduced.matches) area.animate([{opacity:.6},{opacity:1}],{duration:140});
  if (tab === 'chat' && (atBottom || viewChanged)) {
    const last = [...area.querySelectorAll('.message:has(.markdown)')].at(-1);
    // Keep the start of a decision visible even when a receipt follows it.
    const decision = last?.querySelector('.replyDecision');
    if (decision && (viewChanged || decision.textContent !== previousDecision) && last.offsetHeight > area.clientHeight) {
      area.scrollTop += last.getBoundingClientRect().top - area.getBoundingClientRect().top;
    } else {
      // Smooth small streaming increments only. Large jumps must not lose the tail.
      const distance = area.scrollHeight-area.clientHeight-y;
      const ease = !viewChanged && !reduced.matches && distance > 0 && distance < 80;
      area.scrollTo({top:area.scrollHeight,behavior:ease?'smooth':'instant'});
    }
  } else area.scrollTop = viewChanged ? 0 : y;
  showLatest();
}
const showLatest = () => ($('latest').hidden = tab !== 'chat' || nearBottom($('content')));

// ── Composer & Commands ──────────────────────────────────────────────────────
function refreshComposer() {
  if (!state) return;
  const mode = $('mode').value;
  const { target, running } = chatDestination(state.orgNodes, receiver || agent, mode, $('draft').value);
  const steer = mode === 'auto' && running && !$('draft').value.trimStart().startsWith('/');
  $('readOnly').setAttribute('aria-pressed', String(mode === 'inspect'));
  $('clearMode').hidden = mode === 'auto' || mode === 'inspect';
  $('afterTask').hidden = mode !== 'auto' || steer || !state.canUpgrade || handoff || !!state.deployment?.automatic;
  if ($('afterTask').hidden) $('upgradeAfter').checked = false;
  const hint = steer ? '补充当前任务，@ 可指定其他成员…' : HINTS[mode];
  if ($('draft').placeholder !== hint) $('draft').placeholder = hint;
  $('context').textContent = ({setup:'配置预览 · 确认后才写入',command:'工作区命令',inspect:'只读分析 · ' + name(target),
    message:'留言给 ' + name(target),auto:(steer ? '补充本轮 · ' : '自动 · ') + name(target)})[mode];
  $('context').title = $('context').textContent;
  $('send').title = mode === 'setup' ? '预览配置' : steer ? '补充到当前轮次' : '发送';
  const waiting = mine(), sending = waiting.filter((entry) => outbox.has(entry.id)).length, working = waiting.length - sending;
  $('pending').replaceChildren(...[
    state.deployment?.automatic && mode === 'auto' && !steer && el('span', 'good', '已开启自动完整升级'),
    sending && el('span', '', sending + ' 项发送中…'),
    working && el('span', '', working + ' 项操作处理中…'),
    preview && confirmBtn('应用已预览的配置', '应用配置', '将最近预览的团队配置写入当前工作区。', () => {
      action(['setup', '--apply'], 'chief');
      selectAgent('chief');
    }, 'warn', 'team'),
  ].filter(Boolean));
  renderUnsent();
}
// Refused while the editor was in use, or sent a while ago or to another session without a confirmation. Of these the
// confirmation alone may be missing. Sending the same one again is safe, new words are a new message.
function renderUnsent() {
  const workspace = workspaces.get(host);
  // A request to a session that has gone stays awaited there, but here it is the user's to send again.
  const held = outbox.held(host, workspace).filter((entry) => awaiting.get(entry.id)?.host !== host), elsewhere = outbox.elsewhere(workspace);
  if (!dirty('unsent', [held, elsewhere, [...workspaces]])) return;
  $('unsent').hidden = !held.length && !elsewhere.length;
  $('unsent').replaceChildren(...[...elsewhere, ...held].map((entry) => {
    const { draft, args, refused, at, body } = entry;
    const drop = () => { outbox.remove(entry.id); refreshComposer(); };
    const words = draft?.text ?? '/' + args.join(' ');
    if (entry.workspace !== workspace) {
      const [there] = [...workspaces].find(([id, name]) => id === entry.host || name === entry.workspace) ?? [];
      return div('unsentItem', stack((refused ? '未执行 · ' : '未确认送达 · ') + entry.workspace, words),
        there && button('打开会话', () => { selectSession(there); flush(); }, 'secondary'), button('删除', drop, 'secondary'));
    }
    return div('unsentItem',
      stack(refused ? '未执行 · ' + refused : '未确认送达 · ' + new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), words),
      button('重发', () => {
        // The computer remembers a refused request. The same words need a new one.
        const id = refused ? crypto.randomUUID() : entry.id;
        if (transmit({ id, body: { ...body, id }, args, draft }) && refused) drop();
      }, 'secondary'),
      draft && button('编辑', () => {
        if ($('draft').value.trim()) return notify('请先发送或清空输入框', true);
        edit(entry);
        drop();
        $('draft').focus();
        if (!refused) notify('原消息可能已经执行，发送前请先查看对话');
      }, 'secondary'),
      button('删除', drop, 'secondary'));
  }));
}
function compose(mode, text) {
  if (tab !== 'chat') setTab('chat');
  closePanels();
  closeModal();
  $('mode').value = mode;
  receiver = mode === 'message' ? agent : undefined;
  if (text !== undefined) {
    $('draft').value = text;
    resizeDraft();
  }
  refreshComposer();
  $('draft').focus();
}
function submit() {
  if (!state || state.agent !== agent || $('send').disabled) return;
  const mode = $('mode').value, text = tidy($('draft').value);
  if (!text && mode !== 'setup') return;
  if (mode === 'auto' && text === '/') return picker();
  if (mode === 'auto' && text === '@') return mention();
  let {target, body} = chatDestination(state.orgNodes, receiver || agent, mode, text);
  let args = mode === 'message' ? ['message', target, text]
    : mode === 'setup' ? ['setup', '--dry-run', text]
      : mode === 'inspect' ? ['auto', '--read-only', body]
        : [mode, body];
  let typed = { verbatim: true };
  if (mode === 'command' || (mode === 'auto' && text.startsWith('/'))) {
    // The computer that runs the command reads the line itself. An older one still needs these words.
    const line = text.replace(/^\//, '');
    typed = state.typed ? { line, args: undefined } : {};
    args = line.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((t) => t.replace(/^(['"])(.*)\1$/, '$2')) || [];
    if (!args.length) return;
    if (args[0] === 'message') target = args[1];
  }
  if (!nodeFor(target)) return notify('收件人已离开该工作区', true);
  const upgradeAfter = args[0] === 'auto' && $('upgradeAfter').checked && state.canUpgrade;
  const execute = () => {
    if (args[0] === 'setup') preview = false;
    if (!action(args, target, { upgradeAfter, ...typed }, { mode, text })) return;
    $('upgradeAfter').checked = false;
    $('draft').value = '';
    $('draft').style.height = '';
    $('mode').value = 'auto';
    receiver = undefined;
    selectAgent(target);
  };
  if (upgradeAfter) {
    confirmAction('交付成功后升级', state.deployment?.enabled
      ? '仅本次任务成功后，自动测试、提交并推送到 ' + state.deployment.destination + '，然后部署远端并更新本机。'
      : '本次任务成功后，自动测试并升级本机 Agora。所有共享此后台的工作区都将短暂重启。', execute, '提交任务');
  } else if (args[0] === 'upgrade') {
    if (args[1] === 'auto' && ['on', 'off'].includes(args[2]) && args.length === 3) {
      const config = state.deployment;
      if (!config?.enabled) return notify('请先在本机配置部署目标', true);
      confirmAction('自动完整升级', args[2] === 'on' ? '后续任务成功交付后将持续自动推送到 ' + config.destination +
        ' 并更新远端和本机。' : '关闭当前工作区的自动完整升级。', execute);
    } else if (args.length === 1 || (args.length === 2 && ['local', 'full', 'remote'].includes(args[1]))) {
      upgradePanel(args[1]);
    } else notify('请使用升级面板选择操作', true);
  }
  else if (mode === 'command' || text.startsWith('/')) confirmAction('执行工作区命令', text, execute);
  else execute();
}
function mention() {
  modal('选择执行者', p('空闲成员直接执行。忙碌成员收到补充要求。', 'muted'),
    ...state.orgNodes.filter(n => n.active && (!n.temporary || n.running)).map(n =>
      listButton(name(n.agentId), statusText(n) + ' · ' + modelLabel(modelFor(n.agentId)), () => {
        const text = $('draft').value.replace(/^@[^\s]*\s*/, '');
        compose($('mode').value === 'inspect' ? 'inspect' : 'auto', '@' + n.agentId + ' ' + text);
        $('draft').dispatchEvent(new Event('input'));
      }, icons[n.role] ? n.role : 'team')));
}
$('mention').onclick = mention;
$('readOnly').onclick = () => compose($('mode').value === 'inspect' ? 'auto' : 'inspect');
$('clearMode').onclick = () => compose('auto');
let libraryRequest;
$('modal').addEventListener('close', () => { libraryRequest = undefined; });
function searchLibrary() {
  const projectId = currentProject();
  const scope = select([['共享库 · 已发布', 'shared'], ['项目草稿 · ' + projectId, 'project'], ['本机资料 · 未发布', 'local']], 'shared');
  const query = Object.assign(el('input'), {type: 'search', placeholder: '输入关键词，用空格分隔', maxLength: 256});
  const results = div('libraryResults');
  results.setAttribute('aria-live', 'polite');
  const hint = () => results.replaceChildren(p(scope.value === 'shared' ? '只查本机已同步的发布版本，不含草稿。' : '这里的内容尚未发布。', 'muted'));
  const request = (params, show) => {
    const id = crypto.randomUUID();
    const done = b => {
      libraryRequest = undefined;
      if (!results.isConnected) return;
      if (!b.library) results.replaceChildren(p(b.message || '查询超时，请重试', 'danger'));
      else show(b.library);
    };
    libraryRequest = {id, done};
    results.replaceChildren(p('正在读取…', 'muted'));
    if (!send('history', {id, library: params})) done({message: '连接中断，请稍后重试'});
    else setTimeout(() => { if (libraryRequest?.id === id) done({}); }, 12000);
  };
  const search = () => {
    if (!query.value.trim()) return query.focus();
    query.blur();
    const source = {scope: scope.value, projectId: scope.value === 'project' ? projectId : undefined};
    const caption = data => p([data.label, data.sourceId, data.version?.slice(0,12)].filter(Boolean).join(' · '), 'muted');
    const show = data => {
      const open = hit => request({...source, action: 'read', path: hit.path, ref: hit.ref}, file => {
        results.replaceChildren(button('返回搜索结果', () => show(data), 'secondary'), caption(file),
          el('h3', '', file.path), div('libraryHit', el('b', '', '第 ' + hit.line + ' 行'), p(hit.excerpt)),
          markdown(file.content));
        $('modal').scrollTop = 0;
      });
      results.replaceChildren(caption(data),
        p(!data.available ? '尚未配置资料目录' : '已查 ' + data.scanned + ' 篇，找到 ' + data.hits.length + ' 条' +
          (data.skipped ? '，跳过 ' + data.skipped + ' 项' : '') + (data.truncated ? '。仅展示部分结果，请缩小范围。' : '')),
        ...data.hits.map(hit => listButton(hit.path + ' · 第 ' + hit.line + ' 行', hit.excerpt, () => open(hit), 'folder')));
    };
    request({...source, action: 'search', query: query.value.trim()}, show);
  };
  scope.onchange = query.oninput = () => { libraryRequest = undefined; hint(); };
  query.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); search(); } };
  hint();
  modal('搜索知识库', field('范围', scope), div('libraryQuery', query, button('搜索', search, 'primary', 'search')), results);
  query.focus();
}
function picker() {
  const options = [
    ['工作区状态', '/status'], ['列出所有模型', '/model list'], ['工作副本', '/worktree list'],
    ['项目资料', '/library list --project ' + currentProject()], ['共享资料', '/library list --scope shared'],
    ['查看项目改动', '/changes --project ' + currentProject()], ['继续目标', '/auto --wave '],
    ['创建 Worker', '/worker add '], ['暂停项目', '/project pause '], ['恢复项目', '/project resume '],
    ['远端实验或临时构建（本地仓库只读）', '/auto --no-repo-write '],
    ['重试缺少交付物的任务', '/task retry '], ['输入命令', '/'],
  ];
  modal('常用命令',
    listButton('搜索知识库', '查找原文、来源和发布版本', searchLibrary, 'search'),
    listButton('给当前成员留言', '补充上下文，不新开一轮', () => compose('message'), 'send'),
    listButton('配置团队', '预览后应用', () => compose('setup'), 'team'),
    listButton('直接邀请审阅者', '选择本次模型和思考强度', () =>
    state.profiles?.worker ? modelForm('worker', false, true) : inviteReviewer(), 'sliders'),
    ...options.map(([title, cmd]) => listButton(title, cmd, () => compose('command', cmd), 'command')));
}

// ── Event Bindings & Bootstrap ───────────────────────────────────────────────
$('reveal').onclick = () => {
  const hide = $('password').type === 'text';
  $('password').type = hide ? 'password' : 'text';
  $('reveal').setAttribute('aria-label', hide ? '显示密码' : '隐藏密码');
};
$('auth').onsubmit = async (e) => {
  e.preventDefault();
  $('login').disabled = true;
  $('error').textContent = '';
  try {
    const result = await post('login', { username: $('username').value.trim(), password: $('password').value });
    $('password').value = '';
    if (result.ok) connect();
    else $('error').textContent = result.status === 429 ? '尝试次数过多，请稍后再试'
      : result.status === 401 ? '用户名或密码不正确'
      : result.status === 403 ? '页面地址不符，请从 Agora Remote 的网址重新打开'
      : '服务暂时无法登录（' + result.status + '），请稍后再试';
  } catch {
    $('error').textContent = '连接失败，请稍后再试';
  } finally {
    $('login').disabled = false;
  }
};
// Signing out leaves nothing behind, in no tab.
const tabs = globalThis.BroadcastChannel && new BroadcastChannel('agora');
function forget() {
  outbox.clear();
  try { sessionStorage.removeItem(sessionKey); } catch { /* storage off: nothing was kept */ }
  signIn();
}
if (tabs) tabs.onmessage = forget;
$('logout').onclick = async () => {
  try {
    if (!(await post('logout', {})).ok) throw new Error();
    $('username').value = '';
    forget();
    tabs?.postMessage('signed out');
  } catch {
    notify('退出失败，请检查网络后重试', true);
  }
};
$('sessions').onchange = (e) => { selectSession(e.target.value); flush(); };
$('query').oninput = renderRoster;
$('mask').onclick = closePanels;
$('menu').onclick = () => {
  $('layout').classList.toggle('showLeft');
  panelState();
};
$('details').onclick = $('closeRight').onclick = toggleRight;
$('content').onscroll = showLatest;
$('latest').onclick = () => {
  const area = $('content');
  const far = area.scrollHeight - area.scrollTop > 2 * area.clientHeight;
  area.scrollTo({top:area.scrollHeight, behavior:reduced.matches || far ? 'instant' : 'smooth'});
};
$('mode').onchange = () => compose($('mode').value);
function resizeDraft() {
  const input = $('draft');
  if (!input.clientWidth) return;
  input.style.height = '';
  if (input.value) input.style.height = input.scrollHeight + 'px';
}
window.addEventListener('resize', resizeDraft);
$('draft').oninput = () => {
  const input = $('draft');
  resizeDraft();
  if (!input.value) receiver = null;
  else if (!receiver) receiver = agent;
  refreshComposer();
};
$('send').onclick = submit;
// While the keyboard is up on a phone the bottom navigation steps aside. Focus alone does not say so: a keyboard put
// away with the back key, or a hardware one, leaves the editor focused with the whole screen free.
let roomy = 0;
const viewHeight = () => window.visualViewport?.height ?? innerHeight;
function followKeyboard() {
  const editing = document.activeElement === $('draft');
  if (!editing) roomy = Math.max(roomy, viewHeight());
  $('workspace').classList.toggle('editing', editing && viewHeight() < (roomy || viewHeight()) - 120);
}
for (const type of ['focus', 'blur']) $('draft').addEventListener(type, () => setTimeout(followKeyboard, 250));
window.visualViewport?.addEventListener('resize', followKeyboard);
addEventListener('orientationchange', () => { roomy = 0; setTimeout(followKeyboard, 400); });
followKeyboard();
bindEditor($('draft'), submit, closePanels, () =>
  mobile.matches || navigator.maxTouchPoints > 0 || matchMedia('(any-pointer: coarse), (hover: none)').matches);
function upgradePanel(initial) {
  const config = state?.deployment ?? {};
  closePanels();
  const modes = [
    ['full', '完整升级', '测试通过后提交并推送 GitHub，部署远端，再切换本机。'],
    ['local', '仅升级本机', '测试、安装并恢复本机工作区。保留当前网页和 Git 历史。'],
    ['remote', '仅部署远端', '更新 Remote 服务和网页。本机继续执行，保留 Git 历史。'],
  ];
  let selected = modes.some(([key]) => key === initial) && config.enabled ? initial : config.enabled ? 'full' : 'local';
  const start = button('', () => {
    closeModal();
    action(['upgrade', selected]);
  }, 'primary');
  const summary = p('', 'releaseNote');
  const choices = div('releaseChoices');
  function selectMode(value) {
    selected = value;
    for (const child of choices.children) child.setAttribute('aria-pressed', String(child.dataset.mode === value));
    start.textContent = '开始' + modes.find(([key]) => key === value)[1].replace('仅', '');
    summary.textContent = value === 'full' ? config.destination + ' · 运行版本回滚后，GitHub 提交仍会保留。'
      : value === 'local' ? '等待所有工作区结束当前轮次，再重启并续跑。' : '部署到 ' + config.site + '，网页会自动重连。';
  }
  for (const [key, title, text] of modes) {
    const item = listButton(title, text, () => selectMode(key), { full: 'layers', local: 'command', remote: 'globe' }[key]);
    item.dataset.mode = key;
    item.disabled = !config.enabled && key !== 'local';
    choices.append(item);
  }
  selectMode(selected);
  const toggle = button(config.automatic ? '关闭' : '开启', () => {
    const set = () => action(['upgrade', 'auto', config.automatic ? 'off' : 'on']);
    if (config.automatic) { closeModal(); set(); }
    else confirmAction('开启自动完整升级', '在此自开发工作区中，每次成功交付源码修改后都将自动测试、提交并推送到 ' +
      config.destination + '，部署到 ' + config.site + ' 并更新本机。设置将持续生效，直到你关闭它。', set, '确认开启');
  }, 'secondary');
  modal('升级 Agora',
    div('row releaseInfo', tag('本机 ' + state.version), tag('Remote ' + (release?.version || '未知')),
      release?.web && tag('网页 ' + release.web.slice(0, 7))),
    choices,
    summary,
    config.enabled ? div('releaseAuto', stack('交付成功后自动完整升级', config.automatic ? '已开启 · 仅此工作区' : '已关闭 · 开启后持续生效'), toggle)
      : p(config.problem || '如需完整升级或远端部署，请先在本机配置 deploy.json。', 'muted'),
    div('actions', gap(), button('取消', closeModal, 'secondary'), start));
}
$('upgrade').onclick = () => upgradePanel();
// Every sign-in and refusal the relay remembers, newest first.
async function showLogins() {
  let data;
  try {
    const response = await fetch('/api/logins', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    data = await response.json();
  } catch {
    return notify('无法读取登录记录', true);
  }
  const when = (at) => new Date(at).toLocaleString('zh-CN', { hour12: false });
  const rows = (data.logins ?? []).map((l) => div('loginRow' + (l.ok ? '' : ' refused'),
    stack((l.ok ? '登录成功' : '密码错误' + (l.count > 1 ? ' × ' + l.count : '')) + ' · ' + l.browser, when(l.at) + ' · ' + l.address)));
  modal('登录记录',
    p(data.current ? '当前会话：' + data.current.browser + '，' + when(data.current.at) + ' 登录' : '当前会话在开始记录之前登录'),
    ...(rows.length ? rows : [p('还没有记录', 'muted')]),
    p('\n登录和密码错误各保留最近 50 次，同一网络 10 分钟内的密码错误合并为一条。看到不认识的登录，请在本机关闭分享并更换密码。', 'muted'));
}
$('guide').onclick = () => modal(
  '使用帮助',
  p('在本地 TUI 中点击 Remote，再选择「开启分享」。每个 TUI 只分享它所在的工作区。关闭分享或退出 TUI 后，浏览器会断开连接，后台任务继续。'),
  p('\n在顶部切换在线会话，手机上点右上角的概览切换会话。直接输入发给当前成员，@ 可以指定其他人。执行中发送会补充到当前轮，审批和待答问题仍由对应按钮处理。'),
  p('\n在任务页按目标与状态筛选，点开任务可查看交付和相关任务。团队页设置成员模型，资源页查看并发、共享资源与各型号用量。'),
  p('\n手机回车换行，点发送按钮提交。桌面端 Enter 发送，Shift + Enter 换行。模型和审批操作会直接影响本地任务。使用结束后请退出登录。'),
  p('\n开启审批提醒后，页面在后台时，新的审批和问题会弹出系统提醒，提醒中不显示命令内容。关闭页面后不再提醒。'),
  el('h3', '', '外观'),
  div('themeChoice', ...[['system', '跟随系统'], ['dark', '深色'], ['light', '浅色']].map(([value, label]) => {
    const choice = button(label, () => {
      try { if (value === 'system') localStorage.removeItem(themeKey); else localStorage.setItem(themeKey, value); } catch { /* storage off: the choice lasts until the page closes */ }
      applyTheme(value);
      for (const other of choice.parentElement.children) other.setAttribute('aria-pressed', String(other === choice));
    }, 'secondary');
    choice.setAttribute('aria-pressed', String(savedTheme() === value));
    return choice;
  })),
  div('actions', gap(), button(alertsOn() ? '关闭审批提醒' : '开启审批提醒', toggleAlerts, 'secondary'), button('登录记录', showLogins, 'secondary')),
);

for (const t of document.querySelectorAll('[data-tab]')) t.onclick = () => setTab(t.dataset.tab);
const QUICK_ACTIONS = {
  profiles, picker,
  history: () => historyPage(true),
  changes: () => compose('command', '/changes --project ' + currentProject()),
};
for (const b of document.querySelectorAll('[data-action]')) {
  b.onclick = () => {
    closePanels();
    (QUICK_ACTIONS[b.dataset.action] || (() => compose(b.dataset.action)))();
  };
}
fetch('/api/session').then((r) => (r.ok ? connect() : signIn())).catch(signIn);
