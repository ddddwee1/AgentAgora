import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

type State = 'live' | 'gone' | 'unknown';

// Signal zero is only a probe, including when the group came from a previous daemon.
function probe(pid:number):State {
  try { process.kill(-pid,0); return 'live'; }
  catch (error) { return (error as NodeJS.ErrnoException).code==='ESRCH' ? 'gone' : 'unknown'; }
}

function member(id:string) {
  const path='/proc/'+id+'/';
  const classify=(group:string,state:string) => ({group:Number(group),dead:/^[ZXx]$/.test(state)});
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
  const leader=member(String(pid));
  if (leader && leader!=='unknown' && leader.group===pid && !leader.dead) return 'live';
  let dead=false, uncertain=false;
  try {
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const entry=member(id);
      if (entry==='unknown') uncertain=true;
      else if (entry?.group===pid) {
        if (!entry.dead) return 'live';
        dead=true;
      }
    }
  } catch { uncertain=true; }
  // Linux kill(0) sees zombies. With an incomplete/empty snapshot the last
  // member may have been reaped during the scan. Only ESRCH confirms this.
  if (dead && !uncertain) return 'gone';
  return probe(pid)==='gone' ? 'gone' : 'unknown';
}

export const groupAlive=(pid:number)=>groupState(pid)!=='gone';

// Diagnostic sample only. Do not use a count as evidence to release a lease.
// Read only group and state; never fetch a process command line.
export function liveProcessCounts(pids:number[]) {
  const counts=new Map<number,number>(pids.map(pid=>[pid,0]));
  if (!counts.size) return counts;
  const add=(group:number)=>{if (counts.has(group)) counts.set(group,counts.get(group)!+1)};
  try {
    if (process.platform==='linux') {
      for (const id of readdirSync('/proc')) {
        if (!/^\d+$/.test(id)) continue;
        const entry=member(id);
        if (entry==='unknown') return new Map<number,number>();
        if (entry && !entry.dead) add(entry.group);
      }
    } else if (process.platform==='darwin') {
      const rows=execFileSync('/bin/ps',['-axo','pgid=,state='],{encoding:'utf8',timeout:1000,stdio:['ignore','pipe','ignore']});
      for (const row of rows.trim().split('\n')) {
        const [group,state]=row.trim().split(/\s+/);
        if (group && state && !/^[ZXx]/.test(state)) add(Number(group));
      }
    } else counts.clear();
  } catch { counts.clear(); }
  for (const [pid,count] of counts) if (!count && groupState(pid)!=='gone') counts.delete(pid);
  return counts;
}
