import { lexer } from './marked.js';
import { createMarkdown } from './markdown.js';

const markdown = createMarkdown(lexer, el);
const $ = (id) => document.getElementById(id);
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
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24',
    'aria-hidden': 'true',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'stroke-width': '1.7',
  }))
    svg.setAttribute(key, value);
  const path = document.createElementNS(svg.namespaceURI, 'path');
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
function button(label, action, cls = '', image) {
  const node = el('button', cls, image && icon(image), label);
  node.type = 'button';
  node.onclick = action;
  return node;
}
const gap = () => el('span', 'spacer');
let noticeTimer;
function notify(text, failure = false) {
  $('notice').textContent = text;
  $('notice').className = failure ? 'danger' : '';
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    $('notice').hidden = true;
  }, 4000);
}
function modal(title, ...body) {
  $('modalTitle').textContent = title;
  $('modalBody').replaceChildren(...body);
  if (!$('modal').open) $('modal').showModal();
}
const closeModal = () => $('modal').close();
$('dismiss').onclick = closeModal;

// Project latitude rings onto a tilted sphere. Stop animation after sign-in.
const canvas = $('orb'),
  ctx = canvas.getContext('2d');
let animation,
  tilt = 0,
  lastDraw = 0;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
function resize() {
  const scale = Math.min(2, devicePixelRatio);
  canvas.width = canvas.clientWidth * scale;
  canvas.height = canvas.clientHeight * scale;
  lastDraw = 0;
  if (reduced.matches) draw(0);
}
function draw(time) {
  if ($('entry').hidden) return;
  if (!reduced.matches) animation = requestAnimationFrame(draw);
  if (time && time - lastDraw < 42) return;
  lastDraw = time;
  const w = canvas.width,
    h = canvas.height,
    mobile = innerWidth <= 760;
  const radius = Math.min(w * 0.288, h * (mobile ? 0.33 : 0.265));
  if (radius < 1) return;
  ctx.resetTransform();
  ctx.clearRect(0, 0, w, h);
  ctx.translate(w * (mobile ? 0.64 : 0.5), h * (mobile ? 0.57 : 0.495));
  ctx.scale(radius, radius);
  const phi = time * 0.00013 + tilt;
  const colors = ['#73f5df', '#81acff', '#b59bff'];
  const glow = ctx.createRadialGradient(-0.42, -0.61, 0, 0, 0, 1.36);
  glow.addColorStop(0, '#47d9d320');
  glow.addColorStop(0.68, '#5a65fa18');
  glow.addColorStop(1, '#26346200');
  ctx.fillStyle = glow;
  ctx.fillRect(-2, -2, 4, 4);
  function circle(x, y, r, c) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 230; i++) {
    const x = 2.5 * Math.sin(i * 57.43),
      y = 2.4 * Math.sin(i * 282.97);
    if (x * x + y * y > 1.2) circle(x, y, i % 9 ? 0.002 : 0.004, '#a7bdff66');
  }
  for (let j = 0; j < 3; j++) {
    ctx.beginPath();
    ctx.ellipse(0, 0, 1.51 + j * 0.048, 0.65 + j * 0.08, -0.44 + j * 1.04, 0, Math.PI * 2);
    ctx.lineWidth = 0.004;
    ctx.strokeStyle = colors[j] + '48';
    ctx.stroke();
  }
  ctx.rotate(0.36);
  const gradient = ctx.createLinearGradient(-0.8, -0.8, 0.9, 0.8);
  gradient.addColorStop(0, colors[0]);
  gradient.addColorStop(0.48, '#59cbfd');
  gradient.addColorStop(1, colors[2]);
  for (let i = -42; i <= 42; i++) {
    const a = (i * Math.PI) / 86,
      r = Math.cos(a),
      y = Math.sin(a);
    const count = Math.round(152 * r);
    for (let j = 0; j < count; j++) {
      const b = (j * 2 * Math.PI) / count + phi + 0.32 * Math.sin(y * 6 - phi);
      const wave = 1 + 0.032 * Math.sin(a * 13 + 3 * b + phi) * Math.cos(a * 4);
      const x = r * Math.sin(b) * wave,
        z = r * Math.cos(b) * wave;
      ctx.globalAlpha = 0.12 + 0.82 * Math.max(0, z) + 0.3 * Math.pow(1 - Math.abs(z), 4);
      circle(x, 0.946 * y - 0.325 * z, 0.0048 + 0.0028 * Math.cos(a * 12 + 2 * b) + 0.001 * z, gradient);
    }
  }
  ctx.globalAlpha = 1;
  ctx.rotate(-0.36);
  for (let i = 0; i < 3; i++) {
    ctx.save();
    ctx.rotate(i * 1.04 - 0.44);
    const b = phi * 0.66 + i * 1.9 + 0.17;
    const x = (1.51 + i * 0.048) * Math.cos(b),
      y = (0.65 + i * 0.08) * Math.sin(b);
    ctx.shadowColor = colors[i];
    ctx.shadowBlur = 26;
    circle(x, y, 0.028, colors[i]);
    circle(x, y, 0.011, '#fff');
    ctx.shadowBlur = 0;
    ctx.strokeStyle = colors[i] + '80';
    ctx.beginPath();
    ctx.arc(x, y, 0.056, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}
window.addEventListener('resize', resize);
canvas.onpointermove = (e) => {
  if (!reduced.matches) tilt = (e.offsetX / canvas.clientWidth) * 0.5;
};
$('reveal').onclick = () => {
  const hide = $('password').type === 'text';
  $('password').type = hide ? 'password' : 'text';
  $('reveal').setAttribute('aria-label', hide ? '显示密码' : '隐藏密码');
};
const post = (route, body) =>
  fetch('/api/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
let socket,
  active = false,
  reconnect,
  host,
  state,
  agent,
  tab = 'chat',
  preview = false,
  older,
  awaiting = new Map();
function signIn() {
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
$('auth').onsubmit = async (e) => {
  e.preventDefault();
  $('login').disabled = true;
  $('error').textContent = '';
  try {
    const result = await post('login', { username: $('username').value.trim(), password: $('password').value });
    $('password').value = '';
    if (result.ok) connect();
    else $('error').textContent = result.status === 429 ? '尝试次数过多，请稍后再试' : '用户名或密码不正确';
  } catch {
    $('error').textContent = '连接失败，请稍后再试';
  } finally {
    $('login').disabled = false;
  }
};
$('logout').onclick = async () => {
  try {
    if (!(await post('logout', {})).ok) throw new Error();
    $('username').value = '';
    signIn();
  } catch {
    notify('退出失败，请检查网络后重试', true);
  }
};

const labels = {
  pending: '排队中',
  ready: '待执行',
  running: '执行中',
  waiting_dependency: '等待依赖',
  awaiting_human: '等答复',
  awaiting_review: '待验收',
  paused: '已暂停',
  needs_reconciliation: '待核对',
  succeeded: '已完成',
  failed: '失败',
  timed_out: '已超时',
  budget_exhausted: '预算耗尽',
  cancelled: '已取消',
  superseded_by_quorum: '已收束',
};
const statusTone = (s) => (s === 'failed' ? 'danger' : ['succeeded', 'running'].includes(s) ? 'good' : 'warn');
const roleName = { chief: 'Chief', pm: 'PM', worker: 'Worker', codex: 'Codex', gemini: 'Gemini' };
const name = (id) => (id === 'chief' ? 'Chief' : id);
const modelFor = (id) => state.models?.find((m) => m.agentId === id);
const modelName = (m) =>
  m.model
    .replace(
      /^gemini-4-(neon|carbon|hydrogen)-(low|medium|high|xhigh|max)$/,
      (_, family) => 'Gemini 4 ' + family[0].toUpperCase() + family.slice(1),
    )
    .replace(/^gpt-6\.2-sol$/, 'GPT-6.2 Sol');
const modelLabel = (m) =>
  m?.model ? [modelName(m), m.effort, m.pending && '下轮生效'].filter(Boolean).join(' · ') : '尚未载入';
const nodeFor = (id) => state.orgNodes.find((m) => m.agentId === id);
const statusText = (n) => (!n.active ? '停用' : n.running ? '执行中' : n.resident ? '空闲' : '休眠');
let receiver, oldContent, oldRoster, oldRequest, oldSummary, oldIdentity;
let handoff = false;
let dismissedUpgrade;
function reset() {
  handoff = false;
  $('upgrade').hidden = $('upgradeProgress').hidden = true;
  $('upgradeAfter').checked = false;
  host = state = agent = older = receiver = undefined;
  oldContent = oldRoster = oldRequest = oldSummary = oldIdentity = undefined;
  awaiting.clear();
  preview = false;
  tab = 'chat';
  closeModal();
  closePanels();
  for (const key of [
    'content',
    'roster',
    'summary',
    'recent',
    'identity',
    'mobileMember',
    'context',
    'request',
    'pending',
    'modalBody',
  ])
    $(key).replaceChildren();
  $('draft').value = '';
  $('mode').value = 'auto';
  $('query').value = '';
  $('notice').hidden = true;
  $('notice').textContent = '';
  $('layout').hidden = true;
  $('waiting').hidden = false;
  layoutControls();
}
function net(text, offline) {
  $('connection').textContent = text;
  $('network').classList.toggle('wait', offline);
}
function connect() {
  active = true;
  $('entry').hidden = true;
  $('workspace').hidden = false;
  cancelAnimationFrame(animation);
  net('连接中', true);
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ui');
  socket = ws;
  ws.onmessage = (e) => {
    if (ws !== socket || !active) return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'sessions') {
      $('sessions').replaceChildren(
        ...msg.list.map(
          (s) =>
            new Option(
              s.workspace +
                '  ·  ' +
                new Date(s.since).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
              s.id,
            ),
        ),
      );
      net('已连接', false);
      $('waitingTitle').textContent = '等待本机连接';
      if (!msg.list.length) {
        $('sessions').append(new Option('暂无在线会话', ''));
        reset();
        return;
      }
      if (!msg.list.some((s) => s.id === host)) selectSession(msg.list[0].id);
      else $('sessions').value = host;
      const selected = msg.list.find((s) => s.id === host);
      if (selected?.restarting) {
        handoff = true;
        closeModal();
        awaiting.clear();
        renderUpgrade();
      }
      return;
    }
    if (!msg.host || msg.host !== host) return;
    const b = msg.body;
    if (msg.type === 'state') {
      if (!b.orgNodes.length) return;
      if (agent && b.agent !== agent && b.orgNodes.some((n) => n.agentId === agent)) return;
      state = b;
      handoff = false;
      agent = b.agent;
      renderUpgrade();
      $('layout').hidden = false;
      $('waiting').hidden = true;
      layoutControls();
      render();
    }
    if (msg.type === 'result') {
      const request = awaiting.get(b.id);
      if (request?.[0] === 'setup' && b.ok) preview = request.includes('--dry-run');
      awaiting.delete(b.id);
      refreshComposer();
      notify(b.message, !b.ok);
    }
    if (msg.type === 'history' && b.agent === agent) {
      older = b.before;
      modal(
        '历史记录 · ' + name(agent),
        ...(b.entries.length ? b.entries.map((entry) => {
          const seq = entry.match(/^#\d+  /)?.[0] || '';
          return div('historyItem', el('small', 'muted', seq.trim()), markdown(entry.slice(seq.length)));
        }) : [el('p', '', '这一页没有该成员的对话')]),
        older ? button('更早记录', historyPage, 'secondary', 'clock') : el('p', '', '已经到达开头'),
      );
    }
  };
  ws.onclose = async (e) => {
    if (socket !== ws || !active) return;
    reset();
    $('sessions').replaceChildren();
    net('重新连接中', true);
    $('waitingTitle').textContent = '正在重新连接';
    if (e.code === 4001) {
      signIn();
      return;
    }
    try {
      if ((await fetch('/api/session')).status === 401) {
        signIn();
        return;
      }
    } catch {}
    if (active) reconnect = setTimeout(connect, 3000);
  };
}
function send(type, body) {
  if (handoff && type !== 'watch') {
    notify('正在重启，操作未发送', true);
    return false;
  }
  if (!host || socket?.readyState !== WebSocket.OPEN) {
    notify('连接中断，操作未发送', true);
    return false;
  }
  socket.send(JSON.stringify({ type, host, body }));
  return true;
}
function selectSession(id) {
  reset();
  host = id;
  $('sessions').value = id;
  send('watch', {});
}
$('sessions').onchange = (e) => selectSession(e.target.value);
function selectAgent(id, destination = 'chat') {
  if (!nodeFor(id)) return;
  closePanels();
  closeModal();
  if (agent !== id) {
    older = undefined;
    if (!$('draft').value) receiver = null;
    agent = id;
    oldContent = undefined;
    $('content').replaceChildren(div('muted', '正在加载对话…'));
    send('watch', { agent });
  }
  tab = destination;
  if (state.agent === agent) render();
  else renderRoster();
}
function action(args, target = agent, approval) {
  const id = crypto.randomUUID();
  const body = { id, args, agent: target, ...approval };
  if (new Blob([JSON.stringify(body)]).size > 31200) {
    notify('内容过长，请分段发送', true);
    return false;
  }
  if (!send('action', body)) return false;
  awaiting.set(id, args);
  refreshComposer();
  return true;
}
const historyPage = () => send('history', { id: crypto.randomUUID(), before: older });
function confirmAction(title, description, callback, label = '确认执行') {
  modal(
    title,
    el('p', '', description),
    div(
      'actions',
      gap(),
      button('取消', closeModal, 'secondary'),
      button(
        label,
        () => {
          closeModal();
          callback();
        },
        'primary',
      ),
    ),
  );
}
const mobile = matchMedia('(max-width:760px)');
const overlay = matchMedia('(max-width:1100px)');
function panelState() {
  const list = $('layout').classList;
  $('menu').setAttribute('aria-expanded', String(list.contains('showLeft')));
  $('details').setAttribute('aria-expanded', String(
    overlay.matches ? list.contains('showRight') : !list.contains('hideRight'),
  ));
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
for (const media of [mobile, overlay]) media.addEventListener('change', () => {
  closePanels();
  layoutControls();
});
$('mask').onclick = closePanels;
$('menu').onclick = () => {
  $('layout').classList.toggle('showLeft');
  panelState();
};
function toggleRight() {
  const opened = $('layout').classList.toggle(overlay.matches ? 'showRight' : 'hideRight');
  panelState();
  if (overlay.matches) {
    if (opened) $('right').scrollTop = 0;
    $(opened ? 'closeRight' : 'details').focus();
  }
}
$('details').onclick = $('closeRight').onclick = toggleRight;
$('query').oninput = () => renderRoster();
for (const t of document.querySelectorAll('[data-tab]'))
  t.onclick = () => {
    tab = t.dataset.tab;
    render();
  };
function avatar(n) {
  return div(
    'avatar ' + n.role,
    icon(n.role),
    el('span', 'presence ' + (n.running ? '' : n.resident ? 'idle' : 'sleep')),
  );
}
function renderRoster() {
  const query = $('query').value.trim().toLowerCase();
  const list = state.orgNodes.filter((n) =>
    (n.agentId + ' ' + modelLabel(modelFor(n.agentId))).toLowerCase().includes(query),
  );
  const key = JSON.stringify([agent, list, state.models]);
  if (key === oldRoster) return;
  oldRoster = key;
  $('teamSize').textContent = state.orgNodes.length;
  const rows = [];
  let project;
  for (const n of list) {
    if (n.projectId && project !== n.projectId) {
      project = n.projectId;
      rows.push(div('group', icon('folder'), project));
    }
    const m = modelFor(n.agentId);
    const node = button(
      '',
      () => selectAgent(n.agentId, tab === 'models' ? 'models' : 'chat'),
      'person' + (agent === n.agentId ? ' active' : ''),
    );
    node.title = name(n.agentId) + ' · ' + statusText(n) + ' · ' + modelLabel(m);
    node.append(avatar(n), div('stack', el('b', '', name(n.agentId)), el('small', '', modelLabel(m))));
    rows.push(node);
  }
  $('roster').replaceChildren(...(rows.length ? rows : [div('muted', '没有匹配的成员')]));
}
function taskCard(task) {
  const showMember = () => selectAgent(task.assignee);
  const actions = div('actions', button('查看执行人', showMember));
  const commands = (title, verb) =>
    button(title, () => confirmAction(title, task.title, () => action(['task', verb, task.taskId])));
  if (task.status === 'paused') actions.append(commands('恢复', 'resume'));
  if (
    ['running', 'awaiting_human', 'ready', 'pending', 'waiting_dependency', 'awaiting_review'].includes(
      task.status,
    )
  ) {
    actions.append(commands('暂停', 'pause'), commands('取消任务', 'cancel'));
  }
  actions.append(
    button('继续目标', () =>
      confirmAction('继续执行', task.waveId, () => action(['run', '--wave', task.waveId], 'chief')),
    ),
  );
  return div(
    'tile',
    div('cardHead', el('span', 'tag ' + statusTone(task.status), labels[task.status]), el('b', '', task.title)),
    el('p', '', task.assignee + '  →  ' + task.acceptor),
    task.readOnly && el('span', 'tag', '只读任务'),
    task.worktree && el('p', '', task.worktree.id + ' · ' + {
      preparing: '准备依赖', writing: '独立副本', approved: '待合并', verifying: '验证合并版本',
    }[task.worktree.phase]),
    task.worktree?.issue && el('p', 'warn', task.worktree.issue),
    el('p', '', '验收要求  ' + (task.acceptanceCriteria || '未指定')),
    el('small', '', task.taskId + ' · ' + task.waveId),
    actions,
  );
}
function renderSummary() {
  const s = state.scheduler,
    tasks = state.tasks || [];
  const key = JSON.stringify([s, tasks]);
  if (oldSummary === key) return;
  oldSummary = key;
  const activeCount = s.chief.active + s.pm.active + s.worker.active;
  const load = ['chief', 'pm', 'worker'].map((pool) => {
    const { active, limit } = s[pool];
    return div(
      'activity',
      div('row', roleName[pool], gap(), el('b', '', active + ' / ' + limit)),
      div('slots', ...Array.from({ length: Math.min(limit, 32) }, (_, i) => el('span', i < active ? 'on' : ''))),
    );
  });
  $('summary').replaceChildren(
    div(
      'row',
      el('h2', '', String(activeCount), el('small', '', '轮执行中')),
      gap(),
      el(
        'span',
        'tag ' + (s.pendingApprovals ? 'warn' : 'good'),
        s.pendingApprovals ? s.pendingApprovals + ' 待审批' : '已连接',
      ),
    ),
    ...load,
  );
  $('recent').replaceChildren(
    ...(tasks.length
      ? tasks
          .slice(-5)
          .reverse()
          .map((t) =>
            button(
              div(
                'stack',
                el('b', '', t.title),
                el('small', statusTone(t.status), labels[t.status] + ' · ' + t.assignee),
              ),
              () => modal('任务详情', taskCard(t)),
              '',
              'layers',
            ),
          )
      : [el('p', '', '新任务将在这里显示。')]),
  );
}

function modelForm(id, profile = false) {
  const current = profile ? state.profiles[id] : modelFor(id);
  const engine = profile && ['codex', 'gemini'].includes(id);
  const adapter = el('select', '', new Option('Gemini · AGY', 'agy-acp'), new Option('Codex', 'codex-app-server'));
  adapter.value = current.adapter ?? current.engineKind;
  adapter.disabled = engine;
  const model = el('input');
  model.value = current.model || '';
  model.maxLength = 140;
  const effort = el('select');
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) effort.append(new Option(level, level));
  effort.value = current.effort || 'high';
  const inherit = () => {
    const base = state.profiles?.[adapter.value === 'agy-acp' ? 'gemini' : 'codex'];
    if (base) {
      model.value = base.model;
      effort.value = base.effort;
    }
  };
  adapter.onchange = inherit;
  effort.onchange = () => {
    if (adapter.value === 'agy-acp' && /^gemini-4-(neon|hydrogen|carbon)-/.test(model.value)) {
      model.value = model.value.replace(/-(xhigh|max|high|medium|low)$/, '-' + effort.value);
    }
  };
  const save = (shouldInherit) => {
    const value = model.value.trim();
    if (!shouldInherit && (!value || /\s/.test(value) || value.startsWith('--'))) {
      model.focus();
      return;
    }
    const args = ['model', profile ? 'default' : 'set', id];
    if (!engine) args.push(adapter.value);
    if (!shouldInherit) args.push(value, '--effort', effort.value);
    if (action(args, profile ? 'chief' : id)) closeModal();
  };
  const bar = div('actions');
  if (profile && !engine) bar.append(button('跟随引擎', () => save(true), 'secondary'));
  if (!profile) {
    bar.append(
      button(
        '跟随预设',
        () => {
          confirmAction('跟随预设', '取消 ' + name(id) + ' 的单独选择，改用工作区模型配置。', () =>
            action(['model', 'inherit', id], id),
          );
        },
        'secondary',
      ),
    );
  }
  bar.append(
    gap(),
    button('取消', closeModal),
    button('保存设置', () => save(false), 'primary'),
  );
  modal(
    (profile ? '编辑预设 · ' : '更换型号 · ') + name(id),
    el('p', '', profile ? '预设会写入工作区配置。成员独立设置优先。' : '保存后对下一轮生效，当前执行不会中断。'),
    el('label', 'field', '引擎', adapter),
    el('label', 'field', '模型 ID', model),
    el('label', 'field', '思考强度', effort),
    bar,
  );
}
function profiles() {
  if (!state.profiles) {
    notify('请在本机更新 Agora 后台服务', true);
    return;
  }
  modal(
    '引擎与角色预设',
    el('p', '', '选择引擎或角色编辑型号和思考强度。'),
    ...Object.entries(state.profiles).map(([key, m]) =>
      button(
        div('stack', el('b', '', roleName[key]), el('small', '', modelLabel(m))),
        () => modelForm(key, true),
        'listBtn',
        icons[key] ? key : 'sliders',
      ),
    ),
  );
}
function modelCard(m) {
  const actions = div(
    'actions',
    button('更换型号', () => modelForm(m.agentId), '', 'sliders'),
  );
  m.fallbacks.forEach((choice, i) =>
    actions.append(
      button('备用 ' + (i + 1) + ' · ' + modelLabel(choice), () => {
        confirmAction('切换备用模型', m.agentId + '\n' + modelLabel(m) + ' → ' + modelLabel(choice), () =>
          action(['model', 'backup', m.agentId, String(i + 1)], m.agentId),
        );
      }),
    ),
  );
  return div(
    'tile',
    div(
      'cardHead',
      el('b', '', name(m.agentId)),
      el('span', 'tag', m.engineKind === 'agy-acp' ? 'Gemini' : 'Codex'),
    ),
    el('p', '', modelLabel(m)),
    m.hold && el('p', 'warn', m.hold.message),
    actions,
  );
}
function requests() {
  const a = state.pendingApprovals[0],
    q = state.pendingUserInputs[0],
    hold = state.models?.find((m) => m.hold);
  const key = JSON.stringify([a, q, hold]);
  if (key === oldRequest) return;
  oldRequest = key;
  const area = $('request');
  area.replaceChildren();
  if (a) {
    const decide = (label, decision, cls) =>
      button(
        label,
        () => {
          confirmAction(
            label + ' · ' + a.approvalId,
            a.summary,
            () => {
              if (!state.pendingApprovals.some((v) => v.approvalId === a.approvalId))
                return notify('该请求已处理', true);
              action([], agent, { approvalId: a.approvalId, decision });
            },
            label,
          );
        },
        cls,
      );
    area.append(
      div(
        'callout',
        el('b', '', '等待审批 · ' + a.targetKind),
        el('p', '', a.summary),
        div(
          'actions',
          (!a.allowOptions || a.allowOptions.includes('allow_once')) && decide('允许一次', 'allow_once', 'good'),
          (!a.allowOptions || a.allowOptions.includes('allow_session')) && decide('本会话允许', 'allow_session', 'warn'),
          decide('拒绝', 'deny', 'danger'),
        ),
      ),
    );
  } else if (q) {
    area.append(
      div(
        'callout',
        el('b', '', '需要你的答复'),
        el('p', '', q.summary),
        button('回答问题', () => {
          const input = el('textarea');
          input.rows = 4;
          input.placeholder = '输入回答，多条问题可填写 JSON';
          modal(
            '回答问题',
            el('p', '', q.summary),
            el('label', 'field', '你的答复', input),
            div(
              'actions',
              gap(),
              button(
                '发送',
                () => {
                  if (input.value.trim() && action(['answer', q.inputId, input.value.trim()])) closeModal();
                },
                'primary',
              ),
            ),
          );
        }),
      ),
    );
  } else if (hold)
    area.append(
      div(
        'callout',
        el('p', '', hold.hold.message),
        button('选择模型', () => selectAgent(hold.agentId, 'models')),
      ),
    );
}
function chat(n) {
  if (!state.lines.length) {
    return [
      div(
        'welcome',
        avatar(n),
        el('h2', '', n.running ? '正在处理…' : agent === 'chief' ? '今天想完成什么？' : name(agent)),
        el(
          'p',
          '',
          n.running
            ? '正在等待输出'
            : agent === 'chief'
              ? '和 Chief 讨论方案，或把任务交给团队。'
              : '给这位成员补充指令，或查看当前使用的模型。',
        ),
        div(
          'choices',
          button(
            agent === 'chief' ? '开始对话' : '发消息',
            () => compose(agent === 'chief' ? 'auto' : 'message'),
            '',
            'chat',
          ),
          button('新建任务', () => compose('run'), '', 'play'),
          button(
            '查看模型',
            () => {
              tab = 'models';
              render();
            },
            '',
            'sliders',
          ),
        ),
      ),
    ];
  }
  const rows = [];
  let block, parts = [];
  function flush() {
    if (block) block.append(markdown(parts.join('\n')));
    block = null;
    parts = [];
  }
  for (const line of state.lines) {
    if (line.startsWith('── turn.')) {
      flush();
      const end = line.match(/turn\.(\w+)/)?.[1];
      rows.push(
        div(
          'event',
          { started: '开始处理', completed: '本轮结束', failed: '本轮失败', cancelled: '已取消' }[end] ||
            '处理结束',
        ),
      );
      continue;
    }
    if (line.startsWith('› ')) {
      flush();
      rows.push(div('message mine', div('bubble', markdown(line.replace(/^› (\[human_override\] )?/, '')))));
      continue;
    }
    if (line.startsWith('[NOTE] ')) {
      flush();
      rows.push(div('message', div('literal', line.slice(7))));
      continue;
    }
    if (!block || line.startsWith('[FINAL')) {
      flush();
      block = div('bubble', el('strong', '', name(agent)));
      rows.push(div('message', avatar(n), block));
    }
    parts.push(line.replace(/^\[FINAL[^\]]*\] /, ''));
  }
  flush();
  if (n.running) rows.push(div('event good', '正在处理…'));
  return rows;
}
function renderUpgrade() {
  const p = state?.upgrade;
  const busy = p && !['failed', 'done'].includes(p.phase);
  const unavailable = handoff || (p && ['switch', 'check', 'rollback'].includes(p.phase));
  $('send').disabled = !!unavailable;
  $('upgrade').hidden = !state?.canUpgrade;
  $('upgrade').textContent = busy || handoff ? '升级中' : '测试并升级';
  $('upgrade').disabled = !!(busy || handoff);
  $('upgrade').title = '当前版本 ' + (state?.version || '');
  const strip = $('upgradeProgress');
  strip.hidden = !handoff && (!p || dismissedUpgrade === p.id);
  if (strip.hidden) return;
  const stageNames = {
    build: '构建',
    test: '测试',
    package: '打包',
    drain: '等待轮次结束',
    switch: '重启',
    check: '验证',
    rollback: '回滚',
    done: '完成',
    failed: '升级未生效',
  };
  const title = handoff ? '重新连接' : stageNames[p.phase];
  const subtitle = handoff ? '正在恢复当前会话和成员，请保持页面打开。' : p.message;
  const version = p?.to && p.to !== p.from ? p.from + ' → ' + p.to : state?.version;
  strip.replaceChildren(
    div(
      'row',
      el('b', p?.phase === 'failed' ? 'warn' : 'good', title),
      el('small', '', version),
      gap(),
      !busy &&
        !handoff &&
        button('关闭', () => {
          dismissedUpgrade = p.id;
          strip.hidden = true;
        }),
    ),
    el('p', '', subtitle),
  );
  if (busy || handoff) {
    const bar = el('progress');
    bar.max = 7;
    if (!handoff && p.phase !== 'rollback') bar.value = Object.keys(stageNames).indexOf(p.phase) + 1;
    strip.append(bar);
  }
}
$('upgrade').onclick = () =>
  confirmAction(
    '测试并升级本机 Agora',
    '将执行本机当前源码的构建和测试。通过后等待同一后台的所有工作区结束当前轮次，重启并续跑。失败时保留或恢复上一版本。',
    () => action(['upgrade']),
    '开始升级',
  );

function render() {
  const n = nodeFor(agent);
  if (!n) return;
  renderRoster();
  renderSummary();
  requests();
  const m = modelFor(agent);
  const identity = JSON.stringify([n, m]);
  if (identity !== oldIdentity) {
    $('identity').replaceChildren(
      avatar(n),
      div('stack', el('b', '', name(agent)), el('small', '', modelLabel(m))),
    );
    $('identity').title = modelLabel(m);
    $('mobileMember').replaceChildren(avatar(n), div('stack', el('b', '', name(agent)), el('small', '', modelLabel(m))));
    oldIdentity = identity;
  }
  for (const t of document.querySelectorAll('[data-tab]')) t.classList.toggle('active', t.dataset.tab === tab);
  refreshComposer();
  const area = $('content');
  const key = JSON.stringify([
    tab,
    agent,
    tab === 'chat' ? [n, state.lines] : tab === 'tasks' ? state.tasks : state.models,
  ]);
  if (oldContent === key) return;
  const changed = area.dataset.view !== tab + agent;
  const bottom = area.scrollHeight - area.scrollTop - area.clientHeight < 85;
  const y = area.scrollTop;
  area.dataset.view = tab + agent;
  oldContent = key;
  if (tab === 'chat') area.replaceChildren(...chat(n));
  if (tab === 'tasks') {
    const tasks = state.tasks || [];
    area.replaceChildren(
      div(
        'heading',
        el('h3', '', '全部任务 · ' + tasks.length),
        gap(),
        button('新建任务', () => compose('run'), 'secondary', 'plus'),
      ),
      ...tasks.slice().reverse().map(taskCard),
    );
    if (!tasks.length) area.append(el('p', '', '还没有任务。可以在这里下达第一个目标。'));
  }
  if (tab === 'models') {
    const models = state.models || [];
    area.replaceChildren(
      div('heading', el('h3', '', '成员模型'), gap(), button('引擎与角色预设', profiles, 'secondary', 'sliders')),
      ...[...models.filter((x) => x.agentId === agent), ...models.filter((x) => x.agentId !== agent)].map(
        modelCard,
      ),
    );
  }
  area.scrollTop = tab === 'chat' && (bottom || changed) ? area.scrollHeight : changed ? 0 : y;
  showLatest();
}

function showLatest() {
  const area = $('content');
  $('latest').hidden = tab !== 'chat' || area.scrollHeight - area.scrollTop - area.clientHeight < 85;
}
$('content').onscroll = showLatest;
$('latest').onclick = () => {
  $('content').scrollTop = $('content').scrollHeight;
};
const hints = {
  auto: '与 Chief 讨论，或描述你想完成的工作…',
  run: '输入执行目标和验收要求…',
  inspect: '描述需要分析或审核的内容，不修改文件…',
  message: '给选中的成员补充指令…',
  setup: '描述团队分工，留空让 Chief 分析目录…',
  command: '输入工作区命令，例如 /model list',
};
function refreshComposer() {
  if (!state) return;
  const mode = $('mode').value;
  $('afterTask').hidden = mode !== 'run' || !state.canUpgrade || handoff;
  if ($('afterTask').hidden) $('upgradeAfter').checked = false;
  $('draft').placeholder = hints[mode];
  const target = mode === 'message' ? receiver || agent : mode === 'command' ? agent : 'chief';
  $('context').textContent =
    mode === 'setup'
      ? '配置预览 · 确认后才写入'
      : (mode === 'command' ? '工作区命令  ·  ' : '发送给  ') + name(target);
  $('send').title = mode === 'setup' ? '预览配置' : '发送';
  $('pending').replaceChildren();
  if (awaiting.size) $('pending').append(el('span', '', awaiting.size + ' 项操作处理中…'));
  if (preview)
    $('pending').append(
      button(
        '应用已预览的配置',
        () =>
          confirmAction('应用配置', '将最近预览的团队配置写入当前工作区。', () => {
            action(['setup', '--apply'], 'chief');
            selectAgent('chief');
          }),
        'warn',
        'team',
      ),
    );
}
function compose(mode, text) {
  closePanels();
  closeModal();
  $('mode').value = mode;
  receiver = mode === 'message' ? agent : undefined;
  if (text !== undefined) $('draft').value = text;
  refreshComposer();
  $('draft').focus();
}
$('mode').onchange = () => compose($('mode').value);
$('draft').oninput = () => {
  const field = $('draft');
  field.style.height = 'auto';
  field.style.height = Math.min(field.scrollHeight, 200) + 'px';
  if (!field.value) receiver = null;
  if ($('mode').value === 'message' && !receiver) receiver = agent;
  refreshComposer();
};
function submit() {
  if (!state || state.agent !== agent || $('send').disabled) return;
  const mode = $('mode').value;
  const text = $('draft').value.trim();
  if (!text && mode !== 'setup') return;
  let target = mode === 'message' ? receiver || agent : mode === 'command' ? agent : 'chief';
  let args =
    mode === 'message'
      ? ['message', target, text]
      : mode === 'setup'
        ? ['setup', '--dry-run', text]
        : [mode, text];
  if (mode === 'inspect') args = ['run', '--read-only', text];
  if (mode === 'command' || (mode === 'auto' && text.startsWith('/'))) {
    args =
      text
        .replace(/^\//, '')
        .match(/"[^"]*"|'[^']*'|[^\s]+/g)
        ?.map((t) => t.replace(/^(['"])(.*)\1$/, '$2')) || [];
    if (!args.length) return;
    if (args[0] === 'message') target = args[1];
  }
  if (!nodeFor(target)) return notify('收件人已离开该工作区', true);
  const upgradeAfter = mode === 'run' && $('upgradeAfter').checked && state.canUpgrade;
  const execute = () => {
    if (args[0] === 'setup') preview = false;
    if (!action(args, target, { upgradeAfter })) return;
    $('upgradeAfter').checked = false;
    $('draft').value = '';
    $('draft').style.height = '';
    $('mode').value = args[0] === 'message' ? 'message' : 'auto';
    receiver = undefined;
    selectAgent(target);
  };
  if (upgradeAfter)
    confirmAction(
      '交付成功后升级',
      '本次任务成功后，自动测试并升级本机 Agora。所有共享此后台的工作区都将短暂重启。',
      execute,
      '提交任务',
    );
  else if (args[0] === 'upgrade') $('upgrade').click();
  else if (mode === 'command' || text.startsWith('/')) confirmAction('执行工作区命令', text, execute);
  else execute();
}
$('send').onclick = submit;
$('draft').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && e.keyCode !== 229) {
    e.preventDefault();
    submit();
  }
};
function picker() {
  const options = [
    ['工作区状态', '/status'],
    ['列出所有模型', '/model list'],
    ['工作副本', '/worktree list'],
    [
      '查看项目改动',
      '/changes --project ' +
        (nodeFor(agent).projectId || state.orgNodes.find((n) => n.projectId)?.projectId || 'main'),
    ],
    ['继续目标', '/run --wave '],
    ['创建 Worker', '/worker add '],
    ['暂停项目', '/project pause '],
    ['恢复项目', '/project resume '],
    ['重试缺少交付物的任务', '/task retry '],
    ['输入命令', '/'],
  ];
  modal(
    '常用命令',
    ...options.map(([title, cmd]) =>
      button(
        div('stack', el('b', '', title), el('small', '', cmd)),
        () => compose('command', cmd),
        'listBtn',
        'command',
      ),
    ),
  );
}
for (const b of document.querySelectorAll('[data-action]'))
  b.onclick = () => {
    closePanels();
    switch (b.dataset.action) {
      case 'profiles':
        profiles();
        break;
      case 'history':
        older = undefined;
        historyPage();
        break;
      case 'picker':
        picker();
        break;
      case 'changes': {
        const project = nodeFor(agent).projectId || state.orgNodes.find((n) => n.projectId)?.projectId || 'main';
        compose('command', '/changes --project ' + project);
        break;
      }
      default:
        compose(b.dataset.action);
    }
  };
$('guide').onclick = () =>
  modal(
    '使用帮助',
    el(
      'p',
      '',
      '在本地 TUI 中点击 Remote，再选择「开启分享」。每个 TUI 只分享它所在的工作区。关闭分享或退出 TUI 后，浏览器会断开连接，后台任务继续。',
    ),
    el(
      'p',
      '',
      '\n在顶部切换在线会话，手机上点右上角的概览切换会话。左侧切换成员。对话和执行目标交给 Chief，给特定成员补充指令请使用「发消息」。',
    ),
    el('p', '', '\nEnter 发送，Shift + Enter 换行。模型和审批操作会直接影响本地任务。使用结束后请退出登录。'),
  );
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePanels();
});
fetch('/api/session')
  .then((r) => (r.ok ? connect() : signIn()))
  .catch(signIn);
