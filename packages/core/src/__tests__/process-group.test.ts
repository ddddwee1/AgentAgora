import { afterEach, expect, it, vi } from 'vitest';
import { groupAlive, liveProcessCounts } from '../runtime/process-group.js';

const files=vi.hoisted(()=>new Map<string,string>());
vi.mock('node:fs',()=>({
  readdirSync:()=>[...new Set([...files.keys()].map(path=>path.split('/')[2]!))],
  readFileSync:(path:string)=>{
    const value=files.get(path);
    if (value===undefined || value==='denied')
      throw Object.assign(Error(),{code:value===undefined?'ENOENT':'EACCES'});
    return value;
  },
}));

function linux() {
  const kill=vi.fn(()=>true);
  vi.stubGlobal('process',Object.create(process,{platform:{value:'linux'},kill:{value:kill}}));
  return kill;
}
afterEach(()=>{vi.unstubAllGlobals();files.clear()});

it('probes again if the last member was reaped between signal zero and reading procfs',()=>{
  const kill=linux();
  kill.mockReturnValueOnce(true).mockImplementationOnce(()=>{throw Object.assign(Error(),{code:'ESRCH'})});
  expect(groupAlive(234)).toBe(false);
  expect(kill.mock.calls).toEqual([[-234,0],[-234,0]]);
  expect(groupAlive(234)).toBe(true); // Empty snapshot with a group still present.
});

it('ignores unrelated inaccessible stat entries only with independent group evidence',()=>{
  linux();
  files.set('/proc/235/stat','235 (orphan) ) Z 1 234 234 0');
  files.set('/proc/236/stat','236 (dead) X 1 234 234 0');
  files.set('/proc/99/stat','denied');
  files.set('/proc/99/status','State:\tS (sleeping)\nNSpgid:\t90\t234\n');
  expect(groupAlive(234)).toBe(false);
  expect(liveProcessCounts([234,90])).toEqual(new Map([[234,0],[90,1]]));
  files.set('/proc/99/status','denied');
  expect(groupAlive(234)).toBe(true);
  expect(liveProcessCounts([234]).has(234)).toBe(false);
  files.set('/proc/99/stat','');
  files.set('/proc/99/status','State:\tS (sleeping)\nNSpgid:\t234\n');
  expect(groupAlive(234)).toBe(true);
  files.set('/proc/99/stat','99 (still running) R 1 234 234 0');
  expect(groupAlive(234)).toBe(true);
});

it('does not infer an exit from an invalid group or a permission error',()=>{
  const kill=linux();
  expect(groupAlive(0)).toBe(true);
  expect(groupAlive(1)).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  kill.mockImplementation(()=>{throw Object.assign(Error(),{code:'EPERM'})});
  expect(groupAlive(234)).toBe(true);
});
