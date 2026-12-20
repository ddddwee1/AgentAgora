import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const bin = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));

it.skipIf(process.env.AGORA_RUN_LIVE_PROBES !== '1')('AGY self-assigns an edit and Codex reads the delivered file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agora-live-'));
  const cwd = join(home, 'repo');
  const env = { ...process.env, AGORA_HOME: join(home, 'state'), AGORA_COMMONS_DIR: join(home, 'commons') };
  const cli = (...args: string[]) => run(process.execPath, [bin, '--workspace', 'probe', ...args], { cwd, env, timeout: 180_000 });
  try {
    await run('git', ['init', '-q', '-b', 'main', cwd]);
    writeFileSync(join(cwd, 'agora.config.yaml'), JSON.stringify({
      chief: { adapter: 'agy-acp', model: process.env.AGORA_LIVE_AGY_MODEL },
      projects: { main: { rootDir: '.', pm: null, workers: { reviewer: {
        adapter: 'codex-app-server', model: process.env.AGORA_LIVE_CODEX_MODEL,
      } } } },
    }));
    await cli('init');
    const marker = randomBytes(8).toString('hex');
    const edit = await cli('auto', '--json', '请亲自新建 proof.txt，仅写入 ' + marker + '。无需提交、联网或请人协助。');
    expect(JSON.parse(edit.stdout)).toMatchObject({status:'succeeded',deliveries:[{assignee:'chief'}]});
    expect(readFileSync(join(cwd,'proof.txt'),'utf8').trim()).toBe(marker);
    const check = await cli('auto', '--project', 'main', '--worker', 'reviewer', '--read-only', '--json',
      '只读本地 proof.txt，原样返回文件中的唯一一行。');
    expect(JSON.parse(check.stdout)).toMatchObject({status:'succeeded',deliveries:[{assignee:'main/reviewer'}]});
    expect(check.stdout).toContain(marker);
    expect(edit.stdout+check.stdout).not.toContain('[[agora:done:');
  } finally {
    await cli('daemon', 'stop').catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
}, 400_000);
