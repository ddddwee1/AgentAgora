import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  buildSeed, checkLinks, combine, readEdition, sanitizer, save, verifyPair,
} from '../scripts/knowledge/exchange-migrate.mjs';
import { digest, manifestFor } from '../packages/core/src/knowledge/snapshot.ts';
import { fingerprint } from '../packages/core/src/exchange/model.ts';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exchange-migration-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}

test('offline edition checks body bytes, version and granted document identity', t => {
  const dir = temp(t), path = join(dir, 'base-' + digest('reader') + '.sqlite');
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  const body = Buffer.from('---\nid: doc\ntitle: test\nstatus: verified\n---\n# Guide');
  const m = manifestFor('base', 1, null, digest('tree'),
    [{path:'knowledge/doc.md',id:'doc',size:body.length,sha256:digest(body)}]);
  const uid = randomUUID(), docs = [randomUUID()];
  const identity = {uid,docs,private:false,checksum:digest(JSON.stringify([m.version,uid,false,docs]))};
  db.exec('CREATE TABLE head(slot,manifest,origin); CREATE TABLE articles(path,body); CREATE TABLE grant_state(slot,value,validated)');
  db.prepare("INSERT INTO head VALUES (1,?,'local')").run(JSON.stringify(m));
  db.prepare('INSERT INTO grant_state VALUES (1,?,1)').run(JSON.stringify(identity));
  db.prepare('INSERT INTO articles VALUES (?,?)').run(m.articles[0].path,body);
  const read = () => readEdition(dir,'base',false);
  try {
    assert.equal(read().docs.get('doc').uid, docs[0]);
    assert.throws(()=>readEdition(dir,'base',true));
    db.prepare('UPDATE head SET manifest=?').run(JSON.stringify({...m,version:digest('stale')}));
    assert.throws(read);
    db.prepare('UPDATE head SET manifest=?').run(JSON.stringify(m));
    db.prepare('UPDATE grant_state SET value=?').run(JSON.stringify({...identity, uid:randomUUID()}));
    assert.throws(read);
    db.prepare('UPDATE grant_state SET value=?').run(JSON.stringify(identity));
    db.prepare('UPDATE articles SET body=?').run(Buffer.from('altered'));
    assert.throws(read);
  } finally { db.close(); }
});

test('same short ID alone cannot merge a replaced parent or changed snapshot', () => {
  const base={uid:randomUUID(),source:'base',version:digest('edition'),revision:4};
  const parent={id:'doc',uid:randomUUID(),sha256:digest('text')};
  const pin={mode:'extension',source:base.source,libraryUid:base.uid,docUid:parent.uid,revision:4,version:base.version,sha256:parent.sha256};
  verifyPair(parent,{id:'doc',parent:pin},base);
  for(const key of Object.keys(pin))
    assert.throws(()=>verifyPair(parent,{id:'doc',parent:{...pin,[key]:'other'}},base));
});

test('merge preserves code, scope, contrary measurements and anchors without duplicate table rows', () => {
  const table = '| shape | observed |\n| --- | --- |\n| 8 | pass |';
  const code = '```python\n# heading in a fence\nfor p in values:\n    emit(p)\n```';
  const base = '# Test\n\n## 1. Cases\n\n<a id="cases"></a>\n\n' + table + '\n\n' + code + '\n\n## 2. Next';
  const ext = '# Test\n\n## 1. Cases\n\n<a id="cases"></a>\n\n' + table + '\n| 8 | fail on firmware B |\n\n' + code;
  const content = combine(base,ext);
  assert.equal(content.split('id="cases"').length,2);
  assert.equal(content.split('| 8 | pass |').length,2);
  assert.equal(content.split(code).length,2);
  assert.ok(content.includes('fail on firmware B'));
  assert.ok(content.indexOf('firmware B')<content.indexOf('## 2. Next'));
  assert.throws(()=>combine(base,ext+'\n```cpp\n'));
});

test('public article has only public links and sanitized old fingerprints', () => {
  const doc = {id:'doc',source:'base',body:'# Scope\n\n<a id="old"></a>\n\nConfirmed\n\n[Guide](./old-file.md)',
    meta:{title:'Scope',scope:'global',tags:['cpu'],status:'verified',links:[],evidence:['tested']}};
  const ext = {id:'doc',source:'project',body:'# Scope\n\n[operations](agora://pypto_flex/private-doc)\n\nCase 12:43210\n\n[other](agora://pypto_flex/guide)',
    meta:{...doc.meta,scope:'project',evidence:['tested','More evidence'],links:['private-doc']}};
  const localIds=new Set(['private-doc']);
  const {clean}=sanitizer(localIds,new Map([['old-file','guide']]));
  const {row}=buildSeed([doc,ext],localIds,clean);
  assert.doesNotMatch(row.content,/private-doc|12:43210|old-file\.md/);
  assert.equal(row.content.split('- tested').length,2);
  assert.match(row.content,/More evidence/);
  assert.ok(row.fingerprints.includes(fingerprint({title:'Scope',scope:'global',kind:'article',content:clean(doc.body)})));
  assert.ok(!row.fingerprints.includes(fingerprint({title:'Scope',scope:'project',kind:'article',content:ext.body})));
  const guide = {id:'guide',aliases:[],content:'guide'};
  assert.throws(()=>checkLinks([row],[]));
  assert.equal(checkLinks([row,guide],['agora://project/doc#old']).anchors,1);
  assert.throws(()=>checkLinks([row,guide],['agora://project/doc#missing']));
  assert.throws(()=>checkLinks([row,guide],['agora://unknown/doc']));
  assert.throws(()=>buildSeed([{...ext,body:'stdout:\ninternal'}],localIds,clean));
});

test('migration output is private, repeatable and never overwrites a conflicting import', t => {
  const dir=temp(t);
  const files={shared:[{id:'doc'}],private:[],report:{inputs:1}};
  save(dir,files);
  save(dir,files);
  const out=join(dir,'migration','shared.json');
  assert.equal(statSync(join(dir,'migration')).mode&0o777,0o700);
  assert.equal(statSync(out).mode&0o777,0o600);
  assert.throws(()=>save(dir,{shared:[]}));
  assert.deepEqual(JSON.parse(readFileSync(out,'utf8')),files.shared);
});
