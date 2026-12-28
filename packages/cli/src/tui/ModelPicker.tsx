import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, usePaste } from 'ink';
import type { ModelCatalog, ModelChoice, ProductionEngineKind, WorkspaceSnapshot } from '@agora/protocol';
import type { BindMouse } from './mouse.js';
import { truncateToDisplayWidth as fit } from './text-width.js';
import { presetLabel } from './results.js';
import { Brand, Button, Hints, Segment } from './widgets.js';

export type PickerTarget = { id: string; profile: boolean; consult?: boolean; off?: boolean; current: ModelChoice };
export type CatalogReader = (adapter: ProductionEngineKind, refresh?: boolean) => Promise<ModelCatalog>;

interface Props {
  target: PickerTarget;
  profiles?: WorkspaceSnapshot['profiles'];
  cols: number;
  rows: number;
  bind: BindMouse;
  read?: CatalogReader;
  close(): void;
  apply(line: string, edit: boolean): void;
}

const codex = 'codex-app-server', agy = 'agy-acp', claude = 'claude-code';
const engines = [codex, agy, claude] as const;
const title = (adapter: ProductionEngineKind) => adapter === codex ? 'Codex' : adapter === claude ? 'Claude Code' : 'Gemini · AGY';
const short = (adapter: ProductionEngineKind) => adapter === codex ? 'Codex' : adapter === claude ? 'Claude' : 'AGY';
/** The engine default in the workspace's profiles. */
const scope = (adapter: ProductionEngineKind) => adapter === codex ? 'codex' : adapter === claude ? 'claude' : 'gemini';

export function ModelPicker({ target, profiles, cols, rows, bind, read, close, apply }: Props) {
  const { id, current, profile, consult, off } = target;
  const fixed = profile && (id === 'codex' || id === 'gemini' || id === 'claude');
  const [adapter, setAdapter] = useState(current.adapter);
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState<string>();
  const [preferred, setPreferred] = useState(current.effort);
  const [refresh, setRefresh] = useState(0);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const width = cols - 4;
  const capacity = rows - 11;
  const initial = current.adapter === adapter ? current : profiles?.[scope(adapter)];

  useEffect(() => {
    let active = true;
    const fail = () => { if (active) setCatalog({ adapter, status: 'unavailable', models: [] }); };
    if (!read) fail();
    else void read(adapter, refresh > 0).then(result => {
      if (active && result.adapter === adapter) setCatalog(result);
    }, fail);
    return () => { active = false; };
  }, [adapter, refresh, read]);

  const selectEngine = (kind: ProductionEngineKind) => {
    if (fixed || kind === adapter) return;
    setCatalog(undefined);
    setRefresh(0);
    setChoice(undefined);
    setQuery('');
    setPreferred(kind === current.adapter ? current.effort : profiles?.[scope(kind)]?.effort);
    setAdapter(kind);
  };
  const reload = () => { if (catalog) { setCatalog(undefined); setRefresh(v => v + 1); } };
  const search = (text: string) => {
    setQuery(text.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100));
    setChoice(undefined);
  };
  const options = (catalog?.models ?? []).filter(m => (m.id + ' ' + m.label).toLowerCase().includes(query.toLowerCase()));
  const selected = options.findIndex(m => choice ? m.id === choice :
    m.id === initial?.model || (!!initial?.model && Object.values(m.variants ?? {}).includes(initial.model)));
  const index = selected < 0 && query ? 0 : selected;
  const row = options[index];
  const start = Math.max(0, Math.min(index - Math.floor(capacity / 2), options.length - capacity));
  const move = (n: number) => {
    if (!options.length) return;
    const next = Math.max(0, Math.min(options.length - 1, index < 0 ? 0 : index + n));
    setChoice(options[next]!.id);
  };
  const efforts = row?.efforts ?? [];
  const needsLevel = !!preferred && !!efforts.length && !efforts.includes(preferred);
  const level = needsLevel ? undefined : preferred && efforts.includes(preferred) ? preferred : row?.defaultEffort ?? efforts[0] ?? initial?.effort;
  const exact = row && (level ? row.variants?.[level] ?? row.id : row.id);
  const prefix = consult ? '/consult ' + id + ' --adapter ' + adapter + ' --model' : '/model ' + (profile ? 'default ' : 'set ') + id + (fixed ? '' : ' ' + adapter);
  const save = () => {
    if (!exact || needsLevel) return;
    apply(prefix + ' ' + exact + (level ? ' --effort ' + level : '') + (consult ? ' ' : ''), !!consult);
  };
  const manual = () => apply(prefix + ' ' + (exact ?? initial?.model ?? '') + (level ? ' --effort ' + level : ''), true);
  const inherit = () => apply(consult ? '/consult ' + id + ' ' : profile ? prefix : '/model inherit ' + id, !!consult);
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.escape || (key.ctrl && input === 'c')) close();
    else if (key.ctrl && input === 'r') reload();
    else if (key.ctrl && input === 'e') manual();
    else if (key.ctrl && input === 'u') search('');
    else if (key.tab) selectEngine(engines[(engines.indexOf(adapter as typeof engines[number]) + 1) % engines.length]!);
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1);
    else if (key.pageDown || key.pageUp) move(key.pageDown ? capacity : -capacity);
    else if (key.leftArrow || key.rightArrow) {
      if (!efforts.length) return;
      if (!level) { setPreferred(key.rightArrow ? efforts[0] : efforts.at(-1)); return; }
      setPreferred(efforts[(efforts.indexOf(level) + (key.rightArrow ? 1 : -1) + efforts.length) % efforts.length]);
    } else if (key.return && key.eventType !== 'repeat') save();
    else if (key.delete || key.backspace) search(Array.from(query).slice(0, -1).join(''));
    else if (input && !key.ctrl && !key.meta) search(query + input);
  });
  usePaste(text => search(query + text));

  const button = (label: string, click: () => void, confirmId?: string, tone?: string) =>
    <Button key={label} bind={bind} label={label} click={click} confirmId={confirmId} tone={tone} />;
  const segment = (label: string, click: () => void, on: boolean) =>
    <Segment key={label} bind={bind} label={label} click={click} selected={on} />;
  const hint = !catalog ? '正在读取本机模型目录…' : catalog.status === 'missing' ? '本机未安装此引擎' :
    catalog.status === 'unavailable' ? '目录暂不可用，按 Ctrl+R 重试或 Ctrl+E 手动输入' :
    catalog.status === 'stale' ? '刷新失败，暂时使用上次的目录' : !options.length ? '未找到匹配的模型' :
    !row ? '当前型号未列出，请选择或保留原配置' : needsLevel ? '该型号不支持 ' + preferred + '，请选择强度' : (index + 1) + ' / ' + options.length + ' · ' + row.label;
  return <Box flexDirection="column" width={cols} height={rows} paddingX={1}>
    <Box height={1} columnGap={2}><Brand />
      <Text bold wrap="truncate-end">{fit((consult ? '邀请审阅者' : profile ? '编辑预设' : '更换型号') + ' · ' + (profile ? presetLabel(id) : id), cols - 12)}</Text>
    </Box>
    <Box height={1} columnGap={1} overflow="hidden">
      {fixed ? <Text bold color="cyan">{title(adapter)}</Text> :
        engines.map(k => segment(short(k), () => selectEngine(k), k === adapter))}
      <Box flexGrow={1} />
      {/* Narrow, Ctrl+R and Ctrl+E stand in for the first two. */}
      <Box height={1} columnGap={2}>{cols >= 56 && button('刷新', reload)}{cols >= 56 && button('手动', manual)}{button('返回', close)}</Box>
    </Box>
    <Text wrap="truncate-end" dimColor>{fit('当前 · ' + (off ? '已关闭' : [current.model, current.effort].filter(Boolean).join(' · ')), width)}</Text>
    <Text wrap="truncate-end"><Text color="cyan">{'搜索 › '}</Text>
      {query ? fit(query, width - 7) : <Text dimColor>{fit('直接输入名称或型号', width - 7)}</Text>}</Text>
    <Box height={capacity + 2} flexDirection="column" borderStyle="round" borderColor="gray"
      ref={bind({ wheel: direction => move(-direction) })}>
      {options.slice(start, start + capacity).map((m, i) => {
        const on = i + start === index;
        return <Box height={1} key={m.id} ref={bind({ click: () => setChoice(m.id) })}>
          <Text color={on ? 'black' : undefined} backgroundColor={on ? 'cyan' : undefined} bold={on}>
            {fit((on ? ' › ' : '   ') + m.id, width - (width > 55 ? 24 : 0))}
            {width > 55 && <Text dimColor={!on}>{fit('  ' + m.label, 24)}</Text>}
          </Text>
        </Box>;
      })}
    </Box>
    <Text color={catalog?.status === 'ready' ? 'gray' : 'yellow'} wrap="truncate-end">{fit(hint, width)}</Text>
    <Box height={1} columnGap={1} overflow="hidden">
      {efforts.length ? <>{cols >= 50 && <Text dimColor>强度</Text>}{efforts.map(e => segment(e, () => setPreferred(e), e === level))}</> :
        <Text dimColor>{row ? '引擎未列出可选强度' : '思考强度随型号变化'}</Text>}
    </Box>
    <Text color="green" wrap="truncate-end">{fit(exact ? '选定 · ' + [exact, level].filter(Boolean).join(' · ') : '未选择新型号', width)}</Text>
    <Box height={1} columnGap={2}>
      {exact && !needsLevel && button(consult ? 'Enter 写审阅要求' : 'Enter 保存设置', save, prefix + ':' + exact + ':' + level, 'green')}
      {!fixed && button(consult ? '项目预设' : profile ? '跟随引擎' : '跟随预设', inherit, 'inherit:' + prefix)}
      {profile && id === 'cyberPolicy' && !off && button('不换引擎', () => apply('/model default ' + id + ' off', false), 'off:' + id)}
      {button('Esc 取消', close, undefined, 'gray')}
    </Box>
    <Hints width={width} items={[['↑↓', '型号'], ['←→', '强度'], ['Tab', '引擎'], ['Ctrl+E', '手动输入'], ['Ctrl+R', '刷新']]} />
  </Box>;
}
