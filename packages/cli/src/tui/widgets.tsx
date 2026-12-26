import React from 'react';
import { Box, Text } from 'ink';
import type { BindMouse } from './mouse.js';
import { displayWidth } from './text-width.js';

export interface ButtonProps {
  bind: BindMouse;
  label: string;
  click: () => void;
  confirmId?: string;
  tone?: string;
  selected?: boolean;
}

/** A label that starts with the key that does the same, such as `a 允许一次`. */
const KEYED = /^([!-~]|Enter|Esc|Tab) (\S.*)$/;

/**
 * A control on one row. With a key it reads as a key hint: the key in colour, then what it does. Without one it is
 * underlined, as a link. A selected control is a filled chip.
 */
export function Button({ bind, label, click, confirmId, tone = 'cyan', selected = false }: ButtonProps) {
  const keyed = KEYED.exec(label);
  return (
    <Box height={1} flexShrink={0} ref={bind({ click, confirmId })}>
      {selected ? <Text bold color="black" backgroundColor={tone}>{' ' + label + ' '}</Text>
        : keyed ? <Text><Text bold color={tone}>{keyed[1]}</Text><Text dimColor={tone === 'gray'}>{' ' + keyed[2]}</Text></Text>
        : <Text color={tone} underline>{label}</Text>}
    </Box>
  );
}

/** One of a row of choices: the chosen one is filled, the others keep their place. */
export function Segment({ bind, label, click, selected = false, tone = 'cyan' }: Omit<ButtonProps, 'confirmId'>) {
  const keyed = KEYED.exec(label);
  return (
    <Box height={1} flexShrink={0} ref={bind({ click })}>
      {selected ? <Text bold color="black" backgroundColor={tone}>{' ' + label + ' '}</Text>
        : <Text>{' '}{keyed ? <><Text dimColor>{keyed[1]}</Text>{' ' + keyed[2]}</> : label}{' '}</Text>}
    </Box>
  );
}

export function Brand() {
  return <Box flexShrink={0}><Text backgroundColor="cyan" color="black" bold> AGORA </Text></Box>;
}

/** Key hints for the bottom row: the key in bold, what it does dimmed. A hint that does not fit is left out whole. */
export function Hints({ items, width = Infinity }: { items: ReadonlyArray<readonly [string, string]>; width?: number }) {
  let used = 0;
  const shown = items.filter(([key, label], i) => {
    const size = displayWidth(key + ' ' + label) + (i ? 3 : 0);
    if (used + size > width) { used = Infinity; return false; }
    used += size;
    return true;
  });
  return <Text wrap="truncate-end">{shown.map(([key, label], i) =>
    <Text key={i}>{i ? '   ' : ''}<Text bold>{key}</Text><Text dimColor>{' ' + label}</Text></Text>)}</Text>;
}

/** The width that a row of buttons takes. */
export const buttonsWidth = (labels: readonly string[], gap: number, width: (text: string) => number) =>
  labels.reduce((sum, label, i) => sum + width(label) + (i ? gap : 0), 0);
