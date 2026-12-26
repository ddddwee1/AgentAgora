// A workspace keeps its configuration in its database. One saved by an earlier release reopens under this one.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAgoraConfig, type ResolvedAgoraConfig } from '@agora/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AgoraOrchestrator } from '../orchestrator.js';

describe('a configuration saved by an earlier release', () => {
  it('reopens with the defaults of the engines added since', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agora-saved-config-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'state.sqlite');
    const first = new AgoraOrchestrator({ workspaceId: 'ws', dbPath, providers: {} });
    // Saved before Claude Code joined: the engines named only Codex and Gemini.
    const { claude: _claude, ...engines } = parseAgoraConfig({ engines: { codex: { model: 'gpt-old', effort: 'high' } } }).engines;
    first.store.setSetting('config', { ...parseAgoraConfig({}), engines } as unknown as ResolvedAgoraConfig);
    await first.shutdown();
    const again = new AgoraOrchestrator({ workspaceId: 'ws', dbPath, providers: {} });
    onTestFinished(() => again.shutdown());
    const profiles = again.models.profiles();
    expect(profiles.claude).toEqual({ adapter: 'claude-code', model: 'claude-opus-5-6', effort: 'high' });
    // What the earlier release saved stays as it was.
    expect(profiles.codex).toEqual({ adapter: 'codex-app-server', model: 'gpt-old', effort: 'high' });
    expect(() => again.buildWorkspaceSnapshot()).not.toThrow();
  });
});
