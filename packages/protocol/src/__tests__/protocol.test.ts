import { describe, expect, it } from 'vitest';
import {
  formatAgentActorKey,
  formatUserActorKey,
  parseAgoraConfig,
} from '../index.js';

describe('@agora/protocol', () => {
  it('applies role concurrency defaults without a turn or duration cap', () => {
    const cfg = parseAgoraConfig({});
    expect(cfg.runtime.concurrency).toEqual({ interaction: 3, execution: 12 });
    expect(cfg.runtime.maxResidentProcesses).toBe(16);
    expect(cfg.runtime).not.toHaveProperty('fileIsolationMode');
    expect(cfg.runtime).not.toHaveProperty('defaultPermissionMode');
    expect(cfg.runtime).not.toHaveProperty('waveBudget');
    // Files of earlier releases name the mode. One that asked for approvals says so instead of being ignored.
    expect(()=>parseAgoraConfig({runtime:{defaultPermissionMode:'yolo'}})).not.toThrow();
    for (const defaultPermissionMode of ['plan','ask','auto-edit'])
      expect(()=>parseAgoraConfig({runtime:{defaultPermissionMode}})).toThrow(/审批模式已移除/);
    expect(()=>parseAgoraConfig({runtime:{fileIsolationMode:'strict'}})).toThrow();
    // A workspace is one directory now. The teams of earlier files are left to the workspace to explain.
    const old = parseAgoraConfig({projects:{p:{root:'.'}},defaults:{pm:{adapter:'agy-acp'}}});
    expect(old).not.toHaveProperty('projects');
    expect(old.defaults).not.toHaveProperty('pm');
  });

  it('normalizes agent and user actor keys', () => {
    expect(formatAgentActorKey('p1/w1-codex')).toBe('agent:p1/w1-codex');
    expect(formatUserActorKey('operator')).toBe('user:operator');
    expect(() => formatAgentActorKey('bad id')).toThrow();
  });
});
