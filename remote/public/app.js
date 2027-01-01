import { executionTree, riskLabel, chatLayout, goalParts, goalWork, modelLoad, ownWords, sameTitle, sections, sectionOf, taskGroups, taskResume, taskTone, unseen } from './work.js';
import { activityInfo, ago, compact, messageTime, span, toolInfo, toolSummary } from './format.js';
import { show } from './show.js';
import { createFileBrowser, saveReport } from './files.js';
import { checkLabel, findingLabel, nextCheck, reportText, resolutionLabels, resolutionEvents } from './work.js';
import { chooseSession, stateReceiver } from './sync.js';
import { bindEditor, chatDestination, completing, onlyReads, search, tidy } from './composer.js';
import { createOutbox, setLoginScope } from './outbox.js';
import { lexer } from './marked.js';
import { changeSet, changesView, completionNote, createMarkdown } from './markdown.js';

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
  const color = getComputedStyle(document.documentElement).getPropertyValue('--side').trim();
  if (color) document.querySelector('meta[name=theme-color]')?.setAttribute('content', color);
}
applyTheme();
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => applyTheme());
const markdown = createMarkdown(lexer, el);
const icons = {
  eye: 'M2 12 Q12 -4 22 12 Q12 28 2 12Z M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  menu: 'M4 7h16M4 12h16M4 17h10',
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
  team: 'M15 8a4 4 0 1 0-8 0 4 4 0 1 0 8 0M3 21v-2a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v2M18 5q5 3 0 6m1 4q3 1 3 5',
  branch: 'M6 3v13m3 2a3 3 0 1 0-6 0 3 3 0 1 0 6 0M20 6a3 3 0 1 0-6 0 3 3 0 1 0 6 0m-3 3q0 9-8 9',
  chief: 'm3 6 4 5 5-8 5 8 4-5-3 11H6zm3 15h12',
  worker: 'm7 6-6 6 6 6m10-12 6 6-6 6M14 3l-4 18',
  folder: 'M2 5h7l3 3h10v12H2Z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  archive: 'M3 4h18v4H3zM5 8v12h14V8m-9 4h4',
  image: 'M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M17 8a1 1 0 1 0-2 0 1 1 0 0 0 2 0',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  wrap: 'M3 5h18M3 11h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 17h4',
  chat: 'M3 4h18v13H9l-6 4zM8 9h8M8 13h4',
  spark: 'm11 3 2.5 7 7 2.5-7 2.5L11 22l-2.5-7-7-2.5 7-2.5zM19 2v5m-2.5-2.5h5',
  claude: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4',
  shield: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 1 0 10 0M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z',
  screen: 'M3 4h18v12H3zM8 20h8m-4-4v4',
  nut: 'm12 2.5 8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5zM15.2 12a3.2 3.2 0 1 0-6.4 0 3.2 3.2 0 1 0 6.4 0',
  tasks: 'm3.5 6.5 1.6 1.6L8 5M3.5 13l1.6 1.6L8 11.500M3.5 19.500l1.6 1.600L8 18M12 6.500h9M12 13h9M12 19.500h9',
  gauge: 'M5 18.500a9 9 0 1 1 14 0M12 13.500l4-5',
  flag: 'M5 21V4h13l-3 4.5 3 4.500H5',
  check: 'm5 12.5 4.5 4.500L19 7',
  done: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M8 12.300l2.7 2.700L16 9.5',
  alert: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M12 7.500v5.500m0 3v.1',
  cross: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M9 9l6 6m0-6-6 6',
  stopped: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M8 12h8',
  updown: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
  down: 'M12 5v14m-6-6 6 6 6-6',
  next: 'm9 5 7 7-7 7',
  back: 'm15 5-7 7 7 7',
  copy: 'M9 9h11v11H9zM5.5 15H4V4h11v1.5',
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
  globe: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M3.5 9h17m-17 6h17M12 3q-5 9 0 18 5-9 0-18',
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

// Without what does not apply. A field that is there but empty says nothing either.
const present = (nodes) => nodes.filter((node) => node || node === 0);
function el(tag, cls = '', ...children) {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...present(children));
  return node;
}
const div = (cls, ...children) => el('div', cls, ...children);
const p = (text, cls = '') => el('p', cls, text);
const tag = (text, tone = '') => el('span', tone ? 'tag ' + tone : 'tag', text);
const stack = (title, sub, subCls = '') => div('stack', el('b', '', title), el('small', subCls, sub));
const field = (label, control) => el('label', 'field', label, control);
const gap = () => el('span', 'spacer');
// An element with a key keeps its place in a list that is updated, see show.js.
const keyed = (key, node) => Object.assign(node, { key });
const attrs = (node, values) => {
  for (const [name, value] of Object.entries(values)) node.setAttribute(name, value);
  return node;
};
const select = (opts, value, props) => Object.assign(el('select', '', ...opts.map(([l, v]) => new Option(l, v))), { value, ...props });
const button = (label, onClick, cls = '', image) => Object.assign(el('button', cls, image && icon(image), label), { type: 'button', onclick: onClick });
const iconButton = (image, label, onClick, cls = 'iconBtn') => attrs(button('', onClick, cls, image), { title: label, 'aria-label': label });
const listButton = (title, sub, onClick, image, cls = 'listBtn', subCls = '') => button(stack(title, sub, subCls), onClick, cls, image);
const spinner = () => el('span', 'spinner');
const empty = (image, title, text, ...actions) => div('empty', div('emptyIcon', icon(image)), el('h3', '', title), text && p(text), actions.length > 0 && div('choices', ...actions));

/** A few choices side by side. Works like a select: it has a `value` and calls `onchange`. */
function segmented(label, entries, value = '') {
  const box = attrs(div('segmented'), { role: 'group', 'aria-label': label });
  let chosen = '';
  const paint = () => { for (const option of box.children) option.setAttribute('aria-pressed', String(option.dataset.value === chosen)); };
  Object.defineProperty(box, 'value', { get: () => chosen, set: (next) => { chosen = next; paint(); } });
  Object.defineProperty(box, 'disabled', { set: (off) => { for (const option of box.children) option.disabled = off; } });
  box.fill = (list) => {
    box.replaceChildren(...list.map(([text, key, image]) => {
      const option = button(text, () => { if (chosen !== key) { box.value = key; box.onchange?.(); } }, '', image);
      option.dataset.value = key;
      return option;
    }));
    paint();
  };
  box.fill(entries);
  box.value = value;
  return box;
}

let noticeTimer;
function hideNotice() {
  clearTimeout(noticeTimer);
  $('notice').hidden = true;
}
// A dialog makes the page beside it deaf. So the notice belongs to the one on top, where it can be closed as well.
function placeNotice() {
  const box = $('notice'), top = [$('confirm'), $('modal')].find((dialog) => dialog.open) ?? document.body;
  if (box.parentElement !== top) top.append(box);
  // Above what opened last. An older browser has no such layer, and shows it inside the dialog.
  if (!box.showPopover || box.hidden) return;
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
}
for (const dialog of [$('modal'), $('confirm')]) dialog.addEventListener('close', () => { if (!dialog.open && dialog.contains($('notice'))) placeNotice(); });
function notify(text, failure = false) {
  const box = $('notice');
  box.className = failure ? 'danger' : '';
  box.setAttribute('role', failure ? 'alert' : 'status');
  box.replaceChildren(icon(failure ? 'alert' : 'done'), el('span', '', text), iconButton('close', '关闭提示', hideNotice));
  box.hidden = false;
  placeNotice();
  clearTimeout(noticeTimer);
  // Long enough to be read. What failed may ask for a next step, so it stays longer.
  noticeTimer = setTimeout(hideNotice, Math.min(20000, (failure ? 6000 : 3000) + text.length * 50));
}

// One dialog holds the page that is open. A page opened from another one offers the way back. `live` builds the body
// again from the newest state, so an open task shows what becomes of it.
let livePage, openedPages = 0;
function openPage({ title, body, cls = '', back, live }) {
  const box = $('modal');
  box.className = cls;
  $('modalTitle').textContent = title;
  $('back').hidden = !back;
  $('back').onclick = back ?? null;
  livePage = live;
  openedPages++;
  $('modalBody').replaceChildren(...present(body));
  $('modalBody').scrollTop = 0;
  if (!box.open) {
    box.showModal();
    placeNotice();
  }
}
const modal = (title, ...body) => openPage({ title, body });
const closeModal = () => $('modal').close();
const closeConfirm = () => $('confirm').close();
$('dismiss').onclick = closeModal;
// The event comes a moment after the dialog closed. By then the next page may be open in it, and that one goes on.
const onModalClosed = (run) => $('modal').addEventListener('close', () => { if (!$('modal').open) run(); });
onModalClosed(() => { livePage = undefined; });
// Asks above whatever is open, and gives it back afterwards.
function confirmAction(title, description, callback, label = '确认执行', risky = false) {
  $('confirmTitle').textContent = title;
  $('confirmBody').replaceChildren(...[description].flat().map((part) => typeof part === 'string' ? p(part) : part),
    div('actions', button('取消', closeConfirm, 'secondary'), button(label, () => {
      closeConfirm();
      callback();
    }, risky ? 'primary risky' : 'primary')));
  if ($('confirm').open) return;
  $('confirm').showModal();
  placeNotice();
}
const confirmBtn = (label, title, desc, fn, cls = '', image, okLabel) => button(label, () => confirmAction(title, desc, fn, okLabel, cls.includes('danger')), cls, image);
// What was typed in a dialog and not sent. A tap beside it, a flick or a shortcut must not lose it.
const typedIn = (box) => box.open && [...box.querySelectorAll('textarea, input:not([type=search])')].some((input) => input.value !== input.defaultValue);
for (const box of [$('modal'), $('confirm')]) {
  let outside = false;
  const beside = ({ target, clientX: x, clientY: y }) => {
    const area = box.getBoundingClientRect();
    return target === box && (x < area.left || x > area.right || y < area.top || y > area.bottom);
  };
  box.addEventListener('pointerdown', (event) => { outside = beside(event); });
  box.addEventListener('click', (event) => {
    if (!outside || !beside(event)) return;
    if (!typedIn(box)) box.close();
  });
}

// ── Static Maps & Formatters ─────────────────────────────────────────────────
const TASK_LABELS = {
  pending: '排队中', ready: '已派单', running: '执行中', waiting_dependency: '等待协作',
  awaiting_human: '等答复', paused: '已暂停', needs_reconciliation: '核验停止中',
  succeeded: '已交付', failed: '失败', timed_out: '已超时',
  cancelled: '已取消',
};
const taskLabel = (task) => task.status === 'ready' && task.queueReason ? '排队中' : task.statusLabel ?? TASK_LABELS[task.status];
const ACTIVE_STATUSES = new Set(['running', 'awaiting_human', 'ready', 'pending', 'waiting_dependency']);
const TURN_EVENTS = { failed: '本轮失败', cancelled: '已取消' };
const STAGE_NAMES = {
  build: '构建', test: '测试', package: '打包', stage: '验证镜像', publish: '发布代码', drain: '等待轮次结束',
  switch: '重启', check: '验证本机', deploy: '切换远端', verify: '核验公网版本',
  rollback: '回滚', done: '完成', failed: '升级未完成',
};
const ROLE_NAME = { chief: 'Chief', worker: 'Worker', codex: 'Codex', gemini: 'Gemini', claude: 'Claude', cyberPolicy: 'cyber_policy 备用', fallback: '额度备用' };
const ENGINE_NAME = { 'agy-acp': 'Gemini', 'codex-app-server': 'Codex', 'claude-code': 'Claude' };
const LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** The engine default in the workspace's profiles. */
const profileOf = (adapter) => adapter === 'agy-acp' ? 'gemini' : adapter === 'claude-code' ? 'claude' : 'codex';
const HINTS = { auto: '描述目标，@ 指定成员，/ 查看命令…', command: '输入工作区命令，例如 /status' };
// What was saved before an update may name a mode that is gone.
const knownMode = (mode) => Object.hasOwn(HINTS, mode) ? mode : 'auto';
const MODE_NAMES = { command: '命令' };
// Longer than this without a sign of life is worth a look.
const quietAfter = live => live.quietAfterMs ?? (live.tools?.count ? 900_000 : 120_000);
// Members carry the name of the directory before their own, as `main/w1`. A workspace has one directory, so it is left out.
const name = (id) => (id === 'chief' ? 'Chief' : String(id).replace(/^[^/]+\//, ''));
const modelFor = (id) => state.models?.find((m) => m.agentId === id);
const nodeFor = (id) => state.orgNodes.find((m) => m.agentId === id);
const phaseOf = (n) => n.running ? state.activity?.[n.agentId]?.phase ?? '执行中' : '';
const statusText = (n) => (!n.active ? '停用' : n.running ? '执行中' : n.resident ? '空闲' : '休眠');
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
const RESET_IDS = ['content', 'roster', 'summary', 'liveWork', 'identity', 'viewTitle', 'viewActions', 'mobileMember', 'context', 'request', 'mention', 'pending', 'unsent', 'modalBody', 'confirmBody'];
// Sent and not yet answered, by request ID. Each entry names its session. A lost connection or a restart of the computer
// keeps them: once the session is back, the page asks again and gets the result, and nothing runs twice.
const awaiting = new Map();
const mine = () => [...awaiting.values()].filter((entry) => entry.host === host);
let account, loginScope;
const tabStorage = {
  getItem: (key) => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
  removeItem: (key) => sessionStorage.removeItem(key),
};
let outbox = createOutbox();
let workspaces = new Map();
let externalShares = new Set();
let receiveState = stateReceiver();
let socket, reconnect, host, state, agent, receiver, dismissedUpgrade;
let active = false, tab = 'chat', handoff = false;
// The connection is lost and the page goes on showing what it had. Nothing is sent meanwhile, except what waits for it.
let detached = false, patienceEnds, missing;

// A refresh restores the editor and its recipient. What was sent and not confirmed is in the outbox.
let release, resume, reloaded;
const parkedDrafts = new Map();
// Requests already announced, the session they belong to, and the tab's own title.
const title = document.title, alerted = new Set();
let alertsReady = false, alertSession;
const viewKey = 'agora.view';
function restoreView() {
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
}
function clearLogin() {
  clearTimeout(flushing);
  alerted.clear();
  alertsReady = false;
  resetRequest = resetReceipt = undefined;
  alertSession = resume = reloaded = account = loginScope = past = undefined;
  parkedDrafts.clear();
  awaiting.clear();
  sentOver.clear();
  workspaces.clear();
  externalShares.clear();
  $('sessions').replaceChildren();
  $('myDevices').hidden = $('pairHint').hidden = $('pairHelp').hidden = true;
  $('myDevices').textContent = '配对电脑与管理设备';
  outbox.clear();
  setLoginScope(tabStorage);
  outbox = createOutbox();
  reset();
}
function enterLogin(identity) {
  const scope = identity?.scope || 'single';
  if (loginScope === scope) return;
  if (loginScope) clearLogin();
  account = identity;
  loginScope = scope;
  setLoginScope(tabStorage, scope);
  outbox = createOutbox(tabStorage);
  restoreView();
  $('myDevices').hidden = $('pairHint').hidden = $('pairHelp').hidden = !identity;
  if (identity) $('myDevices').textContent = '我的设备 · ' + identity.username;
}
function remember() {
  if (!host) return;
  if (resetReceipt?.host === host) {
    resume = undefined;
    parkedDrafts.delete(host);
    try { sessionStorage.removeItem(sessionKey); } catch { /* storage is optional */ }
    return;
  }
  resume = { host, workspace: workspaces.get(host), agent, receiver, tab, mode: $('mode').value, draft: $('draft').value };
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
  if (event.persisted) {
    $('workspace').hidden = true;
    reloading = true;
    location.reload();
  }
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
  files.reset();
  resetRequest = undefined;
  if (resetReceipt && resetReceipt.host === host) {
    const receipt = resetReceipt;
    resetReceipt = undefined;
    queueMicrotask(() => { if (loginScope && loginScope === receipt.scope) notify(receipt.message); });
  }
  requestedReport = catalogRequest = libraryRequest = changesRequest = undefined;
  handoff = follow = news = false;
  attach();
  chatRows = [];
  folds.clear();
  receiveState = stateReceiver();
  host = state = agent = receiver = undefined;
  tab = 'chat';
  taskScope = undefined; taskFilter = 'all';
  selectedTask=executionPage=pendingPanel=pendingFocus=undefined;
  taskScroll=0;
  clearPanelRequests();
  cache.clear();
  $('upgrade').hidden = $('upgradeProgress').hidden = $('notice').hidden = $('layout').hidden = true;
  $('waiting').hidden = false;
  $('draft').value = $('query').value = $('notice').textContent = '';
  $('draft').style.height = '';
  $('mode').value = 'auto';
  closeConfirm();
  closeModal();
  closeSuggest();
  closePanels();
  for (const id of RESET_IDS) $(id).replaceChildren();
  delete $('content').dataset.view;
  document.title = title;
  $('unsent').hidden = true;
  noteUnsent(resume?.host);
  layoutControls();
}
function noteUnsent(id) {
  const count = id ? outbox.due(id).length : 0;
  $('unsentNote').hidden = !count;
  $('unsentNote').textContent = count + ' 项内容尚未送达，原会话恢复后自动发送。';
}
// The page stays readable and the draft stays editable while the connection is away.
function detach() {
  detached = true;
  synced = false;
  clearTimeout(patienceEnds);
  patienceEnds = undefined;
  receiveState = stateReceiver();
  $('linkLost').hidden = false;
  $('sessions').disabled = true;
  $('workspace').classList.add('detached');
  changesRequest?.done({ message: '连接中断，恢复后请刷新' });
  render();
}
function attach() {
  detached = false;
  clearTimeout(patienceEnds);
  patienceEnds = undefined;
  $('linkLost').hidden = true;
  $('sessions').disabled = false;
  $('workspace').classList.remove('detached');
}
function signIn() {
  resume = undefined;
  awaiting.clear();
  active = false;
  clearTimeout(reconnect);
  socket?.close();
  socket = undefined;
  clearLogin();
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
  if (detached && !list.some((s) => s.id === host)) {
    // The computer comes back a moment after the page when the server restarts. Only later is its session gone.
    net('等待本机重连', true);
    missing = [list, next];
    patienceEnds ??= setTimeout(() => {
      const latest = missing;
      remember();
      reset();
      onSessions(...latest);
    }, 15000);
    return;
  }
  clearTimeout(patienceEnds);
  patienceEnds = undefined;
  if (host && !list.some(s => s.id === host)) { remember(); reset(); }
  const fmt = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  $('sessions').replaceChildren(...list.map((s) => new Option((s.device ? s.device + ' · ' : '') + s.workspace + '  ·  ' + fmt(s.since), s.id)));
  workspaces = new Map(list.map((s) => [s.id, s.workspace]));
  externalShares = new Set(list.filter(s => s.external && !s.restarting).map(s => s.id));
  if (!state?.offline) net('已连接', false);
  $('waitingTitle').textContent = '等待本机连接';
  if (!list.length) {
    $('sessions').append(new Option('暂无在线会话', ''));
    if (host || state || !$('modal').open) reset();
    $('sessions').disabled = true;
    return;
  }
  if (!host) selectSession(chooseSession(list, resume, lastSession()));
  else {
    $('sessions').value = host;
    if (detached) watchAgain();
  }
  if (list.find((s) => s.id === host)?.restarting) {
    handoff = true;
    closeModal();
    renderUpgrade();
  }
  // The list changes whenever a computer connects. What went into its old connection, or came out of it, may be lost.
  flush();
}

const WS_HANDLERS = {
  fileError({message}) { notify(message, true); },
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
    if (b.revision===1) {
      files.reset();
      cache.delete('content');
      pendingPanel=executionPage=pendingFocus=undefined;
      clearPanelRequests();
    }
    if (pendingFocus && pendingFocus.id===selectedTask && taskById(pendingFocus.id)) {
      const task=taskById(pendingFocus.id), detail=pendingFocus.detail;
      pendingFocus=undefined;
      taskScope=task.waveId;
      if (mobile.matches && detail) openTask(task);
    }
    // The first state after a restart or a change of session, or the first one over a new connection of the computer.
    // A result may have gone into the old one. Only now is it known whether the computer confirms requests.
    const back = handoff || !synced || b.revision === 1;
    handoff = false;
    synced = true;
    attempts = 0;
    net(b.offline ? '后台已断开' : '已连接', !!b.offline);
    agent = b.agent;
    if (detached) attach();
    renderUpgrade();
    $('layout').hidden = false;
    $('waiting').hidden = true;
    layoutControls();
    render();
    if (back) flush(true);
  },
  result(b) {
    if (requests.has(b.id)) return requests.get(b.id)(b);
    if (b.panel || b.files) return;
    if (resetRequest && b.id === resetRequest.id) return resetRequest.done(b);
    if (b.reset) return;
    if (libraryRequest && b.id === libraryRequest.id) return libraryRequest.done(b);
    if (b.library) return;
    if (b.report) {
      if (b.id === requestedReport?.id) {
        const { back } = requestedReport;
        requestedReport = undefined;
        reportPage(b.report, back);
      }
      return;
    }
    if (changesRequest && b.id === changesRequest.id) return changesRequest.done(b);
    if (b.changes !== undefined) return;
    if (catalogRequest && b.id === catalogRequest.id) return catalogRequest.done(b.catalog);
    if (b.catalog) return;
    const req = awaiting.get(b.id);
    if (b.accepted) {
      outbox.remove(b.id);
      return refreshComposer();
    }
    sentOver.delete(b.id);
    if (b.undelivered) {
      // An older computer confirms nothing, so its requests are kept only now that nobody has received this one.
      // It is still awaited, and the page goes on showing it.
      if (req && !outbox.has(b.id)) outbox.add(req);
      refreshComposer();
      return notify('正在重启，完成后自动发送');
    }
    awaiting.delete(b.id);
    outbox.remove(b.id);
    if (b.refused && req?.draft) {
      // Nothing ran. The words go back to the editor, or stay beside it while it is in use.
      if ($('draft').value) outbox.add({ ...req, refused: b.message });
      else edit(req);
    }
    if (req?.echo) render();
    refreshComposer();
    notify(b.message, !b.ok);
  },
  history(b) { takeHistory(b); },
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
  }, Math.max(patience, state && synced ? 0 : 12000, arrival - asked));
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
  if (code === 4001) return signIn();
  if (state) detach();
  else {
    remember();
    reset();
    $('sessions').replaceChildren();
    $('waitingTitle').textContent = '正在重新连接';
  }
  net('重新连接中', true);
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
    if (msg.type === 'sessions') {
      enterLogin(msg.identity);
      return onSessions(msg.list, msg.release);
    }
    if (msg.host && msg.host === host) WS_HANDLERS[msg.type]?.(msg.body);
  };
  ws.onclose = (e) => lost(ws, e.code);
}
function send(type, body) {
  // The relay can answer before the computer is back, and drops what it cannot pass on.
  const err = handoff && type !== 'watch' ? '正在重启，操作未发送'
    : !host || socket?.readyState !== WebSocket.OPEN || (detached && type !== 'watch') ? '连接中断，操作未发送' : '';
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
  if (!id || !workspaces.has(id) || id === host) return;
  if (detached) return notify('连接恢复后才能切换会话', true);
  if (host) remember();
  if (resume?.draft && resume.host !== id) {
    parkedDrafts.set(resume.host, resume);
    if (parkedDrafts.size > 24) parkedDrafts.delete(parkedDrafts.keys().next().value);
  }
  const view = resume?.host === id ? resume : parkedDrafts.get(id);
  parkedDrafts.delete(id);
  // Another session's requests are not news: its first state only shows them. The same session again, as after a
  // reconnect, still announces what arrived in between.
  if (id !== alertSession) alertsReady = false;
  alertSession = id;
  reset();
  host = id;
  try { sessionStorage.setItem(sessionKey, id); } catch { /* storage off: a reload opens the first session */ }
  $('sessions').value = id;
  if (view) {
    ({ agent, receiver } = view);
    tab = Object.hasOwn(TAB_VIEWS, view.tab) ? view.tab : 'chat';
    $('mode').value = knownMode(view.mode);
    $('draft').value = view.draft;
    $('draft').dispatchEvent(new Event('input'));
  }
  resume = undefined;
  noteUnsent(id);
  synced = false;
  send('watch', { agent, updates: true, rows: true });
}
/** The same session over a new connection. What is open stays open, and the first state brings the rest up to date. */
function watchAgain() {
  synced = false;
  receiveState = stateReceiver();
  send('watch', { agent, updates: true, rows: true });
}
/** Returns whether the member is open now. */
function selectAgent(id, destination = 'chat') {
  if (!nodeFor(id)) return false;
  if (detached && id !== agent) {
    notify('连接恢复后才能切换成员', true);
    return false;
  }
  closePanels();
  closeModal();
  if (agent !== id) {
    if (!$('draft').value) receiver = null;
    agent = id;
    send('watch', { agent, updates: true, rows: true });
  }
  tab = destination;
  render();
  return true;
}
/** `words` are the user's own, for the conversation. They show at once, until the transcript holds them. */
function action(args, target = agent, extra, draft, words) {
  const id = crypto.randomUUID();
  const body = { id, ack: true, args, agent: target, ...extra };
  if (new Blob([JSON.stringify(body)]).size > 31200) {
    notify('内容过长，请分段发送', true);
    return false;
  }
  const seen = target === state?.agent ? state.lines.filter((line) => ownWords(line) === words).length : 0;
  return transmit({ id, body, args, draft, ...(words && { echo: { words, seen, at: Date.now() } }) });
}
function transmit(request) {
  const entry = { ...request, host, workspace: workspaces.get(host) };
  // A message written while the connection is away goes out when it is back, like one that was lost on the way.
  if (detached && request.echo && state?.acks) {
    outbox.add(entry);
    awaiting.set(entry.id, entry);
    refreshComposer();
    notify('连接恢复后自动发送');
    return true;
  }
  if (!sendAction(request)) return false;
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
  // The first state sends everything that waits.
  if (detached || !host) return;
  // Written while the connection was away for long, and never sent: the user may have moved on, and decides.
  const due = new Set(outbox.due(host).map((entry) => entry.id));
  const late = mine().filter(({ id }) => outbox.has(id) && !due.has(id) && !sentOver.has(id));
  for (const { id } of late) awaiting.delete(id);
  if (late.length && state) render();
  const recent = (entry) => { const [over, at] = sentOver.get(entry.id) ?? []; return !again && over === socket && Date.now() - at < 5000; };
  const asked = [...(state?.acks ? mine() : []), ...outbox.due(host)].filter((entry) => !recent(entry));
  const target = host, scope = loginScope, queue = [...new Map(asked.map((entry) => [entry.id, entry])).values()];
  const next = () => {
    if (loginScope !== scope || !host || host !== target || handoff || socket?.readyState !== WebSocket.OPEN) return;
    for (const entry of queue.splice(0, 8)) if (sendAction(entry)) awaiting.set(entry.id, entry);
    refreshComposer();
    if (queue.length) flushing = setTimeout(next, 400);
  };
  next();
}
function edit({ draft, body }) {
  $('mode').value = knownMode(draft.mode);
  $('draft').value = draft.text;
  receiver = state?.orgNodes.some((n) => n.agentId === body.agent) ? body.agent : undefined;
  resizeDraft();
}
// A form whose last word is free text. When it is refused, the text goes to the command editor.
function actionText(args, target) {
  const words = args.slice(0, -1).map((word) => /\s/.test(word) ? '"' + word + '"' : word);
  return action(args, target, { verbatim: true }, { mode: 'command', text: '/' + words.join(' ') + ' -- ' + args.at(-1) });
}

// ── Responsive Panels ────────────────────────────────────────────────────────
const mobile = matchMedia('(max-width:760px)');
const overlay = matchMedia('(max-width:1239px)');
const overviewKey = 'agora.overview';
try { if (localStorage.getItem(overviewKey) === 'hidden') $('layout').classList.add('hideRight'); } catch { /* storage off: the overview opens with the page */ }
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
  const cls = overlay.matches ? 'showRight' : 'hideRight';
  const on = $('layout').classList.toggle(cls);
  panelState();
  if (overlay.matches) {
    if (on) $('right').scrollTop = 0;
    return $(on ? 'closeRight' : 'details').focus();
  }
  try { if (on) localStorage.setItem(overviewKey, 'hidden'); else localStorage.removeItem(overviewKey); } catch { /* storage off: the choice lasts until the page closes */ }
}
function toggleLeft() {
  $('layout').classList.toggle('showLeft');
  panelState();
}
const onMediaChange = () => {
  closePanels();
  layoutControls();
  if (state) render();
};
mobile.onchange = overlay.onchange = onMediaChange;

// Under a finger a panel follows towards the edge that it came from. Far or fast enough closes it.
function draggable(handle, panel, [axis, sign], able, close) {
  let start, began, gone = 0;
  const end = (event) => {
    if (start === undefined) return;
    const fast = gone / Math.max(1, event.timeStamp - began) > 0.5;
    const closing = event.type === 'pointerup' && (gone > 110 || (fast && gone > 24));
    start = undefined;
    gone = 0;
    panel.style.transition = panel.style.transform = '';
    if (closing) close();
  };
  handle.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch' || !event.isPrimary || !able()) return;
    start = event['client' + axis];
    began = event.timeStamp;
  });
  handle.addEventListener('pointermove', (event) => {
    if (start === undefined) return;
    const way = (event['client' + axis] - start) * sign;
    if (!gone && way < 8) return;
    // From here on it is no tap on what lies under the finger.
    if (!gone) handle.setPointerCapture(event.pointerId);
    gone = Math.max(1, way);
    panel.style.transition = 'none';
    panel.style.transform = `translate${axis}(${gone * sign}px)`;
  });
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}
draggable($('left'), $('left'), ['X', -1], () => $('layout').classList.contains('showLeft'), closePanels);
draggable($('right'), $('right'), ['X', 1], () => $('layout').classList.contains('showRight'), closePanels);
draggable(document.querySelector('.dialogHead'), $('modal'), ['Y', 1], () => mobile.matches && !typedIn($('modal')), closeModal);

// ── View Renderers ───────────────────────────────────────────────────────────
// Every view is built anew from the state and put in place by `show`, which changes only what differs.
const pressable = (cls, onClick, ...children) => Object.assign(el('button', cls, ...children), { type: 'button', onclick: onClick });
function avatar(n) {
  // A worker shows its engine: Gemini and Claude apart from Codex.
  const engine = n.role === 'worker' ? modelFor(n.agentId)?.engineKind : undefined;
  const kind = engine === 'agy-acp' ? 'gemini' : engine === 'claude-code' ? 'claude' : n.role;
  return div('avatar ' + kind, icon(kind === 'gemini' ? 'spark' : kind),
    el('span', 'presence ' + (n.running ? 'busy' : n.resident ? 'idle' : 'sleep')));
}
const setTab = (next) => {
  tab = next;
  render();
};

function renderIdentity(n) {
  const m = modelFor(agent), phase = phaseOf(n), label = modelLabel(m);
  if (dirty('identity', [n, m, phase])) {
    show($('identity'), [
      attrs(pressable('who', () => mobile.matches ? toggleLeft() : selectAgent(agent, 'models'), avatar(n),
        div('stack', el('b', '', name(agent)), el('small', 'model', label), el('small', phase ? 'doing' : 'state', phase || statusText(n)))),
      { title: [name(agent), statusText(n), label].join(' · ') }),
      attrs(pressable('modelChip', () => modelForm(agent), el('span', '', label), icon('updown')), { title: '更换型号', 'aria-label': '更换型号，当前 ' + label }),
    ]);
    show($('mobileMember'), [avatar(n), stack(name(agent), label), iconButton('sliders', '更换型号', () => modelForm(agent))]);
  }
  const { title: heading, count, actions } = TAB_VIEWS[tab];
  show($('viewTitle'), heading ? present([el('h2', '', heading), count && el('small', '', count())]) : []);
  show($('viewActions'), actions?.() ?? []);
}

function renderRoster() {
  const query = $('query').value.trim().toLowerCase();
  const list = state.orgNodes.filter((n) => (n.agentId + ' ' + modelLabel(modelFor(n.agentId))).toLowerCase().includes(query));
  const phases = list.map(phaseOf);
  if (!dirty('roster', [agent, list, state.models, state.retired, phases])) return;
  $('query').placeholder = '搜索 ' + state.orgNodes.length + ' 位成员或模型';
  const rows = [];
  for (const n of list) {
    const m = modelFor(n.agentId), phase = phaseOf(n), label = name(n.agentId);
    const row = pressable('person' + (agent === n.agentId ? ' active' : ''), () => selectAgent(n.agentId, tab === 'models' ? 'models' : 'chat'),
      avatar(n), div('stack', el('b', '', label), el('small', phase ? 'doing' : '', phase || modelLabel(m))), n.temporary && tag('临时'));
    const about = [label, phase || statusText(n), modelLabel(m), n.temporary && '临时'].filter(Boolean).join(' · ');
    rows.push(keyed(n.agentId, attrs(row, { title: about, 'aria-label': about, 'aria-current': String(agent === n.agentId) })));
  }
  if (state.retired?.length && !query) rows.push(keyed('retired', el('details', 'pastMembers',
    el('summary', '', '已归档或暂停成员 · ' + state.retired.length), ...state.retired.map((id) => p(name(id), 'muted')))));
  show($('roster'), rows.length ? rows : [p('没有匹配的成员', 'noMatch')]);
}

function usageView(stats) {
  if (!stats) return null;
  const amount = (label, value) => div('row', label, gap(), attrs(el('code', '', compact(value)), { title: value == null ? '引擎未报告' : value.toLocaleString('en-US') }));
  return keyed('usage', el('details', 'usage',
    el('summary', '', stats.turns + ' 轮 · 累计执行 ' + span(stats.elapsedMs)),
    ...Object.entries(stats.engines).map(([engine, u]) =>
      div('meter', el('strong', '', engine + ' · ' + u.turns + ' 轮'),
        amount('新增输入', u.freshInputTokens), amount('缓存输入', u.cachedInputTokens), amount('输出', u.outputTokens), amount('推理', u.reasoningOutputTokens),
        u.elapsedMs != null && div('row', '执行时间', gap(), el('code', '', span(u.elapsedMs))),
        u.contextUsedTokens != null && div('row', '上下文', gap(), el('code', '', compact(u.contextUsedTokens) + ' / ' + compact(u.contextWindowSize))))),
    p('推理量单列，不重复加入输出。引擎未报告时显示 —。', 'muted')));
}

function showTasks(filter = 'all') {
  closePanels();
  taskScope = state.goal?.waveId || '';
  taskFilter = filter;
  setTab('tasks');
}

function openRequest(t) {
  const input = state.pendingUserInputs.find((q) => q.taskId === t.taskId);
  if (input) return openReply(input);
  if (modelFor(t.assignee)?.hold?.waveId === t.waveId) return selectAgent(t.assignee, 'models');
  openTask(t);
}
const liveOf = (t) => t.status === 'running' ? state.activity?.[t.assignee] ?? t.activity : undefined;
const isQuiet = (live) => !!live && Date.now() - live.at >= quietAfter(live);

// The narrow layout and a collapsed sidebar share this one-line summary.
function showLiveWork(work) {
  const { running, requests, waiting, issues } = work;
  const badge = $('badge');
  for (const mark of [badge, ...document.querySelectorAll('.navBadge')]) Object.assign(mark, { hidden: !requests.length, textContent: requests.length || '' });
  badge.parentElement.setAttribute('aria-label', '任务' + (requests.length ? '，当前目标有 ' + requests.length + ' 项待处理' : ''));
  const parts = [];
  if (running.length) parts.push(keyed('running', pressable('shortLive', () => showTasks('running'), spinner(), running.length + ' 项执行中')));
  else if (waiting.length) parts.push(keyed('waiting', button(waiting.length + ' 项等待中', () => showTasks('waiting'), 'shortWait', 'clock')));
  if (requests.length) {
    const label = requests.every((t) => t.status === 'awaiting_human') ? ' 项等你答复' : ' 项待处理';
    parts.push(keyed('requests', button(requests.length + label, () => requests.length === 1 ? openRequest(requests[0]) : showTasks('attention'), 'warn')));
  } else if (issues.length) {
    const failed = issues.some((t) => taskTone(t) === 'danger');
    parts.push(keyed('issues', button(issues.length + ' 项待核对', () => showTasks('attention'), failed ? 'danger' : 'warn')));
  }
  const live = !parts.length && Object.keys(state.activity ?? {}).find((id) => nodeFor(id));
  if (live) parts.push(keyed('member', pressable('shortLive', () => selectAgent(live), spinner(), name(live) + ' · ' + state.activity[live].phase)));
  const quiet = running.some((t) => isQuiet(liveOf(t)));
  $('liveWork').hidden = !parts.length;
  show($('liveWork'), [...parts, gap(), keyed('open', button(quiet ? '有任务无更新 ›' : '详情 ›', () => live ? selectAgent(live) : showTasks(), quiet ? 'openWork warn' : 'openWork'))]);
}
// Ages and running times on screen go on although nothing arrives.
setInterval(() => {
  if (document.hidden || !state || !host) return;
  for (const slot of ['summary', 'content']) cache.delete(slot);
  render();
}, 5000);

function briefTitle(title = '') {
  // One line of plain words. Titles often hold the marks of Markdown.
  const line = title.replace(/`+|\*\*/g, '').replace(/\s+/g, ' ').trim();
  return line.length > 100 ? line.slice(0, 99) + '…' : line;
}
const taskById = (id) => state.tasks?.find((t) => t.taskId === id);
const goalById = (id) => state.goals?.find(g => g.waveId === id) ?? (state.goal?.waveId === id ? state.goal : undefined);
// The state of a task as a sign. Its color never stands alone: the words are beside it.
function stateIcon(t) {
  const section = sectionOf(t);
  if (section === 'running') return el('i', 'sign running' + (isQuiet(liveOf(t)) ? ' quiet' : ''), spinner());
  const failed = taskTone(t) === 'danger';
  return el('i', 'sign ' + (failed ? 'danger' : section),
    icon(failed ? 'cross' : section === 'attention' ? 'alert' : section === 'waiting' ? 'clock' : t.status === 'succeeded' ? 'done' : 'stopped'));
}

// ── Overview ─────────────────────────────────────────────────────────────────
// One bar for the whole goal: delivered, running, needing attention. What is left of the track has not started or waits.
function goalBar(parts) {
  const { total, delivered, running, attention, waiting } = parts;
  const pieces = [['delivered', '已交付', delivered, 'closed'], ['running', '执行中', running, 'running'], ['attention', '待处理', attention, 'attention'], ['waiting', '等待', waiting, 'waiting']];
  const bar = attrs(div('goalBar', ...pieces.slice(0, 3).filter(([, , n]) => n > 0).map(([kind, label, n]) => {
    const piece = keyed(kind, attrs(el('span', kind), { title: label + ' ' + n + ' 项' }));
    piece.style.flexGrow = n;
    return piece;
  })), { role: 'img', 'aria-label': '共 ' + total + ' 项任务，' + pieces.filter(([, , n]) => n).map(([, label, n]) => label + ' ' + n).join('，') });
  const rest = el('span', 'rest');
  rest.style.flexGrow = Math.max(0, total - delivered - running - attention);
  bar.append(rest);
  const legend = ([kind, label, n, filter]) => keyed(kind, pressable(kind, () => showTasks(filter), el('b', '', kind === 'delivered' ? n + ' / ' + total : n), label));
  const others = pieces.slice(1).filter(([, , n]) => n > 0);
  return [keyed('progress', div('goalLegend', legend(pieces[0]))), bar, others.length > 0 && keyed('rest', div('goalLegend', ...others.map(legend)))];
}
function goalCard(g, tasks, work) {
  const root = tasks.find((t) => t.taskId === g.rootId);
  const tone = g.label === '失败' ? 'danger' : g.exceptions || ['待处理', '有例外'].includes(g.label) ? 'warn' : g.open && g.active ? 'good' : '';
  let at = g.updated;
  for (const t of tasks) if (t.waveId === g.waveId) at = Math.max(at, liveOf(t)?.at ?? 0);
  return keyed('goal', div('goalCard',
    div('goalHead', tag(g.label, tone), gap(), el('small', '', '用时 ' + span((g.open ? Date.now() : g.updated) - g.started))),
    root ? button(g.title, () => openTask(root), 'goalTitle') : el('h3', 'goalTitle', g.title),
    ...goalBar(goalParts(g, work)),
    g.open && g.acceptanceLabel && el('small','',g.acceptanceLabel),
    div('goalFoot', g.open && el('small', '', ago(at) + '更新'), gap(), cancelGoalButton(g, 'link danger'), button('全部任务 ›', () => showTasks(), 'link'))));
}
function workLink(t) {
  const live = liveOf(t), quiet = isQuiet(live), tone = quiet ? 'warn' : taskTone(t);
  const row = pressable('sideItem', () => openTask(t), stateIcon(t), div('sideInfo',
    div('row', el('b', '', name(t.assignee)), el('span', 'phase ' + tone, quiet ? span(Date.now() - live.at) + '无更新' : live?.phase || taskLabel(t))),
    el('small', '', toolSummary(live?.tools) || t.queueReason || briefTitle(t.title))));
  row.title = [t.title, t.queueReason, live && live.phase + ' · ' + ago(live.at) + '更新'].filter(Boolean).join(' · ');
  return keyed(t.taskId, row);
}

function renderSummary() {
  const { scheduler: s, goal, tasks = [], usage, activity } = state;
  if (!dirty('summary', [s, tasks, goal, usage, activity, state.models, state.pendingUserInputs])) return;
  const work = goalWork(tasks, goal);
  showLiveWork(work);
  const { requests, running, rows } = work;
  $('overviewTitle').textContent = goal ? '当前目标' : '工作区概览';
  const busy = s.daemon?.execution ?? s.execution;
  const active = running.length ? running.length + ' 项执行中' : work.waiting.length ? work.waiting.length + ' 项等待中' : '';
  const items = rows.slice(0, 5), rest = rows.length - items.length;
  show($('summary'), present([
    goal && goalCard(goal, tasks, work),
    ...requests.slice(0, 2).map((t) => keyed('need ' + t.taskId, pressable('needsYou', () => openRequest(t),
      div('row', icon('chat'), el('strong', '', t.status === 'awaiting_human' ? '等你答复' : taskLabel(t)), gap(), el('span', '', name(t.assignee))),
      div('row', el('b', '', briefTitle(t.title)), icon('next'))))),
    requests.length > 2 && keyed('more needs', button('查看全部 ' + requests.length + ' 项待处理 ›', () => showTasks('attention'), 'link')),
    items.length > 0 && keyed('work label', div('sectionLabel', goal?.open ? '协作进度' : '任务记录', gap(), el('small', running.length ? 'good' : '', active))),
    ...items.map(workLink),
    rest > 0 && keyed('more work', button('另有 ' + rest + ' 项 ›', () => showTasks(), 'link')),
    keyed('load', pressable('sideLoad', () => { closePanels(); setTab('resources'); },
      icon('gauge'), el('span', '', s.daemon ? '本机负载' : '工作区负载'), meter(busy.active, busy.limit, '执行轮次'), el('b', '', busy.active + ' / ' + busy.limit))),
    usageView(usage),
  ]));
}
/** A quantity against its limit. The color turns once the limit is near. */
function meter(used, limit, label) {
  const bar = Object.assign(el('progress', used >= limit ? 'meterBar full' : used >= limit * 0.8 ? 'meterBar high' : 'meterBar'), { max: limit, value: used });
  return attrs(bar, { 'aria-label': label + ' ' + used + ' / ' + limit });
}

// ── Tasks ────────────────────────────────────────────────────────────────────
// Detail reads are scoped to the selected share. Neither the inspector nor a
// confirmation belongs to the chat transcript or the offline message outbox.
let selectedTask, executionPage, pendingPanel, pendingFocus, pendingStop, taskScroll=0;
const requests=new Map();
function clearPanelRequests() {
  pendingStop=undefined;
  for (const callback of requests.values()) clearTimeout(callback.timer);
  requests.clear();
}
function panelRequest(type, body, done) {
  const id=crypto.randomUUID(), scope=host;
  if (!send(type,{id,...body})) {
    queueMicrotask(()=>{if (scope===host) done({ok:false,message:'请求未发送，请重新连接'});});
    return;
  }
  const timer=setTimeout(()=>{
    if (!requests.delete(id)) return;
    if (scope===host) done({ok:false,message:'未收到回执，请刷新核实'});
  },22000);
  const callback=b=>{clearTimeout(timer);requests.delete(id);if(scope===host)done(b);};
  callback.timer=timer;
  requests.set(id,callback);
}
const files = createFileBrowser({
  el, div, icon, button, iconButton, pressable, empty, spinner, notify, attrs,
  ask: (query, done) => panelRequest('history', { files: query }, done),
  backToTasks: () => setTab('tasks'),
});
function taskOutputs(task) {
  return state.files && task && keyed('outputs', button('任务产物', () => {
    closeModal();
    closePanels();
    files.outputs(task.taskId, briefTitle(task.title));
    setTab('files');
  }, 'secondary', 'folder'));
}
function loadPanel(id, before) {
  const seq=state.taskSnapshotSeq;
  if (!state.goals || detached || state.offline || pendingPanel?.id===id) return;
  const request={id,seq};
  pendingPanel=request;
  panelRequest('history',{panel:{taskId:id,before}},b=>{
    if (pendingPanel!==request) return;
    pendingPanel=undefined;
    if (selectedTask!==id) {cache.delete('content');render();return;}
    if (!b.ok) {executionPage={taskId:id,error:b.message,seq};}
    else if (b.panel?.taskId===id) {
      const timeline=before&&executionPage?.taskId===id ? [...executionPage.timeline,...b.panel.timeline]:b.panel.timeline;
      executionPage={...b.panel,timeline,seq};
    }
    cache.delete('content');
    render();
  });
}

function focusExecution(id,detail=true) {
  selectedTask=id; taskFilter='all';
  pendingFocus=undefined;
  if (taskById(id)) taskScope=taskById(id).waveId;
  if (!taskById(id)) {
    pendingFocus={id,detail};
    send('history',{id:crypto.randomUUID(),focusTask:id});
  }
  else if (mobile.matches && detail) openTask(taskById(id));
  cache.delete('content');
  render();
}
function selectGoal(id) {
  taskScope=id;
  taskFilter='all';
  selectedTask=undefined;
  const goal=state.goals?.find(g=>g.waveId===id);
  if (goal) focusExecution(goal.attention[0]||goal.rootId,false);
  else render();
}

// This decision belongs to the open panel. Never put it in the reconnect outbox.
function stopReview(task, data) {
  if (!data.interrupted?.length) return;
  const {taskId, revision, stopTicket:ticket} = data;
  const attempts = data.interrupted.map(r => r.attemptId).join('、');
  if (data.automaticStop) return keyed('stop:'+taskId, div('execRisk',
    el('strong','','执行中断，正在自动核验原会话和作业'),
    p('核实停止后由 Chief 决定是否恢复。已暂停或取消的任务保持原状态。'),
    el('small','',attempts)));
  const busy = pendingStop === taskId;
  const confirm = () => {
    if (pendingStop || detached || handoff || state.offline || selectedTask !== taskId ||
        taskById(taskId)?.revision !== revision || executionPage?.stopTicket !== ticket)
      return notify('连接或任务已变化，请刷新后重新核对', true);
    pendingStop = taskId;
    cache.delete('content');
    render();
    panelRequest('action', {confirmStopped:{taskId,ticket}}, result => {
      pendingStop = undefined;
      notify(result.message || '未收到确认，请刷新任务核对状态', !result.ok);
      if (executionPage?.taskId === taskId) executionPage = undefined;
      cache.delete('content');
      render();
    });
  };
  const control = ticket && button(busy ? '核验中…' : '确认旧执行已停止', () =>
    confirmAction('确认旧执行已停止？', [
      briefTitle(task.title), name(task.assignee) + ' · ' + taskId, '本次核对 ' + attempts,
      '请先核实有关进程、文件改动和外部作业。手动确认后将归还资源，任务不会自动恢复。',
    ], confirm, '我已核对，确认停止', true), 'secondary', 'check');
  if (control) control.disabled = !!pendingStop || detached || handoff || !!state.offline || task.revision !== revision;
  return keyed('stop:'+taskId, div('execRisk',
    el('strong','','执行中断，缺少原会话或外部作业的停止依据'),
    ...data.interrupted.map(r => keyed(r.intentId, el('small','',r.attemptId+' · '+new Date(r.at).toLocaleTimeString('zh-CN',{hour12:false})))),
    control ? p('核对旧执行和外部作业已停止后再确认。需要继续时，请单独恢复任务。') :
      p('请在本机任务页按 x 确认，或运行 agora confirm-stopped '+taskId+'。'),
    control));
}

function executionHistory(task) {
  const id=task.taskId;
  if (!state.goals) return;
  const data=executionPage?.taskId===id ? executionPage:undefined;
  if (selectedTask===id && (!data||data.seq!==state.taskSnapshotSeq) && pendingPanel?.id!==id)
    loadPanel(id);
  if (!data || data.error) return div('execHistory',p(data?.error||'正在读取执行记录…','muted'),
    data?.error&&button('重新读取',()=>loadPanel(id),'link'));
  return keyed('timeline:'+id,div('execHistory',
    stopReview(task,data),
    div('sectionLabel','执行时间线',gap(),button('刷新',()=>loadPanel(id),'link')),
    ...data.timeline.map((e,i)=>keyed(e.seq?'seq:'+e.seq:'t:'+i,div('execEvent',
      el('time','',new Date(e.at).toLocaleTimeString('zh-CN',{hour12:false})),
      stack(e.label,e.attemptId||'任务')))),
    !data.timeline.length&&p('暂无可查记录','muted'),
    data.before&&button('更早的记录',()=>loadPanel(id,data.before),'link')));
}
let taskScope, taskFilter = 'all';
// Goals that the user folded or unfolded against the rule, by goal and filter.
const folds = new Map();
let requestedReport;
function showReport(task, back, reportBefore, resolutionBefore) {
  const id = crypto.randomUUID();
  if (send('history', { id, reportTaskId: task.taskId, reportBefore, resolutionBefore })) requestedReport = { id, back };
}

const resolutionTone=s=>s==='resolved'?'good':s==='reopened'||s==='overdue'?'danger':s==='dismissed'||s==='live'?'':'warn';
function historyPage(includeClosed=false,cursors=[]) {
  const here=()=>historyPage(includeClosed,cursors);
  const controls=div('resolutionTools',
    div('segmented',...['需跟进','全部记录'].map((text,n)=>attrs(button(text,()=>historyPage(!!n)),{'aria-pressed':String(!!n===includeClosed)}))),
    iconButton('refresh','重新盘点',()=>historyPage(includeClosed)));
  const results=div('resolutionList',spinner());
  openPage({title:'历史收尾',cls:'sheet',body:[controls,results]});
  const ticket=openedPages;
  panelRequest('history',{unresolved:{cursor:cursors.at(-1),includeClosed}},r=>{
    if(ticket!==openedPages || !$('modal').open)return;
    if(!r.ok || !r.unresolved)return results.replaceChildren(empty('alert','无法读取历史',r.message,button('重试',here,'secondary')));
    const {entries,counts:c,nextCursor,at}=r.unresolved;
    const headline=div('resolutionStats',...[[c.tasks,'来源任务'],[c.items,'待处理项'],[c.findings,'未解决发现']].map(([n,title])=>
      div('',el('b','',n),el('small','muted',title))));
    const meta=el('small','muted',[new Date(at).toLocaleTimeString(),'延期 '+c.deferred,'资料不足 '+c.unavailable,'原任务未结束 '+c.active].join(' · '));
    const rows=entries.map(s=>{
      const t=taskById(s.taskId);
      const row=pressable('resolutionRow',()=>{
        if(s.state==='live'){closeModal();focusExecution(s.taskId);return;}
        showReport(s,here);
      },div('resolutionTop',tag(s.label||resolutionLabels[s.state],resolutionTone(s.state)),
        el('small','muted',[s.checkId,s.findingId,s.owner,s.due].filter(Boolean).join(' · '))),
        el('b','',s.title||t?.title||s.taskId),el('small','',[s.taskId,s.next].filter(Boolean).join(' · ')),icon('next'));
      row.disabled=s.state==='unavailable';
      return row;
    });
    const nav=div('resolutionTools',button('上一页',()=>historyPage(includeClosed,cursors.slice(0,-1)),'secondary'),
      el('small','muted','第 '+(cursors.length+1)+' 页'),button('下一页',()=>historyPage(includeClosed,[...cursors,nextCursor]),'secondary'));
    nav.firstElementChild.disabled=!cursors.length;
    nav.lastElementChild.disabled=!nextCursor;
    results.replaceChildren(headline,meta,...(rows.length?rows:[empty('done','没有匹配的记录','')]),...(nextCursor||cursors.length?[nav]:[]));
  });
}

function resolutionPanel(t,back){
  const r=t.resolution;
  if(!r)return;
  const history=t.resolutionHistory;
  const link=(title,l)=>keyed(title+l.linkId,pressable('resolutionLink',()=>showReport(l,back),
    div('checkTitle',el('b','',[title,l.taskId,l.checkId].filter(Boolean).join(' · ')),
      el('small','muted',[resolutionLabels[l.state],l.build,l.verifier,l.reason].filter(Boolean).join(' · '))),icon('next')));
  return keyed('resolution',el('section','resolutionPanel',
    div('resolutionTop',el('h3','','后续处理'),tag(r.label,resolutionTone(r.state))),
    r.total>0 && p('已解决 '+r.resolved+'/'+r.total+' · 延期 '+r.deferred+' · 不再跟进 '+r.dismissed,'small'),
    ...(t.sources??[]).map(s=>div('resolutionItem',el('b','',[s.checkId,s.findingId,s.title].filter(Boolean).join(' · ')),
      el('small','muted',[s.label,s.owner,s.due,s.next].filter(Boolean).join(' · ')))),
    ...r.links.map(l=>link('后续任务',l)),...r.origins.map(l=>link('原任务',l)),
    history && el('small','muted','查询于 '+new Date(history.at).toLocaleString()),
    history?.events.length>0 && el('details','moreInfo',el('summary','','处理记录'),
      ...history.events.map(e=>div('checkEvent',el('small','muted',['#'+e.seq,new Date(e.at).toLocaleString(),e.actor].join(' · ')),
        p([resolutionEvents[e.kind],e.reason,e.owner,e.due].filter(Boolean).join(' · ')))),
      history.before && button('更早的处理记录',()=>showReport(t,back,undefined,history.before),'link'))));
}
function acceptancePanel(t) {
  const a=t.acceptance;
  const historical=t.resolution?.total && t.resolution.updatedAt;
  if (!a) return t.checkReceipt?.notes?.length ? keyed('checks',div('checkNotes',...t.checkReceipt.notes.map(n=>p(n)))) : undefined;
  const line=(label,text)=>text && div('checkData',el('small','muted',label),el('span','',text));
  const tone=state=>state==='passed'||state==='resolved'?'good':state==='failed'||state==='open'?'danger':'warn';
  return keyed('checks',el('section','checkPanel',
    div('checkHead',el('h3','',historical?'交付时的验收':'逐项验收'),el('b','','必验通过 '+a.passed+'/'+a.total),
      a.open>0 && tag('未解决 '+a.open,'warn')),
    a.conflict && p('自报结论与逐项记录不一致，请核对原文。','warn'),
    line('待落实',a.missing.join('、')),line('已覆盖',a.covered.join('、')),
    ...a.items.map(i=>keyed(i.id,el('details','checkItemDetail',
      el('summary','',icon('next'),div('checkTitle',el('b','',i.id+' · '+i.title+(i.required?'':'（建议）')),
        el('small','muted',historical?[i.owner,i.method].join(' · '):nextCheck(i))),tag(i.awaiting?'待决定':checkLabel[i.state],tone(i.state))),
      div('checkDataList',
        line('负责人',i.owner),line('方法',[i.method,i.environment,i.independent&&'独立评审'].filter(Boolean).join(' · ')),
        line('被测版本',i.candidate && [i.candidate.build,i.candidate.ref,i.candidate.author].join(' · ')),
        line('实测环境',i.observed),line('证据',i.evidence),line('复验者',i.verifier),line('报告',i.proofRef),
        line('延期',i.decision && [i.decision.reason,i.decision.owner,i.decision.due].join(' · ')),
        ...i.findings.map(f=>keyed(f.id,div('checkFinding',
          div('row',el('b','',f.id),tag(findingLabel[f.state],tone(f.state)),el('small','',f.owner)),
          line('复现',f.steps),line('期望',f.expected),line('实测',f.actual),line('初审',f.origin))))))))));
}
function reportPage(r, back) {
  openPage({ title: '任务交付', cls: 'sheet', back, body: [
    div('actions', taskOutputs(taskById(r.taskId)), (r.evidence||r.resolution) && button('下载报告', () => saveReport({...r,evidence:reportText(r)}), 'secondary', 'download')),
    p([r.assignee && name(r.assignee), r.version].filter(Boolean).join(' · '), 'muted'), r.deliveryLabel && p(r.deliveryLabel),
    resolutionPanel(r,()=>reportPage(r,back)),acceptancePanel(r),
    r.history && el('section','checkHistory',el('h3','','验收记录'),
      ...r.history.events.map(e=>div('checkEvent',el('small','muted',['#'+e.seq,new Date(e.at).toLocaleString(),e.actor,e.ref].filter(Boolean).join(' · ')),...e.notes.map(n=>p(n)))),
      r.history.before && button('更早的记录',()=>showReport(r,()=>reportPage(r,back),r.history.before),'link')),
    r.evidence && markdown(r.evidence,true)] });
}

/** An open task follows the state. `back` leads to the page that it was opened from. */
function openTask(task, back) {
  selectedTask=task.taskId;
  const page = () => taskPage(taskById(task.taskId) ?? task, back);
  openPage({ title: briefTitle(task.title), cls: 'sheet', back, body: page(), live: page });
}
function resumeButton(task, goal) {
  const option = taskResume(task, goal, state.tasks);
  if (!option) return;
  const { label, id } = option;
  if (id === task.waveId) return keyed('goal', confirmBtn(label, '继续执行', id,
    () => action(['resume', id], 'chief'), 'secondary', undefined, '继续'));
  return keyed('resume', confirmBtn(label, label, [task.title, id], () => {
    const latest = taskById(id);
    if (latest?.status !== task.status || latest.revision !== task.revision || latest.attention)
      return notify('任务已变化，请重新查看', true);
    action(['resume', id]);
  }, 'primary', undefined, label));
}
function taskPage(task, back) {
  const here = () => openTask(task, back);
  const live = liveOf(task), title = briefTitle(task.title);
  const tools = live?.tools ?? (task.lastCommand && {running:[], count:0, last:task.lastCommand});
  const body = task.acceptanceCriteria && task.acceptanceCriteria.startsWith(task.title.replace(/…$/, '')) ? task.acceptanceCriteria : task.title;
  const question = state.pendingUserInputs.find((q) => q.taskId === task.taskId);
  const member = nodeFor(task.assignee);
  const goal = goalById(task.waveId);
  const command = (label, verb, cls) => confirmBtn(label, label, task.title, () => action([verb, task.taskId]), cls, undefined, label);
  const fact = (label, value) => value && keyed(label, div('fact', el('dt', '', label), el('dd', '', value)));
  const alert = (text, tone) => text && keyed(tone + text, div('alert ' + tone, icon('alert'), el('span', '', text)));
  const linked = [['上级任务', task.parentTaskId], ['上次交付', task.followUp],
    ...(state.tasks ?? []).filter((t) => t.parentTaskId === task.taskId).map((t) => ['子任务', t.taskId])]
    .map(([label, id]) => [label, taskById(id)]).filter(([, t]) => t);
  return present([
    task.capture&&keyed('capture',captureSummary(task.capture)),
    keyed('state', div('taskState', stateIcon(task), tag(taskLabel(task), taskTone(task) || sectionOf(task)),
      live ? el('span', isQuiet(live) ? 'warn' : '', live.phase) : false, gap(), el('small', '', ago(live?.at ?? task.updatedAt) + '更新'))),
    alert(riskLabel(task), 'warn'),
    tools && keyed('tool-activity', div('activityBody',
      ...toolInfo(tools).map(label => el('span', '', label)))),
    question && keyed('question', div('alert warn', icon('chat'), el('span', '', question.summary))),
    isQuiet(live)&&alert('超过当前阶段的静默时限，尚未收到结束回执。','warn'),
    task.steerPending&&alert('插话送达待确认，避免重复发送。','warn'),
    alert(task.queueReason, 'warn'), alert(task.startupError, 'danger'), alert(task.turnError, 'danger'),
    resolutionPanel(task,here),acceptancePanel(task),
    task.summary && keyed('summary', el('section', 'taskSummary', el('h3', '', task.deliveryState ? '交付摘要' : live?.lastMessageAt ? '上次发言 · ' + ago(live.lastMessageAt) : '最近进展'), markdown(task.summary))),
    body !== title && keyed('whole', el('section', '', el('h3', '', '完整任务'), p(body))),
    body !== task.acceptanceCriteria && keyed('accept', el('section', '', el('h3', '', '验收要求'), p(task.acceptanceCriteria || '未指定'))),
    keyed('facts', el('dl', 'facts', ...present([
      fact('执行人', member ? pressable('personLink', () => selectAgent(task.assignee), avatar(member), name(task.assignee), icon('next')) : name(task.assignee)),
      fact('委派人', task.requestedBy && name(task.requestedBy)),
      fact('本轮用时', live && span(Date.now() - live.since)),
      fact('交付约定',task.workPlan),
      fact('交付', task.deliveryLabel),
      fact('改动', task.fileCount != null && '可识别 ' + task.fileCount + ' 个文件'),
      fact('写入范围', task.repoWrite === false && '不改本地仓库 · 独立临时目录'),
      fact('进度交接', [task.coordination?.progress,task.coordination?.recipient,task.coordination?.decisionBy].filter(Boolean).join(' · ')),
      fact('收尾', task.coordination?.pause),fact('作业',task.coordination?.job),
      fact('等待指示',task.coordination?.wakeBy),fact('活动核对',task.coordination?.activity),
      fact('异常已通知',task.coordination?.notified),
      fact('资源', task.resource && [task.resource.names?.join('、') ?? task.resource.name, task.resource.access === 'shared' ? '共享' : '独占', task.resource.held ? '占用中' : '未占用'].join(' · ')),
      fact('编号', el('code', '', task.taskId + ' · ' + task.waveId)),
    ]))),
    usageView(task.progress),
    linked.length > 0 && keyed('linked', el('section', '', el('h3', '', '相关任务'), ...linked.map(([label, t]) =>
      keyed(t.taskId, pressable('listBtn', () => openTask(t, here), stateIcon(t), stack(briefTitle(t.title), [label, name(t.assignee), taskLabel(t)].join(' · ')), icon('next')))))),
    keyed('actions', div('actions', ...present([
      question && keyed('answer', button('回答问题', () => openReply(question, here), 'primary')),
      (task.deliveryState||task.acceptance||task.resolution) && keyed('report', button(task.deliveryState?'查看交付':'处理记录', () => showReport(task, here), question ? 'secondary' : 'primary')),
      taskOutputs(task),
      resumeButton(task, goal),
      member && keyed('add', button('补充要求', () => { if (selectAgent(task.assignee)) compose('auto'); }, 'secondary')),
      keyed('changes', button('目录改动', () => showChanges(task.assignee, here), 'secondary')),
      task.goalControl?.paused && goalButton(goal),
      ...(ACTIVE_STATUSES.has(task.status) ? [keyed('pause', command('暂停', 'pause', 'secondary')), keyed('cancel', command('取消任务', 'cancel', 'secondary danger'))] : []),
    ]))),
    executionHistory(task),
  ]);
}

function taskRow(t) {
  const section = sectionOf(t), live = liveOf(t), quiet = isQuiet(live), failed = taskTone(t) === 'danger';
  const summary = t.summary?.replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim();
  const reason = t.queueReason || t.startupError || t.turnError || modelFor(t.assignee)?.hold?.waveId === t.waveId &&
    (t.status === 'ready' || t.status === 'awaiting_human') && '等待重选模型';
  const label = taskLabel(t), since = live?.at ?? t.updatedAt;
  // A delivery label that begins with the status says it once, beside the status.
  const delivery = t.deliveryLabel?.startsWith(label + ' · ') ? t.deliveryLabel.slice(label.length + 3) : t.deliveryLabel === label ? '' : t.deliveryLabel;
  const info = live ? live.phase + (quiet ? ' · 暂无新事件' : '') : reason || (t.resource?.held && (t.resource.names?.join('、') ?? t.resource.name)) || delivery ||
    (!summary && t.parentTaskId && t.requestedBy && '来自 ' + name(t.requestedBy));
  const row = pressable('taskRow ' + (failed ? 'failed' : section) + (quiet ? ' quiet' : ''), () => openTask(t),
    stateIcon(t), el('b', 'taskTitle', (riskLabel(t)?riskLabel(t)+' · ':'') + briefTitle(t.title)),
    el('span', 'taskNote', info && el('span', 'taskInfo', info), info && summary ? ' · ' : false, summary && summary !== t.title && summary),
    el('span', 'taskWho', name(t.assignee)), tag(label, failed ? 'danger' : section),
    Object.assign(el('time', '', ago(since)), { dateTime: new Date(since).toISOString(), title: new Date(since).toLocaleString('zh-CN', { hour12: false }) }));
  row.title = t.title;
  row.dataset.task = t.taskId;
  return keyed(t.taskId, row);
}
function taskGroup(g) {
  // A goal of one task with the same words is that task.
  if (g.size === 1 && sameTitle(g.title, g.rows[0].title)) return keyed('goal ' + g.id, div('workGroup single', taskRow(g.rows[0])));
  const id = ['goal', g.id, taskFilter, taskScope].join(' '), current = g.id === state.goal?.waveId;
  const standing = current || g.closed < g.size || taskFilter !== 'all' || !!taskScope;
  const node = el('details', 'workGroup', el('summary', 'groupTitle', icon('flag'), el('strong', '', briefTitle(g.title || g.id)),
    current && tag('当前目标', 'good'), gap(), el('small', '', '已交付 ' + g.delivered + ' / ' + g.total)), ...g.rows.map(taskRow));
  node.open = folds.get(id) ?? standing;
  node.ontoggle = ({ currentTarget: { open } }) => { if (open === standing) folds.delete(id); else folds.set(id, open); };
  return keyed(id, node);
}
function cancelGoalButton(goal, cls = 'secondary danger') {
  if (!goal?.open) return;
  return keyed('cancel-goal', confirmBtn('取消目标', '确认取消整个目标？',
    [goal.title, goal.waveId, '将停止此目标下所有未结束的任务。已有文件改动会保留。'], () => {
      if (detached || state.offline) return notify('请重新连接后再操作', true);
      if (!goalById(goal.waveId)?.open) return notify('目标已结束，请刷新后查看');
      action(['cancel', goal.waveId], 'chief');
    }, cls, undefined, '确认取消目标'));
}
function goalButton(goal) {
  if (!goal?.open || !Number.isSafeInteger(goal.controlRevision)) return;
  const verb=goal.paused?'恢复目标':'暂停目标';
  return button(verb,()=>{
    if (detached||state.offline) return notify('请重新连接后再操作',true);
    confirmAction(verb,[goal.title,goal.paused?'按原有依赖继续，单独暂停的任务保持暂停。':
      '暂停新派发并通知成员保存进度。已启动的作业仍需确认停止，请留意设备归还情况。'],()=>{
      if (detached||state.offline) return notify('请重新连接后再操作',true);
      action([goal.paused?'resume':'pause',goal.waveId,'--seen',String(goal.controlRevision)],'chief');
    },verb);
  },'secondary');
}

function captureSummary(c) {
  if (!c) return;
  const status={queued:'待整理',reviewing:'整理中',saved:'已完成',skipped:'已跳过',failed:'整理失败'}[c.state];
  const stats=[['新增',c.created],['更新',c.updated],['附注',c.notes],['更正',c.corrections],['重复',c.duplicates],
    ['证据不足',c.insufficient],['已分享',c.published],['待核对',c.pending]].filter(([,n])=>n);
  return div('execCapture',div('row',el('b','','知识沉淀'),tag(status,c.state==='failed'?'warn':c.state==='saved'?'good':'')),
    stats.length>0&&p(stats.map(([k,n])=>k+' '+n).join(' · ')),
    c.reason&&p(c.reason,'muted'),
    c.sources?.length>0&&div('execAttention',el('small','','查看依据'),
      ...c.sources.map(id=>button(name(taskById(id)?.assignee||id),()=>focusExecution(id),'link'))),
    c.state==='saved'&&el('small','muted','工作稿与分享操作请在本机查看'));
}
function executionBoard(goal,rows) {
  const items=executionTree(rows);
  const target=rows.find(t=>t.taskId===selectedTask) || rows.find(t=>t.attention) ||
    rows.find(t=>t.status==='running') || rows[0];
  if (target && (!selectedTask||taskById(selectedTask))) selectedTask=target.taskId;
  const metric=(count,label)=>div('execMetric',el('strong','',count),el('small','',label));
  const overview=div('execOverview',
    div('goalHead',tag(goal.label,goal.paused||goal.exceptions||goal.attention.length||goal.label==='失败'?'warn':'good'),
      el('small','',ago(goal.updated)+'更新'),gap(),goal.open&&div('row',goalButton(goal),cancelGoalButton(goal))),
    goal.paused&&p(goal.runningMembers?.length?'暂停新派发，仍在执行 · '+goal.runningMembers.map(name).join('、'):'暂停新派发，已保留任务进度。','warn'),
    goal.paused&&goal.uncertainMembers?.length>0&&p('核验停止中 · '+goal.uncertainMembers.map(name).join('、'),'warn'),
    el('h3','',goal.title),
    goal.criteria&&p('验收 · '+goal.criteria,'muted'),
    div('execMetrics',metric(goal.delivered+' / '+goal.total,'已交付'),metric(goal.active,'活跃成员'),
      metric(goal.waiting,'等待任务'),metric(span((goal.open?Date.now():goal.updated)-goal.started),'用时')),
    captureSummary(goal.capture),
    goal.open&&goal.acceptanceLabel&&p(goal.acceptanceLabel,goal.exceptions?'warn':'muted'),
    goal.undelivered>0&&p('必需子任务 '+goal.undelivered+' 项未交付','warn'),
    goal.attention.length>0&&div('execAttention',el('b','','待处理'),
      ...goal.attention.map(id=>button(briefTitle(taskById(id)?.title||id),()=>focusExecution(id),'link'))));
  const nodes=items.map(({task:t,depth,waits})=>{
    const live=liveOf(t);
    const extra=t.deliveryLabel?.startsWith(taskLabel(t)+' · ')?t.deliveryLabel.slice(taskLabel(t).length+3):t.deliveryLabel;
    const info=riskLabel(t)||t.queueReason||(isQuiet(live)?'无新进展 · 等待结束回执':live?.phase)||extra;
    const b=pressable('execNode'+(t.taskId===target?.taskId?' chosen':''),()=>focusExecution(t.taskId),
      div('row',stateIcon(t),el('b','',briefTitle(t.title))),
      div('row',el('span','',name(t.assignee)),gap(),tag(taskLabel(t),taskTone(t)||sectionOf(t))),
      info&&el('small',t.attention||isQuiet(live)?'warn':'muted',info),
      el('small','muted',ago(live?.at??t.updatedAt)+'更新'));
    b.setAttribute('aria-pressed',String(t.taskId===target?.taskId));
    const branch=div('execBranch'+(depth?' child':''),b,waits.length>0&&div('execWait','等待',
      ...waits.map(id=>button(briefTitle(taskById(id)?.title||id),()=>focusExecution(id),'link'))));
    branch.style.marginInlineStart=Math.min(depth,4)*14+'px';
    return keyed(t.taskId,branch);
  });
  const tree=div('execTree',div('sectionLabel','委派与依赖',gap(),el('small','','缩进表示委派')),
    ...(nodes.length?nodes:[p('当前范围内没有匹配的任务。','muted')]));
  let details;
  if (!mobile.matches&&target) {
    const live=liveOf(target);
    details=keyed('task:'+target.taskId,div('execDetail',
      div('row',tag(taskLabel(target),taskTone(target)),gap(),el('small','muted','修订 '+target.revision)),
      el('h3','',briefTitle(target.title)),
      p('验收 · '+(target.acceptanceCriteria||'未指定'),'muted'),
      live&&p((isQuiet(live)?'无新进展，尚无结束回执 · 上次 ':'')+live.phase+' · '+ago(live.at)+'更新',isQuiet(live)?'warn':''),
      target.steerPending&&p('插话送达待确认，避免重复发送。','warn'),
      target.turnError&&p(target.turnError,'warn'),
      resolutionPanel(target,()=>openTask(target)),acceptancePanel(target),
      target.summary&&p(target.summary.slice(0,320),'execSummary'),
      div('actions',
        button('任务详情',()=>openTask(target),'primary'),
        button('与 '+name(target.assignee)+' 对话',()=>selectAgent(target.assignee),'secondary'),
        (target.deliveryState||target.acceptance||target.resolution)&&button(target.deliveryState?'查看交付':'处理记录',()=>showReport(target),'secondary'),
        taskOutputs(target),
        button('目录改动',()=>showChanges(target.assignee),'secondary')),
      executionHistory(target)));
  }
  return keyed('execution:'+goal.waveId,div('execBoard',overview,div('execColumns',tree,details)));
}

function taskList() {
  const tasks = state.tasks ?? [];
  if (!tasks.length) return [keyed('empty', empty('tasks', '还没有任务', '在对话里描述目标，Chief 会拆成任务分给团队，进度会出现在这里。', button('描述第一个目标', () => compose('auto'), 'primary')))];
  if (taskScope===undefined) taskScope=state.goal?.waveId||'';
  if (taskScope && !(state.goals?.some(g=>g.waveId===taskScope)||tasks.some(t=>t.waveId===taskScope))) taskScope='';
  const { list, counts } = taskGroups(tasks, state.goal, taskFilter, taskScope);
  const options=state.goals?.map(g=>[briefTitle(g.title),g.waveId])??list.map(g=>[briefTitle(g.title||g.id),g.id]);
  const goals=select([['全部目标',''],...options],taskScope);
  goals.setAttribute('aria-label', '筛选目标');
  goals.onchange=({currentTarget})=>selectGoal(currentTarget.value);
  const filters = div('segmented', ...Object.entries({ all: '全部', ...sections }).map(([key, label]) =>
    keyed(key, attrs(pressable('', () => { taskFilter = key; render(); }, label, el('b', '', counts[key])), { 'aria-pressed': String(taskFilter === key) }))));
  const goal=state.goals?.find(g=>g.waveId===taskScope);
  const filtered=list.filter(g=>g.rows.length);
  const board=goal?executionBoard(goal,filtered.flatMap(g=>g.rows)):undefined;
  const groups=board?[board]:filtered.map(taskGroup);
  return present([
    keyed('filters', div('workTools', filters, div('pick', goals, icon('updown')))),
    ...(groups.length ? groups : [keyed('none', p('当前范围内没有匹配的任务。', 'emptyWork'))]),
    state.taskCount > tasks.length && keyed('more', button('加载更多任务（已显示 ' + tasks.length + ' / ' + state.taskCount + '）', () => send('history', {
      id: crypto.randomUUID(), taskPage: true, snapshotSeq: state.taskSnapshotSeq, before: state.taskPageSize??state.tasks.length,
    }), 'secondary wide')),
  ]);
}

// ── Resources ────────────────────────────────────────────────────────────────
function capacity(label, used, limit, global) {
  return keyed(label, div('capacity', el('span', '', label), div('loadValue', el('b', '', used), el('small', '', ' / ' + limit)), meter(used, limit, label),
    el('small', '', global ? '本机共 ' + global.active + ' / ' + global.limit : '所有工作区共用')));
}
const USAGE_COLUMNS = [
  ['轮次', (m) => compact(m.turns), (m) => m.turns], ['耗时', (m) => m.elapsedMs == null ? '—' : span(m.elapsedMs)],
  ['新增输入', (m) => compact(m.freshInputTokens), (m) => m.freshInputTokens], ['缓存输入', (m) => compact(m.cachedInputTokens), (m) => m.cachedInputTokens],
  ['输出', (m) => compact(m.outputTokens), (m) => m.outputTokens], ['推理', (m) => compact(m.reasoningOutputTokens), (m) => m.reasoningOutputTokens],
  ['异常', (m) => [m.quotaHits && '配额 ' + m.quotaHits, m.unavailable && '不可用 ' + m.unavailable].filter(Boolean).join(' · ') || '—'],
];
function usageTable(models) {
  const cell = (tagName, label, text, exact) => {
    const node = attrs(el(tagName, '', text), { 'data-label': label });
    if (exact != null) node.title = exact.toLocaleString('en-US');
    return node;
  };
  return keyed('models', div('usageScroll', el('table', 'usageTable',
    el('thead', '', el('tr', '', el('th', '', '型号'), ...USAGE_COLUMNS.map(([label]) => el('th', '', label)))),
    el('tbody', '', ...models.map((m) => {
      const split = m.id.indexOf('/'), engine = m.id.slice(0, split), model = m.id.slice(split + 1);
      // Some engines count each effort as a model of its own.
      const [, level] = /^gemini-.+-(none|low|medium|high|xhigh|max)$/.exec(model) ?? [];
      return keyed(m.id, el('tr', '', el('th', '', el('b', '', model === 'default' ? '默认型号' : modelName({ model })),
        el('small', '', [ENGINE_NAME[engine] ?? engine, level].filter(Boolean).join(' · ')), m.active > 0 && tag(m.active + ' 执行中', 'good')),
      ...USAGE_COLUMNS.map(([label, text, exact]) => cell('td', label, text(m), exact?.(m)))));
    })))));
}
const quotaReasons = {
  missing: '未安装', unsupported: '当前 CLI 不支持额度查询', signed_out: '请先在本机登录',
  not_applicable: '当前账号不提供套餐额度', timeout: '查询超时', unavailable: '暂时无法查询',
};
const quotaTime = (ms, full = false) => new Date(ms).toLocaleString('zh-CN', {
  ...(full && { month: '2-digit', day: '2-digit' }), hour: '2-digit', minute: '2-digit', hour12: false,
});
function quotaCard(adapter, name) {
  const info = state.quotas.find(q => q.adapter === adapter);
  const data = info?.windows ?? [];
  const left = w => w.remainingPercent ?? w.remainingCount;
  const empty = info?.blocked || data.some(w => left(w) === 0);
  const low = data.some(w => w.remainingPercent <= 20);
  const title = div('row', el('b', '', name), gap(),
    empty ? tag(info.blocked ? '受限' : '有额度用尽', 'danger') : low && tag('偏低', 'warn'));
  const rows = data.map(w => {
    const pct = w.remainingPercent;
    const display = pct == null ? left(w) + ' 次' : pct > 0 && pct < 0.1 ? '<0.1%' : pct + '%';
    const style = left(w) === 0 ? 'full' : pct <= 20 ? 'high' : '';
    const bar = pct == null ? null : attrs(el('progress', 'meterBar ' + style), {
      max: 100, value: pct, 'aria-label': name + ' ' + w.label + ' 剩余 ' + display,
    });
    return div('quotaWindow', div('row', el('span', '', w.label), gap(), el('b', style, display)),
      bar, w.resetsAt && el('small', '', quotaTime(w.resetsAt, true) + ' 重置'));
  });
  return keyed(adapter, div('quotaCard', title, ...rows,
    !info && p(state.quotaLoading ? '查询中…' : '暂无数据', 'muted'),
    info && info.status !== 'ready' && p(quotaReasons[info.status] ?? '暂时无法查询', 'muted'),
    (info?.unlimitedCredits || info?.credits != null) && div('row quotaBalance', '剩余点数', gap(),
      el('b', '', info.unlimitedCredits ? '不限' : info.credits.toLocaleString('zh-CN', { maximumFractionDigits: 2 }))),
    info && el('small', 'quotaAsOf', quotaTime(info.checkedAt) + ' 查询')));
}

function resourceList() {
  const s = state.scheduler, d = s.daemon;
  const resources = (state.tasks ?? []).filter((t) => t.resource).sort((a, b) =>
    a.resource.name.localeCompare(b.resource.name) || Number(b.resource.held) - Number(a.resource.held));
  // A model that never ran and is not running has nothing to report.
  const models = modelLoad(state.models, state.orgNodes, state.usage).filter((m) => m.turns || m.active || m.holds.length);
  const queue = (state.tasks ?? []).filter((t) => t.status === 'ready' && t.queueReason);
  const title = (text, extra) => keyed(text, div('heading', el('h3', '', text), gap(), extra));
  return present([
    Array.isArray(state.quotas) && title('账号额度', state.quotaLoading ? tag('刷新中') :
      button('刷新额度', () => {
        if (!send('history', { id: crypto.randomUUID(), quota: true })) notify('请先连接本机', true);
      }, 'link')),
    Array.isArray(state.quotas) && keyed('quotas', div('quotaGrid',
      quotaCard('codex-app-server', 'Codex'), quotaCard('agy-acp', 'Gemini (AGY)'), quotaCard('claude-code', 'Claude Code'))),
    Array.isArray(state.quotas) && keyed('quota note', p('显示各 CLI 当前账号的剩余额度，每 5 分钟刷新。重置时间按本地时区显示。', 'muted small')),
    title('并发与会话'),
    keyed('capacities', div('capacities',
      capacity('执行轮次', s.activeModels ?? s.execution.active, s.execution.limit, d?.execution),
      el('span','taskNote','后台作业 '+(s.waitingJobs??0)+' · 可调度 '+(s.freeExecution??0)+' · 待核对 '+s.needsReconciliation),
      capacity('交互轮次', s.interaction.active, s.interaction.limit, d?.interaction),
      capacity('本机常驻会话', d?.residents ?? s.residentProcesses, d?.limit ?? s.maxResidentProcesses))),
    queue.length > 0 && keyed('queue', pressable('queueNote', () => showTasks('waiting'), icon('clock'),
      el('span', '', queue.length + ' 项排队 · ' + [...new Set(queue.map((t) => t.queueReason))].slice(0, 3).join('、')), icon('next'))),
    title('资源占用'),
    resources.length ? keyed('resources', div('workGroup', ...resources.map((t) => {
      const r = t.resource, unsure = t.status === 'needs_reconciliation';
      return keyed(t.taskId, pressable('taskRow plain', () => openTask(t), icon('lock'), el('b', 'taskTitle', r.names?.join('、')??r.name),
        el('span', 'taskNote', name(t.assignee) + ' · ' + (t.queueReason || briefTitle(t.title))), el('span', 'taskWho', r.access === 'shared' ? '共享' : '独占'),
        tag(r.held ? unsure ? '待核对' : '占用中' : t.status === 'ready' ? '排队中' : '已释放', r.held && !unsure ? 'good' : r.held || t.status === 'ready' ? 'warn' : '')));
    }))) : keyed('no resources', p('当前没有任务声明共享或独占资源。', 'emptyWork')),
    title('模型用量', s.quotaWaiting ? tag(s.quotaWaiting + ' 位等待重选', 'warn') : null),
    ...models.flatMap((m) => m.holds.map((h) => keyed('hold ' + h.agentId, pressable('queueNote', () => modelForm(h.agentId), icon('alert'),
      el('span', '', name(h.agentId) + ' · ' + (h.hold.reason === 'quota' ? '配额耗尽' : '模型不可用') + '，选择其他型号'), icon('next'))))),
    models.length ? usageTable(models) : keyed('no usage', p('还没有结束的轮次。', 'emptyWork')),
    keyed('usage note', p('仅统计已结束的轮次，引擎未报告的用量显示为 —。异常按暂停重选的次数计。', 'muted small')),
  ]);
}

// ── Team ─────────────────────────────────────────────────────────────────────
function effort(level) {
  const at = LEVELS.indexOf(level);
  return attrs(el('span', 'effort', el('i', '', ...[1, 2, 3, 4, 5].map((n) => el('b', n <= at ? 'on' : ''))), level), { title: '思考强度 ' + level });
}
function memberCard(m) {
  const node = nodeFor(m.agentId), change = () => modelForm(m.agentId);
  return keyed(m.agentId, div('member' + (m.agentId === agent ? ' active' : '') + (m.hold ? ' held' : ''),
    div('memberTop', node && avatar(node), stack(name(m.agentId), [node && ROLE_NAME[node.role], node && statusText(node), node?.temporary && '临时'].filter(Boolean).join(' · ')),
      iconButton('chat', '打开对话', () => selectAgent(m.agentId))),
    pressable('memberModel', change, el('span', 'engine ' + profileOf(m.engineKind), ENGINE_NAME[m.engineKind] ?? m.engineKind),
      el('b', '', m.model ? modelName(m) : '尚未载入'), m.effort && effort(m.effort), m.pending && tag('下轮生效', 'warn'), icon('updown')),
    m.hold && p(m.hold.message, 'warn'),
    el('details', 'moreInfo', el('summary', '', '配置详情'), el('dl', 'facts', ...[
      ['请求', m.requestedModel || '沿用工作区配置'], ['绑定', m.model || '尚未载入'], ['引擎确认', m.confirmedModel || '暂无确认']]
      .map(([label, value]) => div('fact', el('dt', '', label), el('dd', '', el('code', '', value))))))));
}
function teamView() {
  const members = state.models ?? [];
  return members.length ? [keyed('members', div('members', ...members.map(memberCard)))] : [];
}

// ── Models ───────────────────────────────────────────────────────────────────
let catalogRequest;
onModalClosed(() => { catalogRequest = undefined; });
function modelForm(id, profile = false, back) {
  const refusal = profile && (id === 'cyberPolicy' || id === 'fallback'), off = refusal && !state.profiles[id];
  const current = off ? state.profiles.gemini : profile ? state.profiles[id] : modelFor(id);
  if (!current) return notify('该成员已离开工作区', true);
  const engine = profile && (id === 'codex' || id === 'gemini' || id === 'claude');
  const adapter = segmented('引擎', [['Gemini', 'agy-acp'], ['Codex', 'codex-app-server'], ['Claude Code', 'claude-code']], current.adapter ?? current.engineKind);
  adapter.disabled = engine;
  const model = select([], '');
  model.setAttribute('aria-label', '模型');
  const levels = segmented('思考强度', []);
  const unsupported = el('small', 'warn');
  const custom = Object.assign(el('input'), { placeholder: '输入模型 ID', maxLength: 140, spellcheck: false, autocapitalize: 'none' });
  custom.setAttribute('aria-label', '自定义模型 ID');
  const find = Object.assign(el('input'), { type: 'search', placeholder: '搜索名称或型号', maxLength: 100, hidden: true });
  find.setAttribute('aria-label', '搜索模型');
  const status = el('small', 'muted');
  status.setAttribute('role', 'status');
  const preview = div('modelPreview');
  const saveButton = button('保存设置', () => save(false), 'primary');
  const refresh = button('刷新', () => load(true), 'link');
  const filter = button('搜索', () => {
    find.hidden = !find.hidden;
    if (find.hidden) { find.value = ''; renderOptions(); }
    else find.focus();
  }, 'link');
  const manual = button('', () => {
    if (custom.hidden) custom.value = exactId();
    setManual(custom.hidden);
    if (!custom.hidden) custom.focus();
  }, 'link');
  let rows = [], selected = '', preferred, message = '', loading = false;
  const active = () => rows.find((row) => row.id === selected);
  const exactId = () => custom.hidden ? active()?.variants?.[levels.value] ?? selected : custom.value.trim();

  function update() {
    const value = exactId();
    const valid = !!value && !/\s/.test(value) && !value.startsWith('--') && !!levels.value;
    saveButton.disabled = !valid || (custom.hidden && (!model.value || loading));
    preview.replaceChildren(el('span', 'muted', '生效型号'), el('code', '', value || '请选择模型'), levels.value ? effort(levels.value) : el('small', 'warn', '未选强度'));
  }
  function renderEfforts() {
    const row = custom.hidden && active();
    const offered = row?.efforts?.length ? row.efforts : adapter.value === 'agy-acp' ? LEVELS.slice(0, 6) : adapter.value === 'claude-code' ? LEVELS.slice(1, 6) : LEVELS.slice(1);
    levels.fill(offered.map((level) => [level, level]));
    const missing = !!row?.efforts?.length && !!preferred && !offered.includes(preferred);
    unsupported.textContent = missing ? '此型号不支持 ' + preferred + '，请选择强度' : '';
    levels.value = missing ? '' : offered.includes(preferred) ? preferred : row?.defaultEffort ?? offered[0];
    update();
  }
  function setManual(enable) {
    custom.hidden = !enable;
    model.parentElement.hidden = enable;
    filter.hidden = enable;
    manual.textContent = enable ? '从列表选择' : '手动输入';
    if (enable) { find.value = ''; find.hidden = true; }
    renderOptions();
    renderEfforts();
  }
  function renderOptions() {
    const query = find.value.trim().toLowerCase();
    const hits = rows.filter((row) => (row.label + ' ' + row.id).toLowerCase().includes(query));
    const options = hits.map((row) => new Option(row.label, row.id));
    const known = active();
    if (selected && !known && !query) options.unshift(new Option(selected + ' · 已配置', selected));
    if (!options.some((o) => o.value === selected) || !selected) {
      options.unshift(new Option(loading ? '读取中…' : options.length ? '请选择模型' : '没有匹配的模型', ''));
    }
    model.replaceChildren(...options);
    model.value = options.some((o) => o.value === selected) ? selected : '';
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
      const match = rows.find((row) => row.id === original || Object.values(row.variants ?? {}).includes(original));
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
    find.value = '';
    find.hidden = true;
    custom.value = selected;
    setManual(false);
    load();
  }
  adapter.onchange = () => resetModel(state.profiles?.[profileOf(adapter.value)]);
  find.oninput = renderOptions;
  model.onchange = () => {
    selected = model.value;
    find.value = '';
    renderOptions();
    renderEfforts();
  };
  custom.oninput = () => {
    if (adapter.value === 'agy-acp') {
      const level = custom.value.trim().match(/-(none|low|medium|high|xhigh|max)$/)?.[1];
      if (level) preferred = levels.value = level;
    }
    update();
  };
  levels.onchange = () => {
    preferred = levels.value;
    unsupported.textContent = '';
    if (!custom.hidden && adapter.value === 'agy-acp')
      custom.value = custom.value.replace(/-(none|xhigh|max|high|medium|low)$/, '-' + preferred);
    update();
  };
  function save(inherit) {
    if (!inherit && saveButton.disabled) return;
    const args = ['model', 'set', id];
    if (!engine) args.push(adapter.value);
    if (!inherit) args.push(exactId(), '--effort', levels.value);
    if (action(args, profile ? 'chief' : id)) closeModal();
  }
  openPage({
    title: profile ? '编辑预设 · ' + ROLE_NAME[id] : '更换型号 · ' + name(id), back, body: [
      p(refusal ? (off ? '目前已关闭。' : '') + (id === 'fallback' ? '成员的引擎配额耗尽或型号不可用时' : 'Codex 因 cyber_policy 中止任务时') +
        '，成员改用这里的引擎继续，此后一直使用，直到为它另选型号。' : profile ? '预设会写入工作区配置。成员独立设置优先。' : '保存后对下一轮生效，当前执行不会中断。', 'muted'),
      div('field', '引擎', adapter),
      div('modelChoices', div('row', '模型', gap(), filter, manual, refresh), find, div('pick', model, icon('updown')), custom, status),
      div('field', '思考强度', levels, unsupported), preview,
      div('actions modelActions',
        profile && !engine && button('跟随引擎', () => save(true), 'secondary'),
        refusal && !off && button('不换引擎', () => { if (action(['model', 'set', id, 'off'], 'chief')) closeModal(); }, 'secondary'),
        !profile && button('跟随预设', () => confirmAction('跟随预设', `取消 ${name(id)} 的单独选择，改用工作区模型配置。`,
          () => { if (action(['model', 'set', id, 'preset'], id)) closeModal(); }, '跟随预设'), 'secondary'),
        gap(), button('取消', back ?? closeModal, 'secondary'), saveButton)],
  });
  resetModel(current);
}
function preferenceForm() {
  const pref=state.preferences;
  if(!pref) return notify('请更新本机 Agora',true);
  const value=pref.value, d=value?.delivery;
  const mode=select([['沿用原工作方式','off'],['自主 · 及时提问','autonomous'],['无人值守 · 集中提醒','unattended']],value?.mode??'off');
  const stage=select([['完成验证','verify'],['本地提交','commit'],['推送','push'],['部署','deploy']],d?.stopAfter??'verify');
  const retries=Object.assign(el('input'),{type:'number',min:'0',step:'1',value:String(value?.maxRetries??2)});
  const remote=Object.assign(el('input'),{placeholder:'当前上游',value:d?.remote??'',spellcheck:false});
  const branch=Object.assign(el('input'),{placeholder:'当前上游分支',value:d?.branch??'',spellcheck:false});
  const note=el('small','muted');
  function render() {
    const off=mode.value==='off', local=!['push','deploy'].includes(stage.value);
    stage.disabled=retries.disabled=off;
    branch.disabled=remote.disabled=off||local;
    note.textContent=off?'不主动增加交付步骤。':local?'不会自动推送或部署。':
      stage.value==='deploy'?'仅在项目有明确部署流程和环境时部署。':'推送后结束。请留意远端流水线是否会触发部署。';
  }
  mode.onchange=stage.onchange=render;
  render();
  function save() {
    const args=['autonomy',mode.value];
    if(mode.value!=='off') {
      if(!/^\d+$/.test(retries.value)) return notify('重试次数须为非负整数',true);
      args.push(stage.value,retries.value);
      if(!remote.disabled && (remote.value.trim() || branch.value.trim())){
        if(!remote.value.trim() || !branch.value.trim()) return notify('远端和分支请同时填写或同时留空',true);
        args.push(remote.value.trim(),branch.value.trim());
      }
    }
    if(action(args,'chief')) closeModal();
  }
  openPage({title:'工作偏好',body:[
    p(pref.source+' · 保存后只影响新目标。当前任务的例外请直接告诉 Chief。','muted'),
    pref.error&&p(pref.error,'warn'), field('运行方式',mode),field('改动类任务做到哪一步',stage),
    field('最多重试次数',retries),field('Git 远端',remote),field('目标分支',branch),note,
    div('actions',button('保存工作偏好',save,'primary'))]});
}
function profiles() {
  if (!state.profiles) return notify('请在本机更新 Agora 后台服务', true);
  const row = ([key, m]) => pressable('listBtn', () => modelForm(key, true, profiles),
    div('avatar ' + (key === 'codex' ? 'worker' : key), icon(key === 'gemini' ? 'spark' : key === 'codex' ? 'worker' : key === 'cyberPolicy' || key === 'fallback' ? 'shield' : key)),
    stack(ROLE_NAME[key], m ? modelLabel(m) : '已关闭'), icon('next'));
  // An older computer sends no engine for refused work.
  const section = (title, ...keys) => {
    const rows = Object.entries(state.profiles).filter(([key]) => keys.includes(key)).map(row);
    return rows.length ? [el('h3', '', title), ...rows] : [];
  };
  modal('引擎预设', p('成员按所用引擎取这里的预设。成员自己的设置优先于这里。', 'muted'),
    ...section('引擎', 'codex', 'gemini', 'claude'), ...section('Codex 拒绝任务时', 'cyberPolicy'),
    ...section('配额耗尽或型号不可用时', 'fallback'));
}

// ── Requests ─────────────────────────────────────────────────────────────────
function openReply(q, back) {
  const input = Object.assign(el('textarea'), { rows: 4, placeholder: '输入回答，多条问题可填写 JSON' });
  const reply = () => {
    if (!state.pendingUserInputs.some((i) => i.inputId === q.inputId)) return notify('该问题已处理', true);
    if (input.value.trim() && actionText(['answer', q.inputId, input.value.trim()])) closeModal();
  };
  input.onkeydown = (event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) reply(); };
  openPage({ title: '回答问题', back, body: [p(q.summary, 'question'),
    q.choices?.length && div('actions',...q.choices.map(label=>button(label,()=>{input.value=label;input.focus();},'secondary'))), field('你的答复', input),
    div('actions', button('取消', closeModal, 'secondary'), button('发送答复', reply, 'primary'))] });
  input.focus();
}

function renderRequests() {
  const { pendingUserInputs: inputs } = state, q = inputs[0], hold = state.models?.find((m) => m.hold);
  if (!dirty('request', [q, inputs.length, hold])) return;
  const card = q ? keyed('question ' + q.inputId, div('callout',
      div('calloutHead', icon('chat'), el('b', '', '需要你的答复'), gap(), inputs.length > 1 && el('small', '', '另有 ' + (inputs.length - 1) + ' 项')),
      div('calloutBody', p(q.summary)), div('actions', button('回答问题', () => openReply(q), 'primary'))))
    : hold ? keyed('hold ' + hold.agentId, div('callout slim', icon('alert'), stack('等待选择型号', hold.hold.message), button('选择型号', () => modelForm(hold.agentId), 'primary')))
    : undefined;
  show($('request'), present([card]));
}

// ── Conversation ─────────────────────────────────────────────────────────────
const IDEAS = [
  ['folder', '了解这个项目', '它做什么、怎么运行、先改进什么', 'auto', '阅读这个仓库，说明它做什么、怎么运行，再列出最值得先改进的三件事。'],
  ['done', '修复失败的测试', '跑一遍测试，找出原因并修好', 'auto', '运行测试，找出失败的用例并修复，最后说明原因。'],
  ['shield', '审阅最近的改动', '指出风险和遗漏的测试', 'auto', '审阅最近一次提交，指出风险、遗漏的测试和可以简化的地方，先不修改文件。'],
];
// An idea fills the empty editor, or takes the place of another one. The user's own words stay.
function suggestIdea(mode, text) {
  const words = $('draft').value.trim();
  compose(mode, !words || IDEAS.some((idea) => idea.at(-1) === words) ? text : undefined);
}
function welcome(n) {
  const chief = agent === 'chief';
  return keyed('welcome ' + agent, div('welcome', avatar(n),
    el('h2', '', n.running ? '正在处理…' : chief ? '今天想完成什么？' : name(agent)),
    p(n.running ? '直接输入可以补充当前任务。' : chief ? '和 Chief 讨论方案，或把任务交给团队。' : '直接输入任务，或查看当前使用的模型。'),
    chief && !n.running ? div('ideas', ...IDEAS.map(([image, title, sub, mode, text]) => button(stack(title, sub), () => suggestIdea(mode, text), '', image)))
      : div('choices', button(n.running ? '补充要求' : '开始对话', () => compose('auto'), 'secondary', 'chat'), button('查看模型', () => setTab('models'), 'secondary', 'sliders'))));
}

function messageStamp(at) {
  const label = messageTime(at);
  if (!label) return;
  const date = new Date(at);
  return attrs(el('time', 'messageTime', label), { datetime: date.toISOString(), title: date.toLocaleString() });
}

const copyTool = (text) => iconButton('copy', '复制这条消息', async ({ currentTarget: node }) => {
  try {
    await navigator.clipboard.writeText(text);
    node.replaceChildren(icon('check'));
    setTimeout(() => node.replaceChildren(icon('copy')), 1500);
  } catch { notify('浏览器未允许复制，请手动选择文字', true); }
}, 'copy');

// The rows on screen by what they show. A row whose words did not change is used again as it is, so a reply that grows
// costs only its own row, and what is selected or scrolled in the others stays.
let chatRows = [];
/**
 * The rows for `list`, each with what it shows (`id`) and how it is built. Old messages leave at the top, new ones come
 * at the end, and the first one can lose its start. So two equal messages are told apart by what follows them.
 */
function reuseRows(list) {
  // Neither the first one, which may be cut, nor the last one, which may be growing.
  const next = list.slice(1, -1).slice(0, 6);
  let from = next.length ? chatRows.findIndex((_, start) => next.every(({ id }, i) => chatRows[start + 1 + i]?.line === id)) : 0;
  return list.map(({ id, build }) => {
    const at = chatRows.findIndex((row, i) => i >= from && row.line === id);
    if (at >= 0) from = at + 1;
    return at >= 0 ? chatRows[at] : Object.assign(build(), { line: id });
  });
}
// The user's own words show at once. They give way to the same words in the transcript.
function echoes() {
  const sent = mine().filter((entry) => entry.echo && entry.body.agent === agent);
  const waiting = unseen(state.lines, sent.map((entry) => ({ ...entry.echo, entry }))).map(({ entry }) => entry);
  for (const entry of sent) {
    const arrived = !waiting.includes(entry), overdue = !outbox.has(entry.id) && Date.now() - entry.echo.at > 20000;
    if (arrived || overdue) entry.echo = undefined;
  }
  return waiting.filter((entry) => entry.echo);
}
const loading = () => state.agent !== agent;
function renderChat(n) {
  // The conversation is on its way. What is there belongs to another member.
  if (loading()) return [keyed('loading', attrs(div('loading', div(), div(), div(), div(), div()), { role: 'status', 'aria-label': '正在加载对话' }))];
  const sent = echoes();
  const live = state.chatProgress ?? (n.running && state.activity?.[agent]);
  if (!state.lines.length && !sent.length && !live) return [welcome(n)];
  // Each entry is a complete logical message or its current streaming draft.
  const layout = chatLayout(state.lines, state.dividers);
  const look = modelFor(agent)?.engineKind + ' ' + n.role + ' ' + new Date().toDateString();
  const rows = reuseRows(state.lines.flatMap((line, i) => {
    const { kind, grouped } = layout[i], flags = grouped ? ' grouped' : '';
    if (kind === 'skip') return [];
    const at = state.timestamps?.[i];
    return { id: kind + flags + look + ' ' + at + '\n' + line, build: () => {
      const stamp = messageStamp(at);
      if (kind === 'event') {
        const [, event] = /turn\.(\w+)/.exec(line) ?? [];
        return div('event' + (event === 'failed' ? ' failed' : ''), TURN_EVENTS[event] || '处理结束', stamp);
      }
      if (kind === 'mine') return div('message mine', div('bubble', markdown(ownWords(line)), stamp, div('messageTools', copyTool(ownWords(line)))));
      if (kind === 'note') return div('message note', (line.startsWith('[NOTE] ') && changesView(line.slice(7), el)) || completionNote(line, el), stamp);
      const text = line.replace(/^\[FINAL[^\]]*\] /, '');
      return div('message theirs' + flags, !grouped && avatar(n),
        div('bubble', !grouped && el('strong', '', name(agent)), markdown(text, line.startsWith('[FINAL')), stamp, div('messageTools', copyTool(text))));
    } };
  }));
  for (const entry of sent) {
    const arrived = !outbox.has(entry.id);
    rows.push(div('message mine echo', div('bubble', markdown(entry.echo.words), messageStamp(entry.echo.at),
      !arrived && el('small', 'sending', detached ? '等待连接' : '发送中'))));
  }
  if (live) {
    const quiet = !live.waiting && isQuiet(live);
    const who = name(live.agentId || agent);
    const note = quiet ? span(Date.now() - live.at) + '无新活动' : (live.waiting ? '已等 ' : '用时 ') + span(Date.now() - live.since);
    const details = el('details', 'typing activity' + (quiet || live.waiting ? ' quiet' : ''),
      el('summary', '', icon(live.waiting || quiet ? 'clock' : 'spark'), el('b', '', who),
        el('span', '', quiet ? '上次进展 · '+live.phase : live.phase), el('small', '', note), icon('next')),
      div('activityBody', quiet && el('span', '', '用时 ' + span(Date.now() - live.since)),
        ...activityInfo(live, state.goal).map((label) => el('span', '', label))));
    details.open = !mobile.matches;
    rows.push(keyed('activity ' + agent, details));
  } else if (n.running) {
    rows.push(keyed('typing', div('typing', el('i', '', el('b'), el('b'), el('b')), el('span', '', name(agent) + ' 正在处理'))));
  }
  return rows;
}
function renderUpgrade() {
  const up = state?.upgrade;
  const busy = up && up.phase !== 'failed' && up.phase !== 'done';
  $('send').disabled = !!(handoff || (up && ['switch', 'check', 'deploy', 'verify', 'rollback'].includes(up.phase)));
  Object.assign($('upgrade'), {
    hidden: !state?.canUpgrade,
    textContent: busy || handoff ? '升级中' : '升级',
    disabled: !!(busy || handoff),
    title: '当前版本 ' + (state?.version || ''),
  });
  const strip = $('upgradeProgress');
  strip.hidden = !handoff && (!up || dismissedUpgrade === up.id);
  if (strip.hidden) return;
  const version = up?.to && up.to !== up.from ? `${up.from} → ${up.to}` : state?.version;
  const tone = up?.phase === 'failed' ? 'danger' : 'good';
  strip.className = !handoff && !busy ? up.phase : '';
  const stages = Object.keys(STAGE_NAMES), last = stages.indexOf('rollback') + 1;
  const bar = (busy || handoff) && Object.assign(el('progress'), { max: last });
  if (bar && !handoff && up.phase !== 'rollback') bar.value = stages.indexOf(up.phase) + 1;
  show(strip, present([
    div('row', busy || handoff ? spinner() : icon(up.phase === 'failed' ? 'alert' : 'done'), el('b', tone, handoff ? '重新连接' : STAGE_NAMES[up.phase]), el('small', '', version), gap(),
      !busy && !handoff && iconButton('close', '关闭', () => {
        dismissedUpgrade = up.id;
        strip.hidden = true;
      })),
    p(handoff ? '正在恢复当前会话和成员，请保持页面打开。' : up.message),
    up?.commit && el('small', 'muted', 'GitHub · ' + up.commit.slice(0, 9)),
    bar,
  ]));
}

// ── Views ────────────────────────────────────────────────────────────────────
const newTask = () => button('新建任务', () => compose('auto'), 'secondary', 'plus');
const TAB_VIEWS = {
  files: { title: '工作区文件', count: () => '只读',
    actions: () => state.files ? [iconButton('refresh', '刷新文件', files.refresh)] : [],
    rows: () => [files.mount(workspaces.get(host), state.files, detached || state.offline || handoff)],
    data: () => [state.files, state.offline, handoff] },
  chat: { rows: renderChat, data: (n) => [n, state.agent, state.lines, state.timestamps, state.dividers, state.activity?.[agent], state.chatProgress, state.goal, modelFor(agent)] },
  tasks: { title: '执行面板', count: () => state.taskCount ?? state.tasks?.length ?? 0,
    actions: () => present([state.resolutions&&button('历史收尾',()=>historyPage(),'secondary','clock'),newTask()]), rows: taskList,
    data: () => [state.tasks,state.goals,state.taskCount,state.taskSnapshotSeq,state.goal,state.models,state.activity,taskScope,taskFilter,selectedTask,executionPage] },
  models: { title: '团队', count: () => (state.models?.length ?? 0) + ' 位成员', rows: teamView,
    actions: () => [...(state.preferences?[button('工作偏好',preferenceForm,'secondary')]:[]),button('引擎预设', profiles, 'secondary', 'sliders')], data: () => [state.models, state.orgNodes, state.preferences] },
  resources: { title: '资源', rows: resourceList, data: () => [state.scheduler, state.tasks, state.models, state.orgNodes, state.usage, state.quotas, state.quotaLoading] },
};

// The number of requests waiting in the tab's title, and on request a notice while the page is in the background.
const alertsOn = () => localStorage.getItem('agora.alerts') === 'on' && globalThis.Notification?.permission === 'granted';
function announceRequests() {
  const waiting = state.pendingUserInputs ?? [];
  document.title = (waiting.length ? '(' + waiting.length + ') ' : '') + title;
  const fresh = waiting.filter((r) => !r.deferNotice && !alerted.has(r.inputId));
  // Only what still waits: a request that was answered never comes back. So the list that a reload for a new version
  // keeps holds every request still waiting, however long ago it came.
  const ids = new Set(waiting.map((r) => r.inputId));
  for (const id of alerted) if (!ids.has(id)) alerted.delete(id);
  for (const r of fresh) alerted.add(r.inputId);
  // What was already waiting when the page opened is on screen. Nothing on the lock screen names the command.
  if (!alertsReady) { alertsReady = true; return; }
  if (!fresh.length || !document.hidden || !alertsOn()) return;
  showAlert('等待答复', '有问题等待答复，点按查看', fresh[0].inputId);
}
async function showAlert(heading, body, tag) {
  try {
    const registration = await navigator.serviceWorker?.getRegistration('/');
    if (registration) return await registration.showNotification('Agora · ' + heading, { body, tag, icon: '/mark.svg' });
    new Notification('Agora · ' + heading, { body, tag, icon: '/mark.svg' });
  } catch { /* The browser took back the permission. The page shows the same news itself. */ }
}
/** Turns the notices on or off. Returns whether they are on afterwards. */
async function toggleAlerts() {
  if (alertsOn()) {
    localStorage.removeItem('agora.alerts');
    notify('已关闭答复提醒');
    return false;
  }
  if (!globalThis.Notification) return notify('这个浏览器不支持网页提醒。iPhone 需先把本页添加到主屏幕', true), false;
  if (await Notification.requestPermission() !== 'granted') return notify('浏览器未允许提醒，可在网站设置中开启', true), false;
  try { await navigator.serviceWorker?.register('/sw.js'); } catch { /* Then reminders come from the page while it is open. */ }
  localStorage.setItem('agora.alerts', 'on');
  notify('已开启答复提醒：页面在后台时，成员的新问题会弹出提醒');
  return true;
}

// The rows as `show` left them: an updated row stays on the page in place of the one that was built.
function keepRows() {
  chatRows = tab === 'chat' ? [...$('content').children].filter((row) => row.line) : [];
}
const said = (row) => row?.line?.slice(row.line.indexOf('\n'));
const chatTail = () => [...$('content').children].findLast((row) => row.line)?.line;
// Whether the newest message is in view. `follow` brings it there with the next change.
let pinned = true;
let heldSince, follow = false, news = false;
/** Whether text is selected in a child of the view for which `at` holds. */
function selecting(at = () => true) {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  const range = selection.getRangeAt(0);
  return $('content').contains(range.commonAncestorContainer) && [...$('content').children].some((child) => range.intersectsNode(child) && at(child));
}
document.addEventListener('selectionchange', () => {
  if (heldSince !== undefined && !selecting() && state) render();
});

function render() {
  const n = nodeFor(agent);
  if (!n) return;
  announceRequests();
  renderRoster();
  renderSummary();
  $('workspace').classList.toggle('globalView', tab !== 'chat');
  $('workspace').classList.toggle('execution',tab==='tasks');
  $('workspace').classList.toggle('filesView',tab==='files');
  $('content').setAttribute('aria-label', TAB_VIEWS[tab].title || '会话内容');
  renderRequests();
  renderIdentity(n);
  for (const t of document.querySelectorAll('[data-tab]')) {
    t.classList.toggle('active', t.dataset.tab === tab);
    if (t.dataset.tab === 'resources') {
      t.classList.toggle('quotaAlert', !!state.quotaAlert);
      t.setAttribute('aria-label', state.quotaAlert ? '资源，账号额度偏低或受限' : '资源');
    }
    t.setAttribute('aria-pressed', String(t.dataset.tab === tab));
  }
  refreshComposer();
  renderContent(n);
  if (livePage && $('modal').open) show($('modalBody'), livePage());
}
function renderContent(n) {
  const area = $('content'), chat = tab === 'chat', view = tab + ' ' + agent + (chat && loading() ? ' loading' : ''), changed = area.dataset.view !== view;
  const { rows: build, data } = TAB_VIEWS[tab];
  if (!dirty('content', [view, mobile.matches, detached, data(n), chat && mine().map((entry) => [entry.id, !!entry.echo, outbox.has(entry.id)])])) return;
  if (changed && area.dataset.view?.startsWith('tasks ')) taskScroll=area.scrollTop;
  if (changed) chatRows = [];
  const rows = build(n);
  // A row that is built anew takes away the text being selected in it. It waits until the selection ends, or half a minute.
  if (!changed && selecting((child) => !rows.includes(child))) {
    heldSince ??= Date.now();
    if (Date.now() - heldSince < 30000) {
      keepRows();
      return cache.delete('content');
    }
  }
  heldSince = undefined;
  const atBottom = pinned || follow, y = area.scrollTop;
  // The first row in sight stays where it is when rows above it leave, or lose their start. When its own start is cut off,
  // the row below it tells the place. Words tell a row, also when every row is built anew.
  const inSight = changed || atBottom ? undefined : [...area.children].find((child) => child.offsetTop + child.offsetHeight > y);
  const marks = [inSight, inSight?.nextElementSibling].filter((row, i) => row && (!i || !chat || row.line)).map((row) => [row, said(row), row.offsetTop]);
  const lastReply = () => [...area.querySelectorAll('.message:has(.markdown)')].at(-1);
  const previousDecision = lastReply()?.querySelector('.replyDecision')?.textContent;
  const tail = chatTail(), height = area.scrollHeight;
  area.dataset.view = view;
  if (changed) {
    area.replaceChildren(...rows);
    if (chat) resizeDraft();
    if (!reduced.matches) area.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
  } else show(area, rows);
  keepRows();
  if (chat && (atBottom || changed)) {
    const last = lastReply();
    // Keep the start of a decision visible even when a receipt follows it.
    const decision = last?.querySelector('.replyDecision');
    if (!changed && !follow && area.scrollHeight === height) {
      // Nothing came or left. Whoever moved up a little stays there.
    } else if (!follow && decision && (changed || decision.textContent !== previousDecision) && last.offsetHeight > area.clientHeight) {
      area.scrollTop += last.getBoundingClientRect().top - area.getBoundingClientRect().top;
    } else {
      // Smooth small streaming increments only. Large jumps must not lose the tail.
      const distance = area.scrollHeight - area.clientHeight - y;
      const ease = !changed && !reduced.matches && distance > 0 && distance < 80;
      area.scrollTo({ top: area.scrollHeight, behavior: ease ? 'smooth' : 'instant' });
    }
    follow = false;
    pinned = nearBottom(area);
  } else {
    area.scrollTop = changed ? (tab==='tasks'?taskScroll:0) : y;
    for (const [row, words, top] of marks) {
      const same = row.parentNode === area && said(row) === words ? row : words && [...area.children].find((other) => said(other) === words);
      if (!same) continue;
      area.scrollTop = y + same.offsetTop - top;
      break;
    }
    if (chat && tail !== chatTail()) news = true;
  }
  if (changed && tab === 'models' && agent !== 'chief') area.querySelector('.member.active')?.scrollIntoView({ block: 'center' });
  showLatest();
}
function showLatest() {
  const away = tab === 'chat' && !nearBottom($('content'));
  if (!away) news = false;
  $('latest').hidden = !away;
  $('latest').className = news ? 'news' : '';
  $('latest').lastElementChild.textContent = news ? '有新内容' : '回到最新';
}

// ── Composer & Commands ──────────────────────────────────────────────────────
function refreshComposer() {
  if (!state) return;
  const mode = $('mode').value;
  const { target, running } = chatDestination(state.orgNodes, receiver || agent, mode, $('draft').value);
  const steer = mode === 'auto' && running && !$('draft').value.trimStart().startsWith('/'), node = nodeFor(target);
  if (dirty('recipient', [node, modelFor(target)?.engineKind])) {
    show($('mention'), present([node && avatar(node), el('span', '', name(target)), icon('updown')]));
    $('mention').title = '发给 ' + name(target) + '，点按更换';
  }
  $('clearMode').hidden = !MODE_NAMES[mode];
  $('modeName').textContent = MODE_NAMES[mode] ?? '';
  const hint = steer ? '补充当前任务，@ 可指定其他成员…' : HINTS[mode];
  if ($('draft').placeholder !== hint) $('draft').placeholder = hint;
  $('context').textContent = mode === 'auto' && steer ? '补充本轮' : '';
  $('send').title = steer ? '补充到当前轮次' : '发送';
  // A message shows itself, and a goal shows its progress. Only what has no other sign is counted here.
  const quiet = mine().filter((entry) => !entry.echo || entry.body.agent !== agent), sending = quiet.filter((entry) => outbox.has(entry.id)).length;
  const working = quiet.filter((entry) => !outbox.has(entry.id) && entry.args[0] !== 'auto').length;
  show($('pending'), present([
    sending > 0 && keyed('sending', el('span', '', spinner(), sending + (detached ? ' 项等待连接' : ' 项发送中'))),
    working > 0 && keyed('working', el('span', '', spinner(), working + ' 项操作处理中')),
  ]));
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
  show($('unsent'), [...elsewhere, ...held].map((entry) => {
    const { draft, args, refused, at, body } = entry;
    const drop = () => { outbox.remove(entry.id); refreshComposer(); };
    const words = draft?.text ?? '/' + args.join(' ');
    if (entry.workspace !== workspace) {
      const [there] = [...workspaces].find(([id, name]) => id === entry.host || name === entry.workspace) ?? [];
      return keyed(entry.id, div('unsentItem', stack((refused ? '未执行 · ' : '未确认送达 · ') + entry.workspace, words),
        there && button('打开会话', () => { selectSession(there); flush(); }, 'secondary'), button('删除', drop, 'secondary')));
    }
    return keyed(entry.id, div('unsentItem',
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
      button('删除', drop, 'secondary')));
  }));
}
function compose(mode, text) {
  if (tab !== 'chat') setTab('chat');
  closePanels();
  closeModal();
  $('mode').value = mode;
  receiver = undefined;
  const field = $('draft');
  if (text !== undefined) {
    field.value = text;
    resizeDraft();
  }
  refreshComposer();
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
  suggest();
}
function submit() {
  if (!state || $('send').disabled) return;
  const mode = $('mode').value, text = tidy($('draft').value);
  if (!text) return;
  if (mode === 'auto' && text === '/') return palette();
  if (mode === 'auto' && text === '@') return chooseMember();
  let {target, body} = chatDestination(state.orgNodes, receiver || agent, mode, text);
  let args = [mode, body];
  let typed = { verbatim: true };
  const command = mode === 'command' || (mode === 'auto' && text.startsWith('/'));
  if (command) {
    // The computer that runs the command reads the line itself. An older one still needs these words.
    const line = text.replace(/^\//, '');
    typed = state.typed ? { line, args: undefined } : {};
    args = line.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((t) => t.replace(/^(['"])(.*)\1$/, '$2')) || [];
    if (!args.length) return;
  }
  if (!nodeFor(target)) return notify('收件人已离开该工作区', true);
  const clear = () => {
    $('draft').value = '';
    $('draft').style.height = '';
    $('mode').value = 'auto';
    receiver = undefined;
    closeSuggest();
    refreshComposer();
  };
  // On a page of its own the whole answer fits.
  // A commit without files shows what there is to commit.
  if (command && state.diffs && args[0] === 'commit' && args.length === 1) {
    if (showChanges()) clear();
    return;
  }
  const execute = () => {
    const words = command ? undefined : text.replace(/^@\S+\s+/, '').trim();
    if (!action(args, target, typed, { mode, text }, words)) return;
    clear();
    // What was just sent comes into view, wherever the conversation was.
    follow = true;
    if (!detached || target === agent) selectAgent(target);
  };
  if (args[0] === 'upgrade') {
    if (args.length === 1 || (args.length === 2 && ['local', 'full', 'remote'].includes(args[1]))) upgradePanel(args[1]);
    else notify('请使用升级面板选择操作', true);
  }
  else if (command && !onlyReads(args)) confirmAction('执行工作区命令', p(text, 'command'), execute, '执行');
  else execute();
}

// Completion above the editor: members after a leading @, commands after a leading /.
let offer, declined;
const memberEntries = () => state.orgNodes.filter((n) => n.active && (!n.temporary || n.running)).map((n) => ({
  id: n.agentId, title: name(n.agentId), sub: (phaseOf(n) || statusText(n)) + ' · ' + modelLabel(modelFor(n.agentId)), image: () => avatar(n) }));
const commandEntries = () => [
  ['工作区状态', '/status'], ['成员型号与引擎预设', '/model'],
  ['搜索共享知识', '/kb search '], ['打开共享知识', '/kb show '], ['查看目录改动', '/commit'],
  ['暂停目标或任务', '/pause '], ['恢复目标或任务', '/resume '], ['取消目标或任务', '/cancel '],
  ['远端实验或临时构建（不改本地仓库）', '/auto --no-repo-write '],
].map(([title, cmd]) => ({ title, sub: cmd, cmd, image: () => icon('command') }));
function suggest(asked) {
  const field = $('draft'), mode = $('mode').value;
  asked ??= document.activeElement === field && completing(field.value, field.selectionStart);
  if (!asked) declined = undefined;
  const fits = asked && state && tab === 'chat' && (mode === 'auto' || (mode === 'command' && asked.kind !== 'member'));
  if (!fits || declined === asked.kind) return closeSuggest();
  const entries = search(asked.kind === 'member' ? memberEntries() : commandEntries(), asked.query);
  // A command that is typed to its end needs no more help, and Enter sends it.
  // So does what follows a command: it belongs to the user.
  if (!entries.length || entries.some((entry) => entry.cmd && ('/' + asked.query).startsWith(entry.cmd.trimEnd()))) return closeSuggest();
  const same = offer && offer.kind === asked.kind && offer.query === asked.query;
  offer = { ...asked, entries, at: same ? Math.min(offer.at, entries.length - 1) : 0 };
  paintSuggest();
}
function paintSuggest() {
  const box = $('suggest');
  box.hidden = false;
  show(box, offer.entries.map((entry, i) => keyed(entry.id ?? entry.cmd, attrs(pressable('option', () => take(entry), entry.image(), stack(entry.title, entry.sub)),
    { role: 'option', id: 'option' + i, tabindex: '-1', 'aria-selected': String(i === offer.at) }))));
  $('draft').setAttribute('aria-activedescendant', 'option' + offer.at);
  box.children[offer.at].scrollIntoView({ block: 'nearest' });
}
function closeSuggest() {
  offer = undefined;
  $('suggest').hidden = true;
  $('draft').removeAttribute('aria-activedescendant');
}
function take(entry) {
  if (!offer) return;
  const field = $('draft'), { from } = offer;
  // Chosen from the button, a member takes the place of the one that is named at the start.
  const rest = from === undefined ? field.value.replace(/^\s*@\S*\s*/, '') : field.value.slice(from + 1 + offer.query.length).replace(/^ /, '');
  const words = entry.cmd ?? '@' + entry.id + ' ';
  field.value = words + rest;
  receiver ??= agent;
  resizeDraft();
  closeSuggest();
  refreshComposer();
  field.focus();
  field.setSelectionRange(words.length, words.length);
}
function chooseMember() {
  if (offer) return closeSuggest();
  $('mode').value = 'auto';
  declined = undefined;
  suggest({ kind: 'member', query: '' });
  // With a keyboard the arrows choose. On a touch screen the list alone is enough, and the screen stays free.
  if (!touchScreen()) $('draft').focus();
}
$('mention').onclick = chooseMember;
for (const type of ['pointerdown', 'mousedown']) $('suggest').addEventListener(type, (event) => event.preventDefault());
document.addEventListener('pointerdown', ({ target }) => {
  if (offer && !$('suggest').contains(target) && !$('mention').contains(target) && target !== $('draft')) closeSuggest();
});
// Bound before the editor's own keys, which it takes while the list is open.
$('draft').addEventListener('keydown', (event) => {
  if (!offer || event.isComposing || event.keyCode === 229) return;
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key], count = offer.entries.length;
  if (step) {
    offer.at = (offer.at + step + count) % count;
    paintSuggest();
  } else if ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Tab' && !event.shiftKey)) take(offer.entries[offer.at]);
  else if (event.key === 'Escape') {
    declined = offer.kind;
    closeSuggest();
  } else return;
  event.preventDefault();
  event.stopImmediatePropagation();
});
$('clearMode').onclick = () => {
  if ($('mode').value === 'command') $('draft').value = '';
  compose('auto');
};

let changesRequest;
onModalClosed(() => { changesRequest = undefined; });
/** What a project has not committed yet, on a page of its own. Returns whether it was asked for. */
function showChanges(member = agent, back) {
  if (!state.diffs) {
    // An older computer writes them into the conversation.
    if (!action(['commit'], member)) return false;
    follow = true;
    return selectAgent(member);
  }
  const id = crypto.randomUUID();
  if (!send('history', { id, changes: true })) return false;
  const page = (...body) => openPage({ title: '目录改动', cls: 'sheet', back, body });
  const again = div('actions', button('刷新', () => showChanges(member, back), 'secondary'));
  page(div('waitRow', spinner(), '正在读取尚未提交的改动'));
  const shown = openedPages;
  const done = (b) => {
    if (changesRequest?.id !== id) return;
    changesRequest = undefined;
    // Whoever went back to the task meanwhile stays there.
    if (openedPages !== shown) return;
    const found = b.ok && changeSet(b.changes);
    if (!found) return page(p(b.message || '没有收到结果，请重试', 'warn'), again);
    if (!found.files.length) return page(empty('done', '没有未提交的改动', found.head), again);
    const view = changesView(b.changes, el);
    // The diff of a single file needs no list first.
    if (found.files.length === 1) view.querySelector('details')?.setAttribute('open', '');
    page(view, again);
  };
  changesRequest = { id, done };
  setTimeout(() => done({}), 60000);
  return true;
}
let libraryRequest;
onModalClosed(() => { libraryRequest = undefined; });
function searchLibrary() {
  const query = Object.assign(el('input'), {type: 'search', placeholder: '输入关键词，用空格分隔', maxLength: 256});
  const results = div('libraryResults');
  results.setAttribute('aria-live', 'polite');
  const hint = () => results.replaceChildren(p('只查本机已同步的发布版本，不含草稿。', 'muted'));
  const request = (params, show) => {
    const id = crypto.randomUUID();
    const done = b => {
      libraryRequest = undefined;
      if (!results.isConnected) return;
      if (!b.library) results.replaceChildren(p(b.message || '查询超时，请重试', 'danger'));
      else show(b.library);
    };
    libraryRequest = {id, done, action: params.action};
    results.replaceChildren(div('waitRow', spinner(), '正在读取'));
    if (!send('history', {id, library: {...params, scope: 'shared'}})) done({message: '连接中断，请稍后重试'});
    else setTimeout(() => { if (libraryRequest?.id === id) done({}); }, 12000);
  };
  const search = () => {
    if (!query.value.trim()) return query.focus();
    query.blur();
    const caption = data => p([data.label || '共享知识', data.author, data.revision && 'v' + data.revision,
      data.tags?.join(' · '), data.cache?.updated && '同步于 ' + new Date(data.cache.updated).toLocaleString()].filter(Boolean).join(' · '), 'muted');
    const show = data => {
      const open = (hit, offset, previous = []) => request({ action: 'read', id: hit.id, ref: hit.ref, offset, limit: 16384 }, file => {
        const nav = button('返回搜索结果', () => show(data), 'link', 'back');
        results.replaceChildren(nav, caption(file), el('h3', '', file.title || hit.title),
          div('libraryHit', el('b', '', '命中片段'), p(hit.excerpt)),
          markdown(file.content));
        // Keep the original reference on every page. A version change requires a new search.
        if (previous.length || file.nextOffset) {
          const paging = div('choices');
          if (previous.length) paging.append(button('上一页', () => open(hit, previous.at(-1), previous.slice(0,-1)), 'link', 'back'));
          if (file.nextOffset) paging.append(button('下一页', () => open(hit, file.nextOffset, [...previous,offset || 0]), 'link', 'next'));
          results.append(paging);
        }
        for (const note of file.notes || []) results.append(div('libraryHit',
          el('b', '', [note.kind === 'correction' ? '更正' : '补充', note.author, note.title].filter(Boolean).join(' · ')),
          p(note.content || note.excerpt || '')));
        $('modalBody').scrollTop = 0;
      });
      results.replaceChildren(caption(data),
        p(data.available === false ? '尚未同步共享内容' : '找到 ' + data.hits.length + ' 条' +
          (data.truncated ? '。仅展示部分结果，请缩小范围。' : '')),
        ...data.hits.map(hit => pressable('listBtn', () => open(hit), icon('file'),
          stack([hit.title, hit.author, hit.revision && 'v' + hit.revision].filter(Boolean).join(' · '), hit.excerpt), icon('next'))));
    };
    request({action: 'search', query: query.value.trim()}, show);
  };
  query.oninput = () => { libraryRequest = undefined; hint(); };
  query.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); search(); } };
  openPage({ title: '搜索知识库', cls: 'sheet', body: [div('libraryQuery', query, button('搜索', search, 'primary', 'search')), results] });
  hint();
  query.focus();
}

// Read-only commands run at once. Their answer arrives in the conversation of the member.
function runCommand(cmd) {
  const words = cmd.slice(1).trim().split(/\s+/);
  if (cmd.endsWith(' ') || !onlyReads(words)) return compose('command', cmd);
  if (!action(words, agent)) return;
  follow = true;
  setTab('chat');
}

// Everything the page can do, reached by its name. Tasks and settings come up only when they are asked for.
function paletteEntries() {
  const entry = (group, title, sub, image, run, more) => ({ group, title, sub, image: () => icon(image), run, ...more });
  const theme = (label, value, image) => entry('设置', '外观：' + label, '', image, () => setTheme(value), { asked: true, keys: 'theme dark light 主题 颜色' });
  return [
    entry('操作', '新建任务', '描述目标，交给 Chief', 'plus', () => compose('auto'), { keys: 'new task' }),
    entry('操作', '查看目录改动', '尚未提交的文件', 'branch', () => showChanges(), { keys: 'diff changes git commit' }),
    entry('操作', '搜索知识库', '查找共享知识的发布版本', 'search', searchLibrary, { keys: 'library kb' }),
    entry('操作', '读取历史', '当前成员更早的对话', 'clock', openHistory, { keys: 'history' }),
    entry('前往', '对话', '', 'chat', () => setTab('chat'), { keys: 'chat' }), entry('前往', '任务', '', 'tasks', () => setTab('tasks'), { keys: 'tasks' }),
    entry('前往', '工作区文件', '预览和下载', 'folder', () => setTab('files'), { keys: 'files download 文件夹 产物' }),
    entry('前往', '团队', '', 'team', () => setTab('models'), { keys: 'team models 模型' }), entry('前往', '资源', '', 'gauge', () => setTab('resources'), { keys: 'resources usage quota 用量 账号额度' }),
    // The changes in the directory are among the actions already.
    ...commandEntries().filter((c) => c.cmd !== '/commit').map((c) => ({ ...c, group: '命令', run: () => runCommand(c.cmd) })),
    ...memberEntries().map((m) => ({ ...m, group: '成员', run: () => selectAgent(m.id) })),
    ...[...workspaces].filter(([id]) => id !== host).map(([id, label]) => entry('会话', label, '切换到这个会话', 'layers', () => { selectSession(id); flush(); })),
    ...[...state.tasks ?? []].reverse().map((t) => ({ group: '任务', title: briefTitle(t.title), sub: [name(t.assignee), taskLabel(t)].join(' · '), keys: t.taskId,
      image: () => stateIcon(t), run: () => openTask(t), asked: true })),
    ...(state.preferences?[entry('设置','工作偏好','自主决策、重试和交付终点','sliders',preferenceForm,{asked:true,keys:'autonomy delivery'})]:[]),
    entry('设置', '引擎预设', '各引擎默认的型号', 'sliders', profiles, { asked: true, keys: 'profiles models' }),
    entry('设置', '设置', '外观、答复提醒和登录记录', 'nut', settingsPage, { asked: true, keys: 'settings' }), entry('设置', '使用帮助', '', 'help', guide, { asked: true, keys: 'help' }),
    theme('跟随系统', 'system', 'screen'), theme('浅色', 'light', 'sun'), theme('深色', 'dark', 'moon'),
    ...(state.canReset ? [entry('设置', '重置工作区', '预览、备份并清空历史，可保留配置', 'clock', resetWorkspacePage, { asked: true, keys: 'reset' })] : []),
    ...(state.canUpgrade ? [entry('设置', '升级 Agora', '当前 ' + state.version, 'layers', () => upgradePanel(), { asked: true, keys: 'upgrade' })] : []),
  ];
}
function palette() {
  if (!state) return;
  closePanels();
  const entries = paletteEntries(), list = attrs(div('paletteList'), { role: 'listbox', id: 'paletteList', 'aria-label': '结果' });
  const input = attrs(Object.assign(el('input'), { type: 'search', placeholder: '搜索命令、成员或任务', maxLength: 100, spellcheck: false }),
    { role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'paletteList', 'aria-label': '搜索命令、成员或任务' });
  let hits = [], at = 0;
  const run = (entry) => { closeModal(); entry.run(); };
  const paint = () => {
    const query = input.value.trim();
    hits = query ? search(entries, query).slice(0, 30) : entries.filter((entry) => !entry.asked);
    at = Math.min(at, Math.max(0, hits.length - 1));
    const rows = [];
    hits.forEach((entry, i) => {
      if (!query && entry.group !== hits[i - 1]?.group) rows.push(el('div', 'paletteGroup', entry.group));
      rows.push(attrs(pressable('option', () => run(entry), entry.image(),
        div('stack', el('b', '', entry.title), entry.sub && el('small', '', entry.sub)), query && el('small', '', entry.group)),
        { role: 'option', id: 'hit' + i, tabindex: '-1', 'aria-selected': String(i === at) }));
    });
    list.replaceChildren(...(rows.length ? rows : [p('没有找到“' + query + '”', 'noMatch')]));
    input.setAttribute('aria-activedescendant', 'hit' + at);
  };
  const move = (step) => {
    at = (at + step + hits.length) % hits.length;
    paint();
    document.getElementById('hit' + at)?.scrollIntoView({ block: 'nearest' });
  };
  input.oninput = () => { at = 0; paint(); list.scrollTop = 0; };
  input.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' && hits.length) move(1);
    else if (event.key === 'ArrowUp' && hits.length) move(-1);
    else if (event.key === 'Enter' && hits[at]) run(hits[at]);
    else return;
    event.preventDefault();
  };
  paint();
  openPage({ title: '常用命令', cls: 'palette', body: [el('label', 'filter', icon('search'), input), list] });
  if (!touchScreen()) input.focus();
}

// ── Event Bindings & Bootstrap ───────────────────────────────────────────────
$('reveal').onclick = () => {
  const hide = $('password').type === 'text';
  $('password').type = hide ? 'password' : 'text';
  $('reveal').setAttribute('aria-label', hide ? '显示密码' : '隐藏密码');
  $('reveal').setAttribute('aria-pressed', String(!hide));
};
let registering = false;
function registrationMode(on) {
  registering = on;
  $('inviteField').hidden = !on;
  $('invite').required = on;
  $('invite').value = $('error').textContent = '';
  $('authTitle').textContent = on ? '接受邀请' : '连接你的工作区';
  $('authIntro').textContent = on ? '注册新账号或重置密码。请设置至少 12 位的独立密码。' : '登录后即可访问本机已开启远程分享的会话。';
  $('registration').textContent = on ? '已有账号，返回登录' : '使用邀请码注册或重置密码';
  $('login').firstElementChild.textContent = on ? '设置密码并登录' : '登录';
  $('password').autocomplete = (on ? 'new' : 'current') + '-password';
  $('password').minLength = on ? 12 : 0;
}
$('registration').onclick = () => registrationMode(!registering);
fetch('/api/features').then(r => r.json()).then(info => { $('registration').hidden = !info.multi; })
  .catch(() => { /* A legacy relay has no invitation feature. */ });
$('auth').onsubmit = async (e) => {
  e.preventDefault();
  const label = $('login').firstElementChild;
  $('login').disabled = true;
  $('registration').disabled = true;
  label.textContent = registering ? '正在验证邀请' : '正在登录';
  $('error').textContent = '';
  try {
    const credentials = { username: $('username').value.trim(), password: $('password').value };
    if (registering) {
      const response = await post('register', { ...credentials, invite: $('invite').value.trim() });
      if (!response.ok) {
        $('error').textContent = response.status === 409 ? '用户名已存在，请更换'
          : response.status === 429 ? '尝试次数过多，请稍后再试'
          : '请检查邀请码、用户名和密码。用户名限 2–64 位字母、数字、点、@、横线或下划线。';
        return;
      }
      registrationMode(false);
    }
    const result = await post('login', credentials);
    if (result.ok) {
      $('password').value = '';
      tabs?.postMessage('account changed');
      connect();
    } else {
      $('error').textContent = result.status === 429 ? '尝试次数过多，请稍后再试'
        : result.status === 401 ? '用户名或密码不正确'
        : result.status === 403 ? '页面地址不符，请从 Agora Remote 的网址重新打开'
        : '服务暂时无法登录（' + result.status + '），请稍后再试';
      $('password').select();
    }
  } catch {
    $('error').textContent = '连接失败，请稍后再试';
  } finally {
    $('login').disabled = false;
    $('registration').disabled = false;
    label.textContent = registering ? '设置密码并登录' : '登录';
  }
};
// Signing out leaves nothing behind, in no tab.
const tabs = globalThis.BroadcastChannel && new BroadcastChannel('agora');
function forget() {
  $('username').value = $('password').value = '';
  registrationMode(false);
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
$('menu').onclick = toggleLeft;
$('details').onclick = $('closeRight').onclick = toggleRight;
// Whoever sees the newest message goes on seeing it when a card, a longer draft or the keyboard takes some of the room.
let room;
function look() {
  pinned = nearBottom($('content'));
  showLatest();
}
$('content').onscroll = () => {
  // A scroll event can come late, when the room has changed already. Then it does not tell what the user did.
  if ($('content').clientHeight === room) look();
};
new ResizeObserver(() => {
  const area = $('content');
  if (tab === 'chat' && pinned) area.scrollTop = area.scrollHeight;
  room = area.clientHeight;
  if (state) showLatest();
}).observe($('content'));
// Details that the user opened push the end away, and the user stays with them.
$('content').addEventListener('toggle', () => setTimeout(look), true);
// Where nothing hovers, a tap on a message brings its tools and another one takes them away.
$('content').addEventListener('click', ({ target }) => {
  const row = target.closest('.message');
  for (const other of $('content').querySelectorAll('.touched')) if (other !== row) other.classList.remove('touched');
  if (row && !target.closest('button, a, summary')) row.classList.toggle('touched');
});
$('latest').onclick = () => {
  const area = $('content');
  const far = area.scrollHeight - area.scrollTop > 2 * area.clientHeight;
  area.scrollTo({top:area.scrollHeight, behavior:reduced.matches || far || nodeFor(agent)?.running ? 'instant' : 'smooth'});
};
$('mode').onchange = () => compose($('mode').value);
function resizeDraft() {
  const input = $('draft'), area = $('content'), y = area.scrollTop;
  if (!input.clientWidth) return;
  input.style.height = '';
  if (input.value) input.style.height = input.scrollHeight + 'px';
  // While it was measured the editor was one line high, and the conversation moved into its place.
  if (area.scrollTop !== y) area.scrollTop = y;
}
window.addEventListener('resize', resizeDraft);
$('draft').oninput = () => {
  const input = $('draft');
  resizeDraft();
  if (!input.value) receiver = null;
  else if (!receiver) receiver = agent;
  refreshComposer();
  suggest();
};
$('draft').addEventListener('click', () => suggest());
$('draft').addEventListener('blur', () => { if (offer?.from !== undefined) closeSuggest(); });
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
const touchScreen = () => mobile.matches || navigator.maxTouchPoints > 0 || matchMedia('(any-pointer: coarse), (hover: none)').matches;
bindEditor($('draft'), submit, closePanels, touchScreen);
const apple = /Mac|iPhone|iPad/.test(navigator.platform);
$('finderKey').textContent = apple ? '⌘K' : 'Ctrl K';
$('finder').onclick = palette;
document.addEventListener('keydown', (event) => {
  if (event.isComposing || $('layout').hidden) return;
  if ((apple ? event.metaKey : event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if ($('confirm').open) return;
    if (typedIn($('modal'))) return notify('请先发送或关闭当前窗口', true);
    return $('modal').open && $('modal').classList.contains('palette') ? closeModal() : palette();
  }
  // Letters typed while nothing takes them belong to the message.
  const idle = document.activeElement === document.body || document.activeElement === $('content');
  if (idle && tab === 'chat' && event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) $('draft').focus();
});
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
    const item = listButton(title, text, () => selectMode(key), { full: 'layers', local: 'screen', remote: 'globe' }[key]);
    item.dataset.mode = key;
    item.disabled = !config.enabled && key !== 'local';
    choices.append(item);
  }
  selectMode(selected);
  modal('升级 Agora',
    div('row releaseInfo', tag('本机 ' + state.version), tag('Remote ' + (release?.version || '未知')),
      release?.web && tag('网页 ' + release.web.slice(0, 7))),
    choices,
    summary,
    !config.enabled && p(config.problem || '如需完整升级或远端部署，请先在本机配置 deploy.json。', 'muted'),
    div('actions', button('取消', closeModal, 'secondary'), start));
}
$('upgrade').onclick = () => upgradePanel();

function setTheme(value) {
  try { if (value === 'system') localStorage.removeItem(themeKey); else localStorage.setItem(themeKey, value); } catch { /* storage off: the choice lasts until the page closes */ }
  applyTheme(value);
}
$('myDevices').onclick = () => showDevices();
async function showDevices(back) {
  if (!account) return;
  const { scope, username } = account;
  const current = () => active && scope === loginScope;
  const call = async (path, body) => {
    const response = body ? await post(path, { ...body, scope }) :
      await fetch('/api/' + path, { cache: 'no-store', headers: { 'X-Agora-Scope': scope } });
    if (!current()) throw Error();
    if (!response.ok) throw Error(response.status === 410 ? '配对码无效或已过期，请在本机重新发起'
      : response.status === 429 ? '尝试过多，请稍后再试' : '操作未完成，请重新打开「我的设备」');
    const result = response.status === 204 ? {} : await response.json();
    if (!current()) throw Error();
    return result;
  };
  const failed = error => { if (current()) notify(error.message || '请检查连接后重试', true); };
  const step = openedPages;
  const { devices } = await call('devices').catch(error => { failed(error); return {}; });
  if (!devices || step !== openedPages || !current() || (back && !$('modal').open)) return;
  const input = Object.assign(el('input'), { placeholder: 'XXXX-XXXX', maxLength: 10, autocomplete: 'off', spellcheck: false });
  const review = async () => {
    const code = input.value.replace(/[-\s]/g, '').toUpperCase();
    if (code.length !== 8) return notify('请输入电脑上显示的 8 位配对码', true);
    try {
      const result = await call('pair/review', { code });
      if (!input.isConnected || !$('modal').open) return;
      const decide = async approve => {
        try {
          await call('pair/approve', { code, request: result.request, approve });
          closeModal();
          notify(approve ? '请回到电脑确认账号，再开启分享' : '已拒绝本次配对');
        } catch (error) { failed(error); }
      };
      openPage({ title: '确认配对', back: () => showDevices(back), body: [
        stack(result.name, '配对码 ' + code.slice(0, 4) + '-' + code.slice(4)),
        p('将这台电脑绑定至 ' + username + '。请核对电脑上的配对码，只批准本人刚刚发起的请求。'),
        p('配对后还需在本机单独开启分享。网页可读取已分享的会话并提交任务。', 'muted'),
        div('actions', button('拒绝', () => decide(false), 'secondary'), button('批准配对', () => decide(true), 'primary')),
      ] });
    } catch (error) { failed(error); }
  };
  input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); void review(); } };
  const revoke = device => confirmAction('撤销设备', '将断开 ' + device.name + ' 的所有分享。已提交的本机任务继续执行。', async () => {
    try {
      await call('devices/revoke', { id: device.id });
      await showDevices(back);
    } catch (error) { failed(error); }
  }, '撤销设备', true);
  openPage({ title: '我的设备 · ' + username, back, body: [
    p('在电脑的 Remote 面板按 P，或执行 agora remote pair，然后输入配对码。'),
    field('配对码', input), div('actions', button('核对设备', review, 'primary')),
    el('h3', '', '已配对的电脑'),
    devices.length ? null : p('尚未配对电脑', 'muted'),
    ...devices.map(d => div('setting', stack(d.name, d.id.slice(0, 8) + ' · 最近连接 ' + new Date(d.seen).toLocaleString('zh-CN')),
      button('撤销', () => revoke(d), 'secondary danger'))),
  ] });
}

// A newly issued token stays in this dialog only. It is not a chat draft,
// a workspace command or part of the state restored after a reload.
onModalClosed(() => {
  if ($('modal').classList.contains('agentSecret')) $('modalBody').replaceChildren();
});
async function showAgentAccess() {
  const scope = loginScope, share = host;
  if (!account || !share) return;
  let page = openedPages;
  const current = () => active && scope === loginScope && share === host && page === openedPages && $('modal').open;
  const target = $('sessions').selectedOptions[0]?.textContent ?? workspaces.get(share);
  const date = at => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const failed = () => { if (current()) notify('操作未完成，请检查连接并重新打开「外部 Agent」。', true); };
  let grants;
  try {
    const res = await fetch('/api/grants', { cache: 'no-store', headers: { 'X-Agora-Scope': scope } });
    if (!res.ok) throw Error();
    ({ grants } = await res.json());
  } catch { return failed(); }
  if (!current()) return;
  const name = Object.assign(el('input'), { maxLength: 48, placeholder: '例如，项目助手', autocomplete: 'off' });
  const rights = select([['只读', 'read'], ['读取并发送消息', 'write']], 'read');
  const hours = select([['1 小时', '1'], ['8 小时', '8']], '1');
  const copy = (label, value) => button(label, async () => {
    try { await navigator.clipboard.writeText(value); notify('已复制'); }
    catch { notify('请手动选择并复制', true); }
  }, 'secondary', 'copy');
  const revoke = g => confirmAction('撤销访问', '立即停用「' + g.name + '」的令牌。已经提交的任务会继续运行。', async () => {
    try {
      const res = await post('grants/revoke', { scope, id: g.id });
      if (!res.ok && res.status !== 404) throw Error();
      if (current()) await showAgentAccess();
    } catch { failed(); }
  }, '撤销', true);
  const create = button('创建令牌', () => {
    const write = rights.value === 'write';
    if (!name.value.trim()) return name.focus();
    const body = { scope, share, name: name.value.trim(), write, hours: Number(hours.value) };
    const issue = async () => {
      if (!current() || create.disabled) return;
      create.disabled = true;
      try {
        const res = await post('grants/create', body);
        if (!res.ok) {
          if (current()) notify(res.status === 429 ? '请撤销不用的令牌或稍后再试' : '创建失败，请检查名称和本机分享状态', true);
          return;
        }
        const g = await res.json();
        if (!current()) {
          await post('grants/revoke', { scope, id: g.id });
          return;
        }
        const url = location.origin + '/mcp';
        openPage({ title: '令牌已创建', cls: 'agentAccess agentSecret', back: showAgentAccess, body: [
          stack(g.name, target + ' · ' + (write ? '可发送消息' : '只读') + ' · ' + date(g.expires) + ' 到期'),
          p('令牌只显示这一次。请存入客户端的密钥设置，不要发到对话里。'),
          el('code', 'grantValue', g.token), div('actions', copy('复制令牌', g.token)),
          el('h3', '', 'MCP · Streamable HTTP'), el('code', 'grantValue', url),
          p('选择 Bearer 认证。使用 REST 时，先用同一令牌访问 GET /api/sessions。', 'muted'),
          div('actions', copy('复制 MCP 地址', url), button('完成', showAgentAccess, 'primary')),
        ] });
      } catch { failed(); }
      finally { create.disabled = false; }
    };
    if (write) confirmAction('允许发送消息', [
      '「' + body.name + '」将能向 ' + target + ' 的成员发消息。',
      '消息可能触发本机任务、修改文件或消耗模型额度。仅授权你信任的客户端。',
    ], issue, '允许并创建', true);
    else void issue();
  }, 'primary');
  create.disabled = true;
  name.oninput = () => { create.disabled = !name.value.trim(); };
  const supported = externalShares.has(share);
  openPage({ title: '外部 Agent', cls: 'agentAccess', back: settingsPage, body: [
    el('b', '', target),
    supported ? p('令牌仅适用于这次分享，可读取成员、任务和对话。退出本次登录、分享断开或中继重启后失效。', 'muted')
      : p('请更新本机 Agora 并重新开启分享，再创建 MCP 或 API 令牌。'),
    ...(supported ? [field('客户端名称', name), div('grantOptions', field('权限', rights), field('最长有效期', hours)),
      div('actions', create)] : []),
    el('h3', '', '此账号的有效令牌'),
    !grants.length && p('暂无有效令牌', 'muted'),
    ...grants.map(g => div('setting', stack(g.name + ' · ' + (g.write ? '可发送消息' : '只读'),
      g.device + ' · ' + g.workspace + ' · ' + g.id.slice(0, 8) + ' · ' + date(g.expires) + ' 到期 · ' +
      (g.used ? '最近使用 ' + date(g.used) : '尚未使用')), button('撤销', () => revoke(g), 'secondary danger'))),
  ] });
  page = openedPages;
}

// Reset is deliberately excluded from transmit(), outbox replay and the slash-command parser.
// This browser only gets a short-lived confirmation for the current share.
let resetRequest, resetReceipt;
function resetWorkspacePage() {
  if (!state?.canReset || !host) return notify('当前会话不支持重置，请更新本机 Agora。', true);
  const selected = host, workspace = workspaces.get(host);
  const modes = segmented('重置范围', [['仅清空历史', 'history'], ['重置配置和历史', 'all']], 'history');
  const details = attrs(div('resetPreview'), { 'aria-live': 'polite' });
  const input = Object.assign(el('input'), { autocomplete: 'off', autocapitalize: 'off', spellcheck: false, placeholder: '输入完整工作区 ID' });
  const identity = el('code', 'resetIdentity', workspace);
  const submit = button('备份并重置', apply, 'primary risky');
  const cancel = button('取消', closeModal, 'secondary');
  const retry = button('重新预览', inspect, 'secondary');
  const typed = field('输入上方工作区 ID 确认', input);
  const hint = p('', 'muted');
  let ticket, submitting = false;
  const live = () => host === selected && $('modal').open && details.isConnected;
  function fail(message) {
    ticket = undefined;
    submitting = false;
    details.replaceChildren(p(message, 'danger'));
    modes.disabled = false;
    input.disabled = false;
    submit.textContent = '备份并重置';
    retry.hidden = false;
    typed.hidden = submit.hidden = true;
    cancel.disabled = false;
  }
  function ask(payload, done) {
    const id = crypto.randomUUID();
    const committing = payload.step === 'apply';
    if (!live() || !state?.canReset || state.offline || !send(committing ? 'action' : 'history', { id, reset: payload })) {
      return fail('当前连接不可用，请重新连接后再预览。');
    }
    resetRequest = { id, done: (reply) => {
      resetRequest = undefined;
      if (!live() && !committing) return;
      if (!reply?.ok || reply.reset?.workspace !== workspace) {
        if (live()) fail(reply?.message || (committing ? '暂未收到结果。请先核对本机工作区和备份，操作不会自动重发。' : '预览已过期，请重试。'));
        return;
      }
      done(reply.reset);
    }};
    setTimeout(() => { if (resetRequest?.id === id) resetRequest.done(); }, committing ? 120000 : 15000);
  }
  function inspect() {
    if (submitting) return;
    const keepConfig = modes.value === 'history';
    ticket = undefined;
    input.value = '';
    input.disabled = false;
    submit.disabled = true;
    submit.hidden = retry.hidden = typed.hidden = true;
    hint.textContent = keepConfig ? '保留配置和模型设置。' : '只留 Chief，配置和模型恢复默认设置。';
    details.replaceChildren(div('row', spinner(), '正在预览影响范围…'));
    ask({ step: 'preview', keepConfig }, (plan) => {
      if (plan.keepConfig !== keepConfig) return fail('重置范围已变化，请重新预览。');
      const s = plan.stats;
      const counts = div('resetCounts',
        stack(s.waves, '目标'), stack(s.tasks, '任务'), stack(s.messages, '消息'), stack(s.members + ' → ' + plan.members, '成员'));
      details.replaceChildren(counts,
        p('先备份约 ' + (plan.estimatedBytes / 1048576).toFixed(1) + ' MiB。会话、任务和原报告随历史归档。'),
        p('代码和知识正文保留。'),
        p('完成后关闭当前分享。请在本机重新开启分享，恢复备份也需在本机操作。', 'muted'));
      if (plan.blockers.length || !plan.ticket) {
        details.append(p(plan.blockers.join('。') || '当前暂不可重置', 'danger'));
        retry.hidden = false;
        return;
      }
      ticket = plan.ticket;
      typed.hidden = submit.hidden = false;
    });
  }
  function apply() {
    if (!ticket || !live() || input.value !== workspace || submitting) return;
    submitting = true;
    modes.disabled = submit.disabled = cancel.disabled = input.disabled = true;
    submit.textContent = '正在备份并重置…';
    ask({ step: 'apply', workspace, ticket }, ({ backup }) => {
      if (live()) closeModal();
      const message = workspace + ' 已重置，分享已关闭。备份编号 ' + backup;
      resetReceipt = { host: selected, scope: loginScope, message };
      notify(message);
    });
    ticket = undefined;
  }
  input.oninput = () => { submit.disabled = submitting || !ticket || input.value !== workspace; };
  modes.onchange = inspect;
  openPage({ title: '重置工作区', cls: 'resetPage', back: settingsPage, body: [
    identity, modes, hint, details, typed, div('actions', cancel, retry, submit),
  ]});
  inspect();
}

function settingsPage() {
  const theme = segmented('外观', [['跟随系统', 'system', 'screen'], ['浅色', 'light', 'sun'], ['深色', 'dark', 'moon']], savedTheme());
  theme.onchange = () => setTheme(theme.value);
  const alerts = attrs(button('', async () => alerts.setAttribute('aria-checked', String(await toggleAlerts())), 'switch'),
    { role: 'switch', 'aria-checked': String(alertsOn()), 'aria-label': '答复提醒' });
  modal('设置',
    account && pressable('setting', () => showDevices(settingsPage), stack('我的设备', account.username + ' · 配对电脑或撤销访问'), icon('next')),
    account && host && pressable('setting', showAgentAccess, stack('外部 Agent', '为当前分享创建或撤销 MCP 和 API 令牌'), icon('next')),
    div('setting tall', stack('外观', '只保存在当前浏览器'), theme),
    div('setting', stack('答复提醒', '页面在后台时，成员的新问题会弹出系统提醒，不显示问题内容。关闭页面后不再提醒。'), alerts),
    pressable('setting', () => showLogins(settingsPage), stack('登录记录', '谁在什么时候、从哪里登录过'), icon('next')),
    state?.canReset && pressable('setting resetEntry', resetWorkspacePage,
      stack('重置工作区', '预览并备份当前会话的工作区，可保留配置'), icon('next')),
    pressable('setting', () => guide(settingsPage), stack('使用帮助', '切换会话、下达任务和键盘操作'), icon('next')),
    state && p('本机 ' + state.version + ' · Remote ' + (release?.version || '未知') + (release?.web ? ' · 网页 ' + release.web.slice(0, 7) : ''), 'muted small'));
}
$('settings').onclick = () => { closePanels(); settingsPage(); };
// Every sign-in and refusal the relay remembers, newest first.
async function showLogins(back) {
  const scope = loginScope;
  let data;
  try {
    const response = await fetch('/api/logins', { cache: 'no-store', headers: { 'X-Agora-Scope': scope } });
    if (!response.ok) throw new Error();
    data = await response.json();
  } catch {
    return notify('无法读取登录记录', true);
  }
  if (!active || scope !== loginScope) return;
  const when = (at) => new Date(at).toLocaleString('zh-CN', { hour12: false });
  const rows = (data.logins ?? []).map((l) => div('loginRow' + (l.ok ? '' : ' refused'), icon(l.ok ? 'done' : 'alert'),
    stack((l.ok ? '登录成功' : '密码错误' + (l.count > 1 ? ' × ' + l.count : '')) + ' · ' + l.browser, when(l.at) + ' · ' + l.address)));
  openPage({ title: '登录记录', back, body: [
    p(data.current ? '当前会话：' + data.current.browser + '，' + when(data.current.at) + ' 登录' : '当前会话在开始记录之前登录'),
    ...(rows.length ? rows : [p('还没有记录', 'muted')]),
    p('登录和密码错误各保留最近 50 次，同一网络 10 分钟内的密码错误合并为一条。看到不认识的登录，请在本机关闭分享并更换密码。', 'muted small')] });
}
function guide(back) {
  const key = (...keys) => el('span', 'keys', ...keys.map((k) => el('kbd', '', k)));
  const topic = (image, title, text) => div('topic', icon(image), div('', el('h3', '', title), p(text)));
  openPage({ title: '使用帮助', back: typeof back === 'function' ? back : undefined, body: [
    topic('screen', '连接', '在本地 TUI 中点击 Remote，再选择「开启分享」。每个 TUI 只分享它所在的工作区。关闭分享或退出 TUI 后，浏览器会断开连接，后台任务继续。'),
    topic('chat', '对话', '直接输入发给当前成员，@ 可以指定其他人，/ 查看命令。执行中发送会补充到当前轮，成员的问题用「回答问题」答复。'),
    topic('tasks', '任务', '按目标与状态筛选，点开可查看进展、交付和相关任务。团队页设置成员的型号，资源页查看并发、共享资源与用量。'),
    topic('folder', '文件', '只读浏览当前工作区，点文件名预览，点下载图标保存原件或文件夹 ZIP。任务详情中的「任务产物」可直达相关文件。下载时请保持连接。'),
    topic('layers', '切换会话', '桌面端在左上角切换，手机上点右上角打开概览后切换。断线时画面会保留，恢复后自动同步。'),
    // A phone has none of these keys.
    !mobile.matches && el('h3', '', '键盘'),
    !mobile.matches && el('dl', 'shortcutList', ...[['搜索命令、成员或任务', key(apple ? '⌘' : 'Ctrl', 'K')], ['发送', key('Enter')], ['换行', key('Shift', 'Enter')], ['关闭弹窗或列表', key('Esc')]]
      .map(([label, keys]) => div('fact', el('dt', '', label), el('dd', '', keys)))),
    p('手机回车换行，点发送按钮提交。页面上的操作会直接影响本地任务，使用结束后请退出登录。', 'muted small'),
  ] });
}
$('guide').onclick = () => { closePanels(); guide(); };

// Older messages of the member, page by page. A page may hold none of them: then the one before it is read at once.
let past;
function openHistory() {
  past = { entries: [], scanned: 0, reading: true };
  openPage({ title: '历史记录 · ' + name(agent), cls: 'sheet', body: historyRows() });
  past.page = openedPages;
  readHistory();
}
function readHistory() {
  const page = past, id = page.id = crypto.randomUUID();
  page.reading = send('history', { id, before: page.before });
  paintHistory();
  setTimeout(() => {
    if (past !== page || page.id !== id || !page.reading || page.page !== openedPages || !$('modal').open) return;
    page.reading = false;
    paintHistory();
  }, 12000);
}
function historyRows() {
  const { entries, reading, before } = past;
  return present([
    keyed('older', reading ? div('waitRow', spinner(), '正在读取更早的对话') : before === 0 ? p('已经到达开头', 'noMatch')
      : button(entries.length ? '更早记录' : '继续往前查找', () => { past.scanned = 0; readHistory(); }, 'secondary wide', 'clock')),
    ...entries,
    !entries.length && !reading && keyed('none', p('这段时间没有该成员的对话。', 'noMatch')),
  ]);
}
function paintHistory() {
  const box = $('modalBody'), end = box.scrollHeight - box.scrollTop, first = !past.shown;
  show(box, historyRows());
  // Reading on upwards, the messages in sight stay where they are.
  if (past.entries.length) past.shown = true;
  box.scrollTop = box.scrollHeight - (first ? 0 : end);
}
function takeHistory(b) {
  if (!past || b.id !== past.id || past.page !== openedPages || !$('modal').open) return;
  const dividers = new Set(b.dividers);
  past.entries.unshift(...b.entries.map((entry, i) => {
    const [mark = ''] = /^#\d+  /.exec(entry) ?? [], line = entry.slice(mark.length), own = ownWords(line);
    return keyed(entry, div('historyItem' + (own === undefined ? '' : ' mine') + (dividers.has(i) ? ' continuation' : ''),
      el('small', 'muted', mark.trim()), markdown(own ?? line, own === undefined), messageStamp(b.timestamps?.[i])));
  }));
  past.before = b.before;
  past.reading = false;
  if (!b.entries.length && b.before && ++past.scanned < 12) return readHistory();
  paintHistory();
}

for (const t of document.querySelectorAll('[data-tab]')) t.onclick = () => setTab(t.dataset.tab);
const QUICK_ACTIONS = { profiles, palette, history: openHistory, changes: () => showChanges() };
for (const b of document.querySelectorAll('[data-action]')) {
  b.onclick = () => {
    closePanels();
    (QUICK_ACTIONS[b.dataset.action] || (() => compose(b.dataset.action)))();
  };
}
fetch('/api/session').then((r) => (r.ok ? connect() : signIn())).catch(signIn);
