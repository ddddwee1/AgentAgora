import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { AgyAcpAdapter, ClaudeCodeAdapter, CodexAppServerAdapter } from '@agora/adapters';

export function installed(binary:string) {
  return (process.env.PATH??'').split(delimiter).some(dir=>{
    try {accessSync(join(dir,binary),constants.X_OK);return true;} catch {return false;}
  });
}

export function installedProviders() {
  return {
    ...(installed('codex') ? { 'codex-app-server': new CodexAppServerAdapter() } : {}),
    ...(installed('agy') ? { 'agy-acp': new AgyAcpAdapter() } : {}),
    ...(installed('claude') ? { 'claude-code': new ClaudeCodeAdapter() } : {}),
  };
}
