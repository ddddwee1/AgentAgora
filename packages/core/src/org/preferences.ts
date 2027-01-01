import { basename } from 'node:path';
import { unlinkSync } from 'node:fs';
import YAML from 'yaml';
import { AutonomySchema, type Preferences } from '@agora/protocol';
import { fingerprint, readConfig, replaceConfig } from './config-file.js';
import { MAX_YAML_ALIAS_COUNT, assertNonTargetFieldsUnchanged, isPlainRecord, readOwnValue, setYamlPathIsolated, yamlText } from './yaml-config.js';
import type { MemberRuntime } from './runtime.js';

// Snapshot refreshes are frequent. Reparse YAML only when the source changes.
const cached=new WeakMap<MemberRuntime['store'],{file:string;digest:string|null;view:Preferences}>();
const yamlOptions = {maxAliasCount: MAX_YAML_ALIAS_COUNT};

// Keep the file authoritative, including deletion. Never fall back to a stored push target on a bad edit.
export function preferences(org: Pick<MemberRuntime,'config'|'store'>): Preferences {
  const file = org.store.getSetting<string>('configFile');
  if (!file) return {source:'工作区',value:org.config.autonomy};
  const source=basename(file);
  try {
    const sourceText=readConfig(file);
    const digest=fingerprint(sourceText);
    const last=cached.get(org.store);
    if(last?.file===file && last.digest===digest) return last.view;
    const raw=YAML.parse(sourceText ?? '',yamlOptions) ?? {};
    if (!isPlainRecord(raw)) throw new Error();
    const pref=AutonomySchema.optional().safeParse(readOwnValue(raw,'autonomy'));
    if (pref.success) {
      const view={source,value:pref.data};
      cached.set(org.store,{file,digest,view});
      return view;
    }
    const issue=pref.error.issues[0]!;
    return {source,error:'请检查 '+['autonomy',...issue.path].join('.')+' · '+issue.message};
  } catch {
    return {source,error:'工作区配置无法读取，已停用工作偏好'};
  }
}

export function savePreferences(org: MemberRuntime, input: unknown): Preferences {
  const {store}=org;
  const file=store.getSetting<string>('configFile');
  if (!file) throw new Error('没有工作区配置文件');
  const value=input===null?undefined:AutonomySchema.parse(input);
  const original=readConfig(file);
  const doc=original?.trim()?YAML.parseDocument(original):new YAML.Document({version:1});
  if (doc.errors.length) throw doc.errors[0];
  const before=doc.toJS(yamlOptions);
  if (!isPlainRecord(before)) throw new Error('配置文件根节点必须是 YAML 映射');
  setYamlPathIsolated(doc,['autonomy'],value);
  const content=yamlText(doc,original);
  assertNonTargetFieldsUnchanged(before,YAML.parse(content,yamlOptions),[['autonomy']]);
  return store.transaction(()=>{
    if (readConfig(file)!==original) throw new Error('配置已变化，请刷新重试');
    replaceConfig(file,content);
    store.onRollback(()=>original===undefined?unlinkSync(file):replaceConfig(file,original));
    org.applyConfig({...org.config,autonomy:value});
    store.appendEvent('workspace.preferences',{enabled:!!value});
    return {source:basename(file),value};
  });
}
