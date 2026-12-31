import { readdirSync, readFileSync } from 'node:fs';

type State = 'live' | 'gone' | 'unknown';

// Signal zero is only a probe, including when the group came from a previous daemon.
function probe(pid:number):State {
  try { process.kill(-pid,0); return 'live'; }
  catch (error) { return (error as NodeJS.ErrnoException).code==='ESRCH' ? 'gone' : 'unknown'; }
}

function member(id:string,pgid:number):State|undefined {
  const path='/proc/'+id+'/';
  const classify=(group:string,state:string) => Number(group)!==pgid ? undefined :
    state==='Z' || state==='X' || state==='x' ? 'gone' : 'live';
  try {
    const stat=readFileSync(path+'stat','utf8');
    // A process name may contain spaces and closing parentheses.
    const fields=/^\) (\S) \d+ (\d+) /.exec(stat.slice(stat.lastIndexOf(')')));
    if (fields) return classify(fields[2]!,fields[1]!);
  } catch (error) {
    if (vanished(error)) return;
  }
  // A restricted stat on an unrelated process must not mask a zombie-only
  // group. The first NSpgid uses the PID namespace of this procfs mount.
  try {
    const status=readFileSync(path+'status','utf8');
    const group=/^NSpgid:\s*(\d+)/m.exec(status)?.[1];
    const state=/^State:\s*(\S)/m.exec(status)?.[1];
    if (group && Number(group)!==pgid) return;
    if (group && state) return classify(group,state);
  } catch (error) {
    if (vanished(error)) return;
  }
  return 'unknown';
}

function vanished(error:unknown) {
  const code=(error as NodeJS.ErrnoException).code;
  return code==='ENOENT' || code==='ESRCH';
}

export function groupState(pid:number):State {
  if (!Number.isSafeInteger(pid) || pid<=1 || process.platform==='win32') return 'unknown';
  const initial=probe(pid);
  if (initial!=='live' || process.platform!=='linux') return initial;
  if (member(String(pid),pid)==='live') return 'live';
  let dead=false, uncertain=false;
  try {
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const state=member(id,pid);
      if (state==='live') return 'live';
      if (state==='gone') dead=true;
      if (state==='unknown') uncertain=true;
    }
  } catch { uncertain=true; }
  // Linux kill(0) sees zombies. With an incomplete/empty snapshot the last
  // member may have been reaped during the scan. Only ESRCH confirms this.
  if (dead && !uncertain) return 'gone';
  return probe(pid)==='gone' ? 'gone' : 'unknown';
}

export const groupAlive=(pid:number)=>groupState(pid)!=='gone';
