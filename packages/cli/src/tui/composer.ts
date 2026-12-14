import { useState } from 'react';
import type { Key } from 'ink';
import { charDisplayWidth, displayWidth, truncateToDisplayWidth } from './text-width.js';

export type Intent = 'chat' | 'run' | 'message' | 'setup' | 'answer' | 'command';

export interface Draft {
  intent: Intent;
  target: string;
  text: string;
  cursor: number;
  inputId?: string;
}

const labels: Record<Intent, string> = {
  chat: 'Chief', run: '执行', message: '消息', setup: '配置', answer: '回答', command: '命令',
};

const hints: Record<Intent, string> = {
  chat: '向 Chief 提问，或描述要完成的工作',
  run: '输入目标和验收要求',
  message: '给这位成员补充指令',
  setup: '描述团队分工，留空则自动分析目录',
  answer: '输入答复',
  command: '输入命令',
};

export function draftLine(draft: Draft, width: number) {
  const label = draft.intent === 'message' ? '@' + draft.target : labels[draft.intent];
  const prefix = truncateToDisplayWidth(label, Math.min(22, Math.floor(width / 3))) + ' › ';
  const remaining = Math.max(1, width - displayWidth(prefix) - 1);
  const chars = Array.from(draft.text);
  let start = draft.cursor;
  let used = 0;
  const widths = (i: number) => charDisplayWidth(chars[i]!.codePointAt(0)!);
  while (start > 0 && used + widths(start - 1) <= remaining) used += widths(--start);
  const before = chars.slice(start, draft.cursor).join('');
  const after = truncateToDisplayWidth(chars.slice(draft.cursor).join(''), remaining - used);
  return {
    prefix, before, after,
    hint: draft.text ? '' : truncateToDisplayWidth(hints[draft.intent], remaining),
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
  const text = value.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
  const edited = chars.slice(0, draft.cursor).join('') + text + chars.slice(draft.cursor).join('');
  return { ...draft, text: edited, cursor: draft.cursor + Array.from(text).length };
}

export function useComposer(
  onSubmit: (line: string, agent: string) => void,
  chief: string,
  focused: string,
  question?: string,
  previous?: Draft,
) {
  const [draft, setDraft] = useState<Draft | null>(previous ?? null);
  const begin = (intent: Intent, initial?: string) => {
    setDraft(old => {
      const text = initial ?? (old?.intent === 'command' ? '' : old?.text ?? '');
      const target = intent === 'chat' || intent === 'run' || intent === 'setup' ? chief : focused;
      return { intent, target, text, cursor: Array.from(text).length, inputId: intent === 'answer' ? question : undefined };
    });
  };
  const cancel = () => setDraft(null);
  const send = () => {
    if (!draft) return;
    const text = draft.text.trim();
    if (!text && draft.intent !== 'setup') { cancel(); return; }
    const prefix: Record<Intent, string> = {
      chat: '', run: '/run ', command: '', message: '/message ' + draft.target + ' ',
      setup: '/setup --dry-run ', answer: '/answer ' + draft.inputId + ' ',
    };
    cancel();
    onSubmit(prefix[draft.intent] + text, draft.target);
  };
  const keypress = (input: string, key: Key) => {
    if (key.escape || (key.ctrl && input === 'c')) { cancel(); return; }
    if (key.return) { send(); return; }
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
      return input && !key.ctrl && !key.meta ? insert(old, input) : old;
    });
  };
  const paste = (text: string) => setDraft(old =>
    insert(old ?? { intent: 'chat', target: chief, text: '', cursor: 0 }, text));
  const move = (cursor: number) => setDraft(old => old && { ...old, cursor });
  return { draft, begin, keypress, send, cancel, paste, move };
}
