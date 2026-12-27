// One-time migration from verified offline copies, deliberately scoped to the
// reviewed PyPTO Flex inventory. Only shared.json is a server import.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { header, parentOf, verifyIdentity } from '../../packages/core/src/knowledge/identity.ts';
import { verifyManifest, verifyBody, digest } from '../../packages/core/src/knowledge/snapshot.ts';
import { article, fingerprint, screen, validId } from '../../packages/core/src/exchange/model.ts';

function requireThat(test, message) {
  if (!test) throw new Error(message);
}
const unique = values => [...new Set(values)];
const key = (...fields) => digest(JSON.stringify(fields));
const withoutFront = text => text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
const anchors = text => [...text.matchAll(/<a\s+id="([\w.-]+)"\s*><\/a>/gi)].map(m => m[1]);
const uri = (source, id) => 'agora://' + source + '/' + id;

function readBackup(path, run) {
  requireThat(lstatSync(path).isFile() && !(lstatSync(path).mode & 0o077), '需要仅本人可读的离线 SQLite 副本');
  requireThat(!existsSync(path + '-wal') || !lstatSync(path + '-wal').size, '请先创建一致性备份');
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    requireThat(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', '备份损坏');
    return run(db);
  } finally {
    db.close();
  }
}

export function readEdition(dir, source, restricted) {
  const files = readdirSync(dir).filter(name => name.startsWith(source + '-') &&
    /^[a-f0-9]{64}\.sqlite$/.test(name.slice(source.length + 1)));
  requireThat(files.length === 1, '离线快照缺失或身份不唯一 ' + source);
  const file = files[0];
  return readBackup(join(dir, file), db => {
    const head = db.prepare('SELECT manifest,origin FROM head WHERE slot=1').get();
    const grant = db.prepare('SELECT value FROM grant_state WHERE slot=1 AND validated>0').get();
    requireThat(head && grant, '快照缺少有效授权');
    const m = verifyManifest(JSON.parse(head.manifest), source);
    const identity = verifyIdentity(m, JSON.parse(grant.value));
    requireThat(identity.private === restricted, '库的可见范围已变化');
    const docs = new Map();
    const read = db.prepare('SELECT body FROM articles WHERE path=?');
    for (const [i, entry] of m.articles.entries()) {
      const row = read.get(entry.path);
      requireThat(row, '快照缺少正文');
      const raw = verifyBody(entry, Buffer.from(row.body)).toString();
      const meta = header(raw);
      requireThat(validId(entry.id) && meta.id === entry.id && typeof meta.title === 'string' &&
        typeof meta.status === 'string' && !meta.supersedes?.length, '元数据变化，需重新核对');
      docs.set(entry.id, {...entry, source, meta, raw, body: withoutFront(raw), uid: identity.docs[i],
        parent: parentOf(meta, restricted), file, version: m.version, library: identity.uid});
    }
    requireThat(db.prepare('SELECT count(*) n FROM articles').get().n === docs.size, '快照中有未登记的正文');
    return {source, version: m.version, revision: m.revision, uid: identity.uid,
      origin: head.origin, docs, reader: file.slice(source.length + 1, -7)};
  });
}

export function verifyPair(parent, project, base) {
  const pin = project.parent;
  requireThat(pin?.mode === 'extension' && pin.source === base.source && pin.libraryUid === base.uid &&
    pin.version === base.version && pin.revision === base.revision && pin.docUid === parent?.uid &&
    pin.sha256 === parent.sha256 && parent.id === project.id, '继承记录与快照不符，请逐项复核');
}

// Replace references to restricted material with local lookup labels. Keep the
// lookup table and all raw source bytes inside the original authorization domain.
export function sanitizer(localIds, filenames = new Map()) {
  const labels = new Map();
  function label(kind, raw) {
    if (!labels.has(raw)) labels.set(raw, kind + '〔' + (labels.size + 1) + '〕');
    return labels.get(raw);
  }
  function clean(text) {
    return text
      .replace(/\]\((?:\.\/|agora:\/\/(?:pypto_flex|ascend)\/)([\w-]+)(?:\.md)?(#[\w.-]+)?\)/g,
        (_, id, anchor) => localIds.has(id) ? ']（本地受限资料）' : '](' + uri('kb', filenames.get(id) ?? id) + (anchor ?? '') + ')')
      .replace(/\[[^\]\n]*\]（本地受限资料）/g, '本地受限资料')
      .replace(/\b(?:ascend950-)?playbook-\d+[\w.-]*/gi, '本地受限资料')
      .replace(/(?<!\w)\d{1,3}:\d{4,5}\b/g, s => label('测试环境', s))
      .replace(/\bsite-(?!packages\b)[\w-]+/g, s => label('测试安装', s))
      .replace(/\b(?:pypto(?:_flex)?@|pypto(?:_flex)?\s+@\s+)[a-f0-9]{7,40}\b/gi, s => label('PyPTO 构建', s))
      .replace(/\b[\w.-]+\.py@[a-f0-9]+\b/gi, s => label('源码版本', s))
      .replace(/(?<![\w.])[a-f0-9]{7,64}(?=\.{3})/g, s => label('文件摘要', s))
      .replace(/(?<![\w.])(?=[a-f\d]{7,40}\b)(?=[a-f\d]*\d)(?=[a-f\d]*[a-f])[a-f\d]{7,40}(?![\w.])/g,
        (s,offset,source) => /魔数\s*`$|MMAD\.\{$/.test(source.slice(0,offset)) ? s : label('版本记录', s))
      .replace(/(?:\.\.\/|\.\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:md|log|csv|tgz|zip|patch)\b/gi, s => label('归档资料', s))
      .replace(/\b(?:examples|tests?|docs|kernels|tools|submission|cann-bench|src|csrc|matmul_mx|slot_schedules|panel_publication|pypto)\/[\w./<>-]+/g, s => label('项目源文件', s))
      .replace(/(?<![\w/])\/(?:Users|home|root|private|tmp|var|opt|usr)\/[\w./-]+/g, s => label('环境路径', s))
      .replace(/(?<![\w.-])([a-zA-Z])@([a-zA-Z])(?![\w.-])/g, '$1 @ $2')
      .replace(/(\w+\.\.)@([\da-f]{4,})/gi, '$1 @$2')
      .replace(/本机证据（按原始版本在项目工作区[^）]*）/g, '原始证据留在项目内')
      .replace(/agora_library\(action="search", scope="project",/g, 'agora_library(action="search",');
  }
  return {clean, labels};
}

// Keep fenced blocks intact. Append additional material under the matching
// numbered section, retaining the source heading when the wording differs.
// Never infer equality from a heading, a line prefix or a similarity score.
function sections(body) {
  const list = [{title: '', lines: []}];
  let fence;
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const ticks = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (ticks && !fence) fence = ticks;
    else if (fence && ticks?.startsWith(fence)) fence = undefined;
    if (!fence && /^#{1,6}\s+/.test(line)) list.push({title: line, lines: []});
    else list.at(-1).lines.push(line);
  }
  requireThat(!fence, '代码围栏未闭合');
  return list;
}

function blocks(lines) {
  const groups = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const group = [line];
    if (fence) {
      while (i + 1 < lines.length) {
        group.push(lines[++i]);
        if (lines[i].trim().startsWith(fence)) break;
      }
    } else if (/^\s*\|/.test(line)) {
      while (/^\s*\|/.test(lines[i + 1])) group.push(lines[++i]);
    } else if (/^\s*(?:[-*+]|\d+\.)\s/.test(line)) {
      while (/^ {2,}\S/.test(lines[i + 1])) group.push(lines[++i]);
    } else {
      while (lines[i + 1]?.trim() && !/^\s*(?:[-*+] |\d+\. |\||`{3,}|~{3,}|<a id=)/.test(lines[i + 1]))
        group.push(lines[++i]);
    }
    groups.push(group.join('\n'));
  }
  return groups;
}
const headingKey = heading => heading.replace(/`/g, '').replace(/\s+/g, ' ').trim();
const sectionId = heading => /^#+\s+(\d+(?:\.\d+)*)\b/.exec(heading)?.[1];
const prose = text => text.replace(/^#+\s+/, '');
const wrapper = text => /^项目补充 · .*共享结论见绑定的 ascend 原文|^本篇正文与共享基线相同。项目证据和关联条目见文首。/.test(text);
function detail(block, base) {
  const baseBlocks = base.blocks;
  if (baseBlocks.includes(block)) return '';
  const lines = block.split('\n');
  if (lines.length > 2 && /^\s*\|/.test(lines[0]) && /^\s*\|[\s:|-]+$/.test(lines[1])) {
    const old = baseBlocks.filter(b => b.startsWith(lines[0] + '\n' + lines[1] + '\n'));
    const seen = new Set(old.flatMap(b => b.split('\n').slice(2)));
    const rest = lines.slice(2).filter(row => !seen.has(row));
    return rest.length ? [...lines.slice(0, 2), ...rest].join('\n') : '';
  }
  // Nested lists or blockquotes often repeat an entire argument before
  // adding one test result. Compare complete lines in this section only.
  if (!/^\s*(?:> |[-*+] |\d+\. )/.test(block) || /\$\$/.test(block)) return block;
  const retained = lines.filter(line => line.trim().length < 24 || !base.lines.includes(line));
  if (!retained.length) return '';
  const margin = Math.min(...retained.map(l=>l.match(/^ */)[0].length));
  return retained.map(l=>l.slice(margin)).join('\n');
}

export function combine(base, extra, audit = []) {
  const outline = sections(base).map(s => ({...s, additions: [], blocks: blocks(s.lines)}));
  const root = outline.find(s => /^# /.test(s.title)) ?? outline[0];
  const ids = new Set(anchors(base));
  for (const section of sections(extra)) {
    const n = sectionId(section.title);
    const exact = outline.find(s => headingKey(s.title) === headingKey(section.title));
    const byNumber = n && outline.filter(s => sectionId(s.title) === n);
    const match = exact || (byNumber?.length === 1 && byNumber[0]) || root;
    const head = /^# /.test(section.title);
    const addition = [];
    for (const original of blocks(section.lines)) {
      let text = original;
      const anchor = anchors(original);
      if (wrapper(text)) text = '';
      else if (anchor.length === 1 && ids.has(anchor[0]) && /^<a id="[\w.-]+"><\/a>$/.test(text.trim())) text = '';
      else text = detail(text, match);
      if (text) addition.push(text);
      audit.push({from: digest(original), section: digest(match.title),
        action: wrapper(original) ? 'retired wrapper' : !text ? 'duplicate' : text === original ? 'added' : 'distinct lines'});
    }
    if (addition.length) {
      const heading = section.title && !head && !exact ? ' · ' + prose(section.title) : '';
      match.additions.push('**PyPTO 补充**' + heading + '\n\n' + addition.join('\n\n'));
    }
  }
  return outline.flatMap(s => [[s.title, ...s.lines].join('\n').trimEnd(), ...s.additions]).filter(Boolean).join('\n\n');
}

const status = {verified:'原记录已验证', draft:'条件草稿，需在目标环境实测', proposed:'历史观测，结论待复核'};
const scopes = {global:'Ascend 950', project:'PyPTO Flex'};
const fenceTitle = '## 依据与适用范围';

export function buildSeed(sources, localIds, clean) {
  const main = sources[0], shared = !localIds.has(main.id);
  if (!shared) return {
    row: {id: main.id, aliases:[uri(main.source, main.id)], ...article({
      title: main.meta.title, content: main.raw, tags: main.meta.tags, scope: scopes.project,
    })}, audit: [],
  };

  const audit = [];
  const parts = sources.map(src => {
    requireThat(status[src.meta.status] && scopes[src.meta.scope], '状态或范围发生变化');
    const normalized = article({
      title:clean(src.meta.title), tags:src.meta.tags.map(clean), content:clean(src.body), scope:scopes[src.meta.scope],
    });
    screen(normalized);
    return normalized;
  });
  let content = parts.length > 1 ? combine(parts[0].content, parts[1].content, audit) : parts[0].content;
  const tags = unique(sources.flatMap((s,i) => [s.source,...parts[i].tags]));
  const scope = unique(parts.map(a => a.scope)).join(' · ');
  if (main.meta.status !== 'verified') {
    tags.push(main.meta.status);
    content = '> ' + status[main.meta.status] + '。以下材料不代表当前版本已通过验证。\n\n' + content;
  }
  const related = unique(sources.flatMap(s => s.meta.links)).filter(id=>id && !localIds.has(id));
  content += '\n\n' + fenceTitle + '\n\n' + scope + '。保留原有证据与反例，迁移未重新实测。';
  if (parts.length > 1 && parts[1].title !== parts[0].title) content += '\n\n项目标题 · ' + parts[1].title;
  const evidence = new Set();
  for (const source of sources) {
    const added = unique((source.meta.evidence ?? []).map(clean)).filter(x => !evidence.has(x));
    if (added.length) {
      content += '\n\n### ' + scopes[source.meta.scope] + ' 核对记录\n\n' + added.map(x=>'- '+x).join('\n');
      for (const item of added) evidence.add(item);
    }
  }
  if (related.length) content += '\n\n### 关联条目\n\n' + related.map(id => '- ' + uri('kb',id)).join('\n');
  // Reconcile every non-structural line against the actual result. Headings,
  // wrappers and blanks are tracked in the restricted source records.
  for (const part of parts)
    for (const line of part.content.split('\n'))
      if (line.trim() && !/^#+ /.test(line) && !wrapper(line))
        requireThat(content.includes(line.trim()), '原始结论或记录缺失 ' + main.id);
  const heads = unique(anchors(content));
  requireThat(heads.length === anchors(content).length, '有重名锚点需要人工确定 ' + main.id);
  const aliases = sources.flatMap(s => {
    const base = uri(s.source,s.id);
    return [base, ...heads.map(anchor => base+'#'+anchor)];
  });
  const fingerprints = unique(parts.flatMap((p,i) =>
    unique([p.scope, sources[i].meta.scope, '', scope]).map(oldScope => fingerprint({...p,scope:oldScope}))));
  const row = {id: main.id, aliases, fingerprints, ...article({
    ...parts[0], scope, content: content.trimEnd() + '\n', tags,
  })};
  screen(row);
  requireThat(!/(?:^|\n)(?:Traceback \(most recent call last\)|(?:stdout|stderr|raw log):)|\b(?:task|art|wave|attempt)-[a-f\d]{7,}\b|\b\d{1,3}:\d{4,5}\b|\bagora:\/\/(?!kb\/)|\bplaybook-\d+|\.agora\/|(?:^|\s)~\//im.test(row.content),
    '发现内部引用或原始日志，请先复核 ' + row.id);
  return {row, audit};
}

function mapEvidence(path, project, rows) {
  return readBackup(path, db => {
    const w = db.prepare("SELECT workspace_id,project_id,epoch,root_dir FROM projects WHERE project_id='main' AND status='active'").get();
    requireThat(w && basename(path) === w.workspace_id + '.sqlite', '工作区身份不符');
    const domain = key(w.workspace_id, w.project_id, w.epoch, w.root_dir, project.uid, project.reader);
    const identity = new Map(rows.map(x=>[x.id,fingerprint(x)]));
    const records = db.prepare('SELECT * FROM kb_evidence_link ORDER BY doc,artifact').all();
    const artifact = db.prepare('SELECT 1 FROM artifacts WHERE artifact_id=? AND workspace_id=?');
    const evidence = records.map(link => {
      const doc = project.docs.get(link.doc);
      requireThat(link.domain === domain && link.rev === 0 && link.sha === doc?.sha256 &&
        link.dependency === key(project.uid,doc.uid) && identity.has(link.doc) &&
        artifact.get(link.artifact,w.workspace_id), '本机证据与项目身份、正文或交付不符');
      return {...link, entry: link.doc, initialFingerprint: identity.get(link.doc)};
    });
    requireThat(!db.prepare('SELECT 1 FROM kb_edit LIMIT 1').get() && !db.prepare('SELECT 1 FROM kb_request LIMIT 1').get(),
      '存在个人稿或未清点操作，请先迁移到本机私库');
    const out = JSON.stringify(rows);
    const ids = db.prepare('SELECT task_id,wave_id FROM tasks UNION ALL SELECT artifact_id,attempt_id FROM artifacts');
    for (const row of ids.iterate())
      for (const id of Object.values(row)) if (id) requireThat(!out.includes(id), '共享输出含本机标识');
    return evidence;
  });
}

export function checkLinks(rows, users) {
  const map = new Map(), aliases = new Map();
  for (const row of rows) {
    requireThat(!map.has(row.id), '编号重复');
    map.set(row.id,row);
    for (const alias of row.aliases) {
      requireThat(!aliases.has(alias), '别名重复');
      aliases.set(alias,row);
    }
  }
  function resolveLink(link, expected) {
    const [from,anchor] = link.split('#');
    const row = aliases.get(link) ?? aliases.get(from) ??
      (from.startsWith('agora://kb/') ? map.get(from.slice('agora://kb/'.length)) : undefined);
    requireThat(row && (!expected || expected === row.id), '迁移后链接无效 ' + link);
    if (anchor) requireThat(anchors(row.content).includes(anchor), '迁移后锚点未定义 ' + link);
    return row.id;
  }
  const referenced = users.map(link => resolveLink(link, link.split('/').at(-1).split('#')[0]));
  let internal = 0;
  for (const row of rows) {
    for (const link of row.content.match(/agora:\/\/[\w.-]+\/[\w.-]+(?:#[\w.-]+)?/g) ?? []) {
      resolveLink(link);
      internal++;
    }
    for (const match of row.content.matchAll(/\]\(#([a-z][\w.-]+)\)/gi))
      resolveLink(uri('kb',row.id)+'#'+match[1]);
  }
  return {references: users.length, urls: unique(users).length, targets: unique(referenced).length,
    anchors: users.filter(s=>s.includes('#')).length, internal, aliases: aliases.size};
}

function references(repo, revision) {
  requireThat(/^[a-f0-9]{7,40}$/.test(revision),'需要固定的 Git 提交号');
  const git = (...args) => execFileSync('git',['--no-replace-objects','-C',repo,...args],{encoding:'utf8',
    env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'}});
  const commit = git('rev-parse','--verify',revision+'^{commit}').trim();
  const links = pattern => git('grep','-hoE','agora://pypto_flex/[a-zA-Z_0-9.-]+(#[a-zA-Z_0-9.-]+)?',
    commit,'--',pattern).trim().split('\n');
  return {commit, docs:links('docs/knowledge.md'), users:links(':!docs/knowledge.md')};
}

export function prepare(dir, repo, revision) {
  const general = readEdition(dir,'general',false);
  const base = readEdition(dir,'ascend',false);
  const project = readEdition(dir,'pypto_flex',true);
  requireThat(general.origin === base.origin && base.origin === project.origin &&
    general.docs.size === 0 && base.docs.size === 25 && project.docs.size === 28 &&
    general.revision===1 && base.revision===17 && project.revision===28,
    '快照已变化，请先核对新材料');
  const localIds = new Set(Array.from(project.docs.values()).filter(s=>s.meta.kind==='playbook').map(s=>s.id));
  requireThat(localIds.size === 2, '项目手册清单变化');
  const filenames = new Map([...base.docs.values()].map(x=>[basename(x.path,'.md'),x.id]));
  const {clean, labels} = sanitizer(localIds,filenames);
  const groups = new Map([...base.docs].map(([id,item])=>[id,[item]]));
  let pairs = 0;
  for (const [id, doc] of project.docs) {
    if (doc.parent) {
      verifyPair(base.docs.get(id),doc,base);
      requireThat(!localIds.has(id),'项目手册不可合入共享条目');
      groups.get(id).push(doc);
      pairs++;
    } else {
      requireThat(!groups.has(id),'同名文档缺少显式绑定');
      groups.set(id,[doc]);
    }
  }
  requireThat(pairs===24, '明确配对数量有变化');
  const shared = [], restricted = [], routes = [], segments = [];
  for (const [id,sources] of groups) {
    const {row,audit} = buildSeed(sources,localIds,clean);
    const local = localIds.has(id);
    (local ? restricted : shared).push(row);
    for (const src of sources) routes.push({source:src.source,id:src.id,uid:src.uid,version:src.version,
      library:src.library,backup:src.file,path:src.path,sha256:src.sha256,
      destination:local?'local':'shared',entry:row.id,author:src.meta.author,reviewedBy:src.meta.reviewedBy,
      status:src.meta.status,updatedAt:src.meta.updatedAt,initialFingerprint:fingerprint(row)});
    if (audit.length) segments.push({id,audit});
  }
  const workspace = readdirSync(dir).filter(file => /^pypto_flex-[0-9a-f]{10}\.sqlite$/.test(file));
  requireThat(workspace.length === 1,'需要一个已备份的项目工作区');
  const evidence = mapEvidence(join(dir,workspace[0]),project,shared);
  const {commit,users,docs} = references(repo,revision);
  const links = checkLinks([...shared,...restricted],users);
  checkLinks([...shared,...restricted],docs);
  checkLinks(shared,[]); // No shared link may depend on a private handbook.
  const totals = {inputs:routes.length,pairs,shared:shared.length,local:restricted.length,
    maxBytes:Math.max(...shared.map(x=>Buffer.byteLength(x.content))),maskedFields:labels.size,
    evidence:evidence.length,evidenceDocs:unique(evidence.map(x=>x.doc)).length,
    examples:docs.length,...links};
  requireThat(links.references===94 && links.urls===21 && links.anchors===3 && docs.length===2 &&
    evidence.length===51 && totals.evidenceDocs===13,'引用或证据清点数量与预期不符');
  totals.duplicateBlocks = segments.flatMap(x=>x.audit).filter(x=>x.action==='duplicate').length;
  totals.partialBlocks = segments.flatMap(x=>x.audit).filter(x=>x.action==='distinct lines').length;
  const report = {commit,totals,routes,segments,restrictedLabels:Object.fromEntries(labels)};
  return {shared, private:restricted, evidence, report};
}

export function save(dir, files) {
  const output = join(dir,'migration');
  if (!existsSync(output)) mkdirSync(output,{mode:0o700});
  requireThat(lstatSync(output).isDirectory() && !(lstatSync(output).mode & 0o077),'输出目录权限不安全');
  for (const [name, value] of Object.entries(files)) {
    const path = join(output,name+'.json'), text = JSON.stringify(value,null,2)+'\n';
    if (existsSync(path)) {
      requireThat(lstatSync(path).isFile() && !(lstatSync(path).mode & 0o077) && readFileSync(path,'utf8')===text,
        '原有输出不同，拒绝覆盖 ' + name);
    } else writeFileSync(path,text,{mode:0o600,flag:'wx'});
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [dir,repo,revision,...rest] = process.argv.slice(2);
  requireThat(dir && repo && revision && !rest.length, 'node --import tsx scripts/knowledge/exchange-migrate.mjs <backup> <repo> <commit>');
  const files = prepare(resolve(dir),resolve(repo),revision);
  save(resolve(dir),files);
  console.log(files.report.totals);
}
