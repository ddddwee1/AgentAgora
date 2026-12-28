#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { exchangeAdmin, exchangeHelp } from './exchange.js';
import { ExchangeStore, exchangeServer } from '@agora/core/knowledge';

// Accounts and backups need filesystem administration on the host. Never print a token.
const help = [exchangeHelp, 'agora-knowledge serve <state> [port]'].join('\n');
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function serve([directory, portText, ...extra]: string[]) {
  if (!directory || extra.length) throw new Error(help);
  const port = Number(portText ?? 8789);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(help);
  const home = resolve(directory);
  const path = join(home, 'exchange.sqlite');
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error('请先初始化知识服务：agora-knowledge exchange init ' + directory);
  if (!existsSync(path + '.purges') || !lstatSync(path + '.purges').isFile()) throw new Error('缺少清除清单');
  const store = new ExchangeStore(path);
  const container = process.env.AGORA_KNOWLEDGE_CONTAINER === '1';
  const ui = container ? '/srv/public' : join(dirname(realpathSync(process.argv[1]!)), '..', 'knowledge-ui');
  const server = exchangeServer(store, home, ui);
  server.on('close', () => store.close());
  const host = container ? '0.0.0.0' : '127.0.0.1';
  server.listen(port, host, () => console.log('Listening on ' + host + ':' + port));
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

process.umask(0o077);
const args = process.argv.slice(2);
async function main() {
  if (args[0] === 'exchange') return print(await exchangeAdmin(args.slice(1)));
  if (args[0] === 'serve') return serve(args.slice(1));
  if (!args.length || args[0] === 'help' || args[0] === '--help') return console.log(help);
  throw new Error(help);
}
main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
