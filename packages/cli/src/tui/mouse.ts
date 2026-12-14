import { useEffect, useRef } from 'react';
import { type DOMElement, measureElement, useStdin, useStdout } from 'ink';

const enableMouse = '\x1b[?1006h\x1b[?1000h';
const disableMouse = '\x1b[?1000l\x1b[?1006l';
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';

export type Pointer = { x: number; y: number; kind: 'down' | 'up' | 'scrollUp' | 'scrollDown' };

/** Observe the raw stream alongside Ink. Ink consumes CSI sequences before useInput. */
export function mouseDecoder(emit: (pointer: Pointer) => void) {
  let sequence = '';
  let pasting = false;
  return (chunk: string | Buffer) => {
    for (const c of chunk.toString()) {
      if (c === '\x1b') sequence = c;
      else if (!sequence) continue;
      else sequence += c;

      if (sequence === pasteStart || sequence === pasteEnd) {
        pasting = sequence === pasteStart;
        sequence = '';
      } else if (pasteStart.startsWith(sequence) || pasteEnd.startsWith(sequence)) {
        continue;
      } else if (!pasting && sequence.length < 32 && /^\x1b\[<[\d;]*$/.test(sequence)) {
        continue;
      } else {
        const match = !pasting && /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(sequence);
        sequence = '';
        if (!match) continue;
        const button = Number(match[1]);
        const x = Number(match[2]) - 1;
        const y = Number(match[3]) - 1;
        if (x < 0 || y < 0) continue;
        if (button === 0) emit({ x, y, kind: match[4] === 'M' ? 'down' : 'up' });
        if ((button === 64 || button === 65) && match[4] === 'M') {
          emit({ x, y, kind: button === 64 ? 'scrollUp' : 'scrollDown' });
        }
      }
    }
  };
}

type Actions = {
  click?: (column: number) => void;
  wheel?: (direction: number) => void;
  /** Mutating actions need a press and release on the same control and request. */
  confirmId?: string;
};

export type BindMouse = (actions: Actions) => (element: DOMElement | null) => void;

export function useMouse(enabled: boolean): BindMouse {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const targets = useRef(new Map<DOMElement, Actions>());

  useEffect(() => {
    if (!enabled) return;
    let pressed: string | undefined;
    const observe = mouseDecoder(({ x, y, kind }) => {
      const down = pressed;
      pressed = undefined;
      const wheel = kind === 'scrollUp' || kind === 'scrollDown';
      for (const [node, actions] of targets.current) {
        if (wheel ? !actions.wheel : !actions.click) continue;
        const rect = measureElement(node);
        if (x < rect.x || y < rect.y || x >= rect.x + rect.width || y >= rect.y + rect.height) continue;
        if (wheel) actions.wheel!(kind === 'scrollUp' ? 1 : -1);
        else if (actions.confirmId) {
          if (kind === 'down') pressed = actions.confirmId;
          else if (down === actions.confirmId) actions.click!(x - rect.x);
        } else if (kind === 'down') actions.click!(x - rect.x);
        return;
      }
    });
    const restore = () => { if (stdout.writable) stdout.write(disableMouse); };
    stdin.on('data', observe);
    process.once('exit', restore);
    stdout.write(enableMouse);
    return () => {
      stdin.off('data', observe);
      process.off('exit', restore);
      restore();
    };
  }, [stdin, stdout, enabled]);

  return actions => element => {
    if (!element) return;
    targets.current.set(element, actions);
    return () => { targets.current.delete(element); };
  };
}
