import { useRef, useState } from 'react';
import type { Key } from 'ink';
import { trimMessage } from '@agora/core';
import type { OrgTreeNode } from './org-tree.js';
import { charDisplayWidth, displayWidth, truncateToDisplayWidth } from './text-width.js';

export type Intent = 'auto' | 'message' | 'setup' | 'answer' | 'command';

export interface Draft {
  intent: Intent;
  target: string;
  text: string;
  cursor: number;
  inputId?: string;
}

const labels: Record<Intent, string> = {
  auto: 'Chief', message: '消息', setup: '配置', answer: '回答', command: '命令',
};

const hints: Record<Intent, string> = {
  auto: '输入要求，@ 可指定其他成员',
  message: '给这位成员补充指令',
  setup: '描述团队分工，留空则自动分析目录',
  answer: '输入答复',
  command: '输入命令',
};

function recipient(draft: Draft, nodes: readonly OrgTreeNode[]) {
  const mention = draft.intent === 'auto' && /^@(\S+)\s/.exec(draft.text.trimStart())?.[1]?.toLowerCase();
  if (!mention) return draft.target;
  const exact = nodes.find(n => n.active && n.agentId.toLowerCase() === mention);
  const matches = nodes.filter(n => n.active && n.agentId.split('/').at(-1)?.toLowerCase() === mention);
  return exact?.agentId ?? (matches.length === 1 ? matches[0]!.agentId : draft.target);
}

export function draftLine(draft: Draft, width: number, nodes: readonly OrgTreeNode[]) {
  const target = recipient(draft, nodes);
  const busy = nodes.some(n => n.agentId === target && n.running);
  const label = draft.intent === 'auto' ? (busy ? '补充 · ' : '') + (target === 'chief' ? 'Chief' : target)
    : draft.intent === 'message' ? '@' + draft.target : labels[draft.intent];
  const prefix = truncateToDisplayWidth(label, Math.min(22, Math.floor(width / 3))) + ' › ';
  const remaining = Math.max(1, width - displayWidth(prefix) - 1);
  // One line on the screen. A line break shows as a sign and counts as one character, like everything else.
  const chars = Array.from(draft.text, char => char === '\n' ? '↵' : char === '\t' ? ' ' : char);
  let start = draft.cursor;
  let used = 0;
  const widths = (i: number) => charDisplayWidth(chars[i]!.codePointAt(0)!);
  while (start > 0 && used + widths(start - 1) <= remaining) used += widths(--start);
  const before = chars.slice(start, draft.cursor).join('');
  const after = truncateToDisplayWidth(chars.slice(draft.cursor).join(''), remaining - used);
  return {
    prefix, before, after,
    hint: draft.text ? '' : truncateToDisplayWidth(draft.intent === 'auto' && busy ? '补充到当前轮次' : hints[draft.intent], remaining),
    cursorAt(column: number) {
      let index = start;
      let x = displayWidth(prefix);
      while (index < chars.length && x + (index >= draft.cursor ? 1 : 0) + widths(index) <= column) {
        x += widths(index++);
      }
      return index;
    },
  };
}

function insert(draft: Draft, value: string): Draft {
  const chars = Array.from(draft.text);
  const text = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const edited = chars.slice(0, draft.cursor).join('') + text + chars.slice(draft.cursor).join('');
  return { ...draft, text: edited, cursor: draft.cursor + Array.from(text).length };
}

export function useComposer(
  onSubmit: (line: string, agent: string, restore: () => boolean) => void,
  chief: string,
  focused: string,
  nodes: readonly OrgTreeNode[],
  question?: string,
  previous?: Draft,
) {
  const [draft, setDraft] = useState<Draft | null>(previous ?? null);
  const latest = useRef(draft);
  latest.current = draft;
  const begin = (intent: Intent, initial?: string) => {
    setDraft(old => {
      const text = initial ?? (old?.intent === 'command' ? '' : old?.text ?? '');
      const target = intent === 'setup' ? chief : focused;
      return { intent, target, text, cursor: Array.from(text).length, inputId: intent === 'answer' ? question : undefined };
    });
  };
  const cancel = () => setDraft(null);
  const send = () => {
    if (!draft) return;
    const text = /^\s*[@/]/.test(draft.text) ? draft.text.trim() : trimMessage(draft.text);
    if (!text && draft.intent !== 'setup') { cancel(); return; }
    const target = recipient(draft, nodes);
    const prefix: Record<Intent, string> = {
      auto: target === chief || /^[@/]/.test(text) ? '' : '@' + target + ' ', command: '', message: '/message ' + draft.target + ' ',
      setup: '/setup --dry-run ', answer: '/answer ' + draft.inputId + ' ',
    };
    // In these modes everything typed is the message, including quotes and words that look like options.
    const verbatim = prefix[draft.intent].startsWith('/') && /--|^["'\s]/.test(text) ? '-- ' : '';
    cancel();
    onSubmit(prefix[draft.intent] + verbatim + text, target, () => {
      if (latest.current) return false;
      setDraft(draft);
      return true;
    });
  };
  const keypress = (input: string, key: Key) => {
    if (key.escape || (key.ctrl && input === 'c')) { cancel(); return; }
    if (key.return && !key.meta && !key.shift) { send(); return; }
    if (key.return) input = '\n';
    setDraft(old => {
      if (!old) return null;
      const chars = Array.from(old.text);
      const { cursor } = old;
      if (key.ctrl && input === 'u') return { ...old, text: '', cursor: 0 };
      if (key.home || (key.ctrl && input === 'a')) return { ...old, cursor: 0 };
      if (key.end || (key.ctrl && input === 'e')) return { ...old, cursor: chars.length };
      if (key.leftArrow) return { ...old, cursor: Math.max(0, cursor - 1) };
      if (key.rightArrow) return { ...old, cursor: Math.min(chars.length, cursor + 1) };
      if (key.backspace || key.delete) {
        const at = key.backspace ? cursor - 1 : cursor;
        if (at < 0 || at >= chars.length) return old;
        chars.splice(at, 1);
        return { ...old, text: chars.join(''), cursor: at };
      }
      return input && (key.return || (!key.ctrl && !key.meta)) ? insert(old, input) : old;
    });
  };
  const paste = (text: string) => setDraft(old =>
    insert(old ?? { intent: 'auto', target: focused, text: '', cursor: 0 }, text));
  const move = (cursor: number) => setDraft(old => old && { ...old, cursor });
  return { draft, begin, keypress, send, cancel, paste, move };
}
