// All file names and source text are data, including HTML, SVG and Markdown.
// Only images verified by the terminal get an inline, single-use URL.
const parent = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const basename = path => path.split('/').at(-1);
const time = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
function size(bytes) {
  if (bytes < 1024) return bytes + ' B';
  const i = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  return +(bytes / 1024 ** i).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB'][i];
}
const isCode = name =>
  /\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|c|cpp|h|sh|bash|swift|sql|css|s?css|json|ya?ml|toml|html?|xml|svg|vue|php|kt|lua|cs)$/i.test(
    name,
  );
const kind = f => (f.dir ? 'folder' : /\.(?:png|jpe?g|gif|webp)$/i.test(f.name) ? 'image' : isCode(f.name) ? 'worker' : 'file');
const ticketURL = file => /^[0-9a-f-]{36}$/.test(file?.ticket) && '/api/download/' + file.ticket;
function save(href, name) {
  const link = Object.assign(document.createElement('a'), { href, download: name, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
}
export function saveReport({ taskId, evidence }) {
  const url = URL.createObjectURL(new Blob([evidence], { type: 'text/markdown;charset=utf-8' }));
  save(url, '交付报告-' + taskId.replace(/[^\w.-]/g, '_') + '.md');
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Keep a bound on DOM work for minified files or very many short lines.
const tokens =
  /(\/\/.*|\/\*.*?\*\/|<!--.*?-->|^\s*(?:#|--).*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60)|\b(abstract|as|async|await|break|case|catch|class|const|continue|def|default|delete|do|elif|else|enum|except|export|extends|final|finally|fn|for|from|func|function|if|impl|import|in|interface|let|match|new|of|package|private|pub|public|raise|return|static|struct|switch|throw|try|type|typeof|var|void|while|with|yield)\b|\b(true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)\b|([a-zA-Z_$][\w$]*)(?=\s*[:(])/g;
function source(file, el) {
  const lines = file.text.split(/\r\n?|\n/);
  if (lines.at(-1) === '') lines.pop();
  const body = el('pre', 'fileSource');
  let budget = isCode(file.name) ? 10000 : 0;
  for (const line of lines.slice(0, 4000)) {
    const row = el('span', 'sourceLine');
    let offset = 0;
    if (budget && line.length <= 2048)
      for (const match of line.matchAll(tokens)) {
        const cls = match[1] ? 'comment' : match[2] ? 'literal' : match[3] ? 'keyword' : match[4] ? 'number' : 'symbol';
        row.append(line.slice(offset, match.index), el('span', cls, match[0]));
        offset = match.index + match[0].length;
        if (!--budget) break;
      }
    row.append(line.slice(offset) || (line ? '' : '\n'));
    body.append(row);
  }
  return {
    body,
    partial: file.truncated || lines.length > 4000,
    text: lines.length > 4000 ? lines.slice(0, 4000).join('\n') : file.text,
  };
}

export function createFileBrowser({
  el,
  div,
  icon,
  button,
  iconButton,
  pressable,
  empty,
  spinner,
  notify,
  attrs,
  ask,
  backToTasks,
}) {
  const root = div('fileBrowser'),
    tree = attrs(el('nav', 'fileTree'), { 'aria-label': '文件树' });
  const panel = div('filePanel'),
    crumbs = el('nav', 'filePath'),
    scene = div('fileScene');
  const leaf = (text, cls = '') => el('span', cls, text);
  const directories = new Map();
  const expanded = new Set();
  const pending = text => div('filePending', spinner(), text);
  const glyph = f => leaf(icon(kind(f)), 'fileGlyph ' + kind(f));
  let workspace,
    ready = false,
    generation = 0,
    revision = 0,
    path = '',
    task,
    selected,
    searchTimer,
    query = '',
    scroll = 0;

  function reset() {
    generation++;
    revision++;
    ready = false;
    path = query = '';
    selected = task = undefined;
    scroll = 0;
    clearTimeout(searchTimer);
    directories.clear();
    expanded.clear();
    root.replaceChildren();
    for (const node of [tree, scene, crumbs]) node.replaceChildren();
  }
  function request(params, receive) {
    const scope = generation;
    if (ready)
      ask(params, reply => {
        if (generation === scope && ready) receive(reply.ok ? reply.files : null, reply.message || '暂时无法读取，请重试');
      });
  }
  function download(f) {
    const zip = f.dir;
    request({ op: zip ? 'zip' : 'download', path: f.path, taskId: task?.id }, (data, message) => {
      const url = ticketURL(data);
      if (!url) return notify(message, true);
      save(url, data.name);
      notify(zip ? '正在打包可分享的文件，请保持连接' : '已请求下载，进度请查看浏览器');
    });
  }
  function go(next, output) {
    path = next;
    task = output;
    selected = undefined;
    query = '';
    scroll = 0;
    for (let at = path; at; at = parent(at)) expanded.add(at);
    if (ready) display();
  }
  function preview(f) {
    if (!selected) scroll = scene.querySelector('.fileRows')?.scrollTop || 0;
    selected = f;
    display();
  }
  function back() {
    if (selected) {
      selected = undefined;
      display();
    } else if (task) backToTasks();
    else go(parent(path));
  }
  function navigate() {
    const links = [button(workspace || '工作区', () => go(''), 'link', 'folder')];
    let part = '';
    for (const name of path ? path.split('/') : []) {
      const link = (part = part ? part + '/' + name : name);
      links.push(
        icon('next'),
        button(name, () => go(link), 'link'),
      );
    }
    if (task)
      links.push(
        icon('next'),
        button('任务产物', () => go('', task), 'link'),
      );
    if (selected) links.push(icon('next'), leaf(selected.name));
    const trail = div('fileTrail', ...links);
    crumbs.replaceChildren(
      ...(path || selected || task ? [iconButton('back', selected ? '返回列表' : task ? '返回任务' : '返回上级', back)] : []),
      trail,
    );
    requestAnimationFrame(() => {
      trail.scrollLeft = trail.scrollWidth;
    });
  }
  function load(folder, more = false) {
    const info = directories.get(folder) || { entries: [] };
    if (info.loading) return;
    info.loading = true;
    info.error = '';
    directories.set(folder, info);
    request({ op: 'list', path: folder, offset: more ? info.next : 0 }, (data, message) => {
      if (info !== directories.get(folder)) return;
      info.loading = false;
      if (data) {
        info.entries = more ? info.entries.concat(data.entries) : data.entries;
        info.next = data.next;
      } else info.error = message;
      drawTree();
      if (!selected && !task && !query && path === folder) drawRows(info);
    });
  }
  function drawTree() {
    const group = folder => {
      const box = div('fileBranch');
      const info = directories.get(folder);
      if (!info) load(folder);
      for (const f of info?.entries || []) {
        const open = expanded.has(f.path);
        const active = !task && (selected?.path || path) === f.path;
        const row = attrs(
          pressable(
            'fileNode' + (active ? ' active' : ''),
            () => {
              if (f.dir) {
                if (open && path === f.path && !selected) {
                  expanded.delete(f.path);
                  drawTree();
                } else go(f.path);
              } else {
                if (path !== folder || task) {
                  path = folder;
                  query = '';
                  task = undefined;
                }
                preview(f);
              }
            },
            f.dir ? icon('next') : leaf('', 'fileIndent'),
            glyph(f),
            leaf(f.name, 'fileName'),
          ),
          { title: f.path },
        );
        if (f.dir) row.setAttribute('aria-expanded', String(open));
        box.append(row);
        if (f.dir && open) box.append(group(f.path));
      }
      if (!info || info.loading) box.append(pending('正在读取'));
      else if (info.error) box.append(button('重新读取', () => load(folder), 'link', 'refresh'));
      else if (info.next != null) box.append(button('加载更多', () => load(folder, true), 'link'));
      else if (!info.entries.length) box.append(leaf('空目录', 'fileHint'));
      return box;
    };
    const home = button(workspace || '工作区', () => go(''), 'fileHome', 'folder');
    tree.replaceChildren(div('fileTreeTitle', '文件树'), home, group(''));
  }
  function drawRows(info) {
    const rows = scene.querySelector('.fileRows');
    if (!rows) return;
    const top = rows.scrollTop || scroll;
    const entries = info.entries;
    const items = entries.map(f => {
      const open = pressable(
        'fileOpen',
        () => (f.dir ? go(f.path) : preview(f)),
        glyph(f),
        div('fileLabel', leaf(f.name, 'fileName'), task && parent(f.path) && el('small', '', parent(f.path))),
        leaf(f.dir ? '—' : size(f.size), 'fileSize'),
        el('time', '', time.format(f.modified)),
      );
      open.title = f.path;
      return div(
        'fileRow',
        open,
        iconButton('download', (f.dir ? '打包下载 ' : '下载 ') + f.name, () => download(f)),
      );
    });
    if (info.error) items.push(empty('alert', '无法读取文件', info.error, button('重新读取', refresh, 'secondary', 'refresh')));
    else if (info.loading) items.push(pending('正在读取文件'));
    else if (info.next != null)
      items.push(
        button(
          '加载更多',
          () => {
            if (query) searchList(info);
            else load(path, true);
          },
          'link wide',
        ),
      );
    else if (!items.length)
      items.push(
        query
          ? empty('search', '没有匹配的文件', '请换个名称试试')
          : task
            ? empty(
                'folder',
                '暂无可查看的产物',
                '任务可能未记录文件，或文件已移除。可返回任务查看交付报告。',
                button('返回任务', backToTasks, 'secondary'),
              )
            : empty('folder', '没有可分享的文件', '隐藏项和受保护的文件不会显示'),
      );
    rows.replaceChildren(...items);
    rows.scrollTop = top;
    scroll = 0;
  }
  function searchList(info = { entries: [] }) {
    const token = ++revision;
    drawRows({ ...info, loading: true });
    request({ op: 'list', path, query, offset: info.next || 0 }, (data, message) => {
      if (token !== revision) return;
      drawRows(data ? { entries: info.entries.concat(data.entries), next: data.next } : { ...info, error: message });
    });
  }
  function list() {
    const rows = div('fileRows');
    if (task) {
      const token = revision;
      scene.replaceChildren(
        div(
          'fileTools',
          div('fileLabel', el('b', 'fileName', task.title), el('small', '', '当前工作区中的最新文件')),
          button('返回任务', backToTasks, 'secondary', 'tasks'),
        ),
        rows,
      );
      drawRows({ entries: [], loading: true });
      request({ op: 'outputs', taskId: task.id }, (data, message) => {
        if (token === revision) drawRows(data || { entries: [], error: message });
      });
      return;
    }
    const field = Object.assign(el('input'), { type: 'search', placeholder: '筛选当前目录', value: query, maxLength: 128 });
    field.setAttribute('aria-label', field.placeholder);
    field.oninput = () => {
      clearTimeout(searchTimer);
      revision++;
      query = field.value.trim();
      rows.scrollTop = 0;
      if (query) searchTimer = setTimeout(() => searchList(), 250);
      else drawRows(directories.get(path));
    };
    scene.replaceChildren(
      div(
        'fileTools',
        el('label', 'filter', icon('search'), field),
        button('下载 ZIP', () => download({ dir: true, path }), 'secondary', 'archive'),
      ),
      div('fileColumns', leaf('名称'), leaf('大小'), leaf('修改时间')),
      rows,
    );
    if (!directories.has(path)) load(path);
    if (query) searchList();
    else drawRows(directories.get(path));
  }
  function read() {
    const token = revision,
      f = selected;
    const details = el('small', '', [size(f.size), time.format(f.modified)].join(' · '));
    const actions = div(
      'fileControls',
      button('下载', () => download(f), 'primary', 'download'),
    );
    const tools = div('fileTools', div('fileLabel', el('b', 'fileName', f.name), details), actions);
    scene.replaceChildren(tools, pending('正在打开文件'));
    request({ op: 'preview', path: f.path, taskId: task?.id }, (data, message) => {
      if (token !== revision) return;
      const error = msg => empty('alert', '无法预览', msg, button('重试', display, 'secondary', 'refresh'));
      if (!data) return scene.replaceChildren(tools, error(message));
      details.textContent = [size(data.size), time.format(data.modified)].join(' · ');
      if (ticketURL(data) && data.mime) {
        const photo = el('img');
        const frame = div('fileImage', photo);
        photo.alt = f.name;
        photo.onload = () => {
          details.textContent = photo.naturalWidth + ' × ' + photo.naturalHeight + ' · ' + size(data.size);
        };
        photo.onerror = () => frame.replaceChildren(error('图片损坏或连接中断'));
        photo.onclick = () => frame.classList.toggle('zoom');
        photo.src = ticketURL(data);
        scene.replaceChildren(tools, frame);
      } else if (typeof data.text === 'string' && data.text.length) {
        const { body, partial, text } = source(data, el);
        const wrap = iconButton('wrap', '自动换行', () =>
          wrap.setAttribute('aria-pressed', String(body.classList.toggle('wrap'))),
        );
        wrap.setAttribute('aria-pressed', 'false');
        const copy = iconButton('copy', '复制预览内容', async () => {
          try {
            await navigator.clipboard.writeText(text);
            notify('已复制预览内容');
          } catch {
            notify('浏览器未允许复制，请手动选择文字', true);
          }
        });
        actions.prepend(wrap, copy);
        scene.replaceChildren(tools, ...(partial ? [div('fileLimit', '仅预览开头部分，下载可查看完整内容')] : []), body);
      } else
        scene.replaceChildren(
          tools,
          empty(
            'file',
            !data.size ? '空文件' : data.imageTooLarge ? '图片超过 20 MB' : '此文件类型暂不支持预览',
            data.size ? '下载到本机后可以打开' : '文件中还没有内容',
          ),
        );
    });
  }
  function display() {
    clearTimeout(searchTimer);
    revision++;
    if (!ready) return;
    navigate();
    drawTree();
    if (selected) read();
    else list();
  }
  function refresh() {
    if (!ready) return;
    directories.clear();
    expanded.clear();
    for (let at = path; at; at = parent(at)) expanded.add(at);
    display();
  }
  function mount(label, supported, offline) {
    if (!supported || offline) {
      reset();
      root.replaceChildren(
        offline
          ? empty('globe', '工作区已离线', '重新连接后可继续查看文件')
          : empty('folder', '当前终端未提供文件浏览', '请将本机 Agora 更新至 0.50.0 或更高版本，并重新开启分享'),
      );
    } else if (!ready) {
      workspace = label;
      ready = true;
      panel.replaceChildren(crumbs, scene);
      root.replaceChildren(tree, panel);
      display();
    }
    return root;
  }
  return { reset, mount, refresh, outputs: (id, title) => go('', { id, title }) };
}
