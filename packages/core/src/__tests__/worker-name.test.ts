// A member named in a submission: by its whole name, or by the last part of a name like `main/gpt`.
import { describe, expect, it, vi } from 'vitest';
import { UserWorkspace } from '../workspace.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

describe('naming the member of a submission', () => {
  it('finds a member by its whole name and one named by Chief by its short name', async () => {
    const env = makeGitWorkspace();
    addWorker(env.org, 'bare');
    addWorker(env.org, 'main/named');
    vi.spyOn(env.org, 'isAgentBusy').mockReturnValue(true);
    const told: string[] = [];
    vi.spyOn(env.org, 'intervene').mockImplementation(async (_actor, agentId, text) => {
      told.push(agentId + ': ' + text);
      return { status: 'accepted' } as never;
    });
    const user = new UserWorkspace(env.org);
    await user.submit('user:cli', 'one', { text: '@bare check it' });
    await user.submit('user:cli', 'two', { text: '@named check it' });
    await user.submit('user:cli', 'three', { text: '@main/named check it' });
    expect(told).toEqual(['bare: check it', 'main/named: check it', 'main/named: check it']);
    await expect(user.submit('user:cli', 'four', { text: '@nobody check it' })).rejects.toMatchObject({ code: 'AMBIGUOUS_MEMBER' });
    addWorker(env.org, 'other/named');
    await expect(user.submit('user:cli', 'five', { text: '@named check it' })).rejects.toMatchObject({ code: 'AMBIGUOUS_MEMBER' });
    expect(told).toHaveLength(3);
  });
});
