import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { descendants, killSurvivors } from '../process-tree.js';

/** A command below a parent that never collects it. The parent becomes `sleep` once the command runs. */
async function neglected(command: string) {
  const parent = spawn('/bin/sh', ['-c', '"$0" 60 & exec sleep 60', command], { stdio: 'ignore' });
  onTestFinished(() => { parent.kill('SIGKILL'); });
  const found = await vi.waitFor(async () => {
    const list = await descendants(parent.pid!);
    expect(list).toHaveLength(1);
    return list![0]!;
  }, { timeout: 5000 });
  return { parent: parent.pid!, found };
}

it('ends a command by its number and start time, and leaves another process with that number alone', async () => {
  const { parent, found } = await neglected('sleep');
  expect(found.parent).toBe(parent);
  expect(await killSurvivors([{ ...found, started: 'another time' }])).toBe(true);
  expect(await descendants(parent)).toEqual([found]);
  process.kill(found.pid, 'SIGKILL');
});

it.runIf(process.platform === 'linux')('counts a command as ended that only waits for its parent, whatever its name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agora-tree-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const odd = join(dir, 'a) S 1 (b');
  copyFileSync('/bin/sleep', odd);
  const { parent, found } = await neglected(odd);
  expect(found.parent).toBe(parent);
  expect(await killSurvivors([found])).toBe(true);
  // Its number is still taken.
  expect(() => process.kill(found.pid, 0)).not.toThrow();
  expect(await descendants(parent)).toEqual([]);
});
