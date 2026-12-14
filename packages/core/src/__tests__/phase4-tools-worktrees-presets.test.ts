import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraCoreError,
  AgoraOrchestrator,
  CommonsCoordinator,
  PolicyForbiddenError,
  SimulatedCommonsCrashError,
} from '../index.js';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'TestAgora',
  GIT_AUTHOR_EMAIL: 'test@agora.local',
  GIT_COMMITTER_NAME: 'TestAgora',
  GIT_COMMITTER_EMAIL: 'test@agora.local',
};

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  mkdirSync(rootDir, { recursive: true });
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes:
      role === 'chief' ? ['root', 'council'] : role === 'pm' ? ['council', `project:${projectId}`] : [`project:${projectId}`],
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

function makeSampleMetricsToolFiles(options?: { readonly failTest?: boolean; readonly delayMs?: number }) {
  const delayLine = options?.delayMs ? `await new Promise((r) => setTimeout(r, ${options.delayMs}));` : '';
  return {
    'index.mjs': `
import { readFileSync } from 'node:fs';
const raw = readFileSync(0, 'utf8') || '{}';
const input = JSON.parse(raw);
${delayLine}
const nums = input.values || [];
const sum = nums.reduce((a, b) => a + b, 0);
process.stdout.write(JSON.stringify({
  count: nums.length,
  sum,
  label: input.label,
  fsMode: process.env.AGORA_TOOL_FS_MODE,
  netMode: process.env.AGORA_TOOL_NETWORK,
  tokenLeaked: Boolean(process.env.AGORA_AGENT_TOKEN),
}));
`,
    'run.test.ts': options?.failTest
      ? `process.stderr.write('intentional test failure\\n'); process.exit(1);`
      : `
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const entry = join(process.env.AGORA_TOOL_SNAPSHOT_DIR, 'index.mjs');
const out = JSON.parse(execFileSync(process.execPath, [entry], {
  input: JSON.stringify({ label: 'self', values: [2, 3, 5] }),
  encoding: 'utf8',
}));
if (out.sum !== 10 || out.count !== 3 || out.tokenLeaked) {
  process.exit(1);
}
process.stdout.write('self-test ok\\n');
`,
    'package-lock.json': JSON.stringify({ name: 'json-metrics', lockfileVersion: 3 }, null, 2),
  };
}

describe('Phase 4: Shared Tool Ecosystem, Multi-Writer Worktrees & Collaboration Presets', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-core-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces L1 self-test, tamper check, require-approval L2 promotion, zero-restart cross-project hot-invoke, and JSON stdin safety', async () => {
    const commonsDir = join(tempDir, 'commons');
    const commons = new CommonsCoordinator({ commonsDir });
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-tools-1',
      dbPath: join(tempDir, 'state.sqlite'),
      commonsCoordinator: commons,
      config: parseAgoraConfig({
        commons: { toolPromotionPolicy: 'require-approval' },
      }),
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-tools-1', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-tools-1', 'p1/pm', 'pm', 'p1', join(tempDir, 'p1'));
    const w1 = makePrincipal('ws-tools-1', 'p1/w1', 'worker', 'p1', join(tempDir, 'p1'));
    const pm2 = makePrincipal('ws-tools-1', 'p2/pm', 'pm', 'p2', join(tempDir, 'p2'));
    const w2 = makePrincipal('ws-tools-1', 'p2/w2', 'worker', 'p2', join(tempDir, 'p2'));
    for (const p of [chief, pm1, w1, pm2, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    try {
      const baseManifest = {
        name: 'json-metrics',
        version: '1.0.0',
        summary: 'Compute numeric sum & count from JSON stdin',
        runtime: 'node' as const,
        entry: 'index.mjs',
        testEntry: 'run.test.ts',
        inputSchema: {
          type: 'object',
          required: ['label', 'values'],
          additionalProperties: false,
          properties: {
            label: { type: 'string', minLength: 1 },
            values: { type: 'array', items: { type: 'number' } },
          },
        },
        permissions: { filesystem: 'none' as const, network: false },
        timeoutSec: 10,
      };

      // 1. Failing self-test MUST block PM L1 approval!
      const badReg = await orch.toolService.registerL1(w1, 'cmd-bad-reg', {
        manifest: { ...baseManifest, version: '0.1.0' },
        files: makeSampleMetricsToolFiles({ failTest: true }),
      });
      expect(badReg.candidate.status).toBe('test_failed');
      expect(badReg.selfTestReport?.passed).toBe(false);
      expect(() =>
        orch.toolService.reviewL1(pm1, 'cmd-bad-approve', {
          name: 'json-metrics',
          version: '0.1.0',
          verdict: 'verified',
        }),
      ).toThrow(/self-test/i);

      // 2. Passing self-test -> PM verifies L1 -> Chief & p2/w2 STILL cannot access p1 L1!
      const goodReg = await orch.toolService.registerL1(w1, 'cmd-good-reg', {
        manifest: baseManifest,
        files: makeSampleMetricsToolFiles(),
      });
      expect(goodReg.candidate.status).toBe('test_passed');
      expect(goodReg.selfTestReport?.passed).toBe(true);

      const reviewed = orch.toolService.reviewL1(pm1, 'cmd-l1-approve', {
        name: 'json-metrics',
        version: '1.0.0',
        verdict: 'verified',
      });
      expect(reviewed.candidate.status).toBe('verified');

      // Chief & cross-project worker blocked from p1 L1 (403)
      expect(() => orch.toolService.list(chief, { scope: 'project:p1' })).toThrow(PolicyForbiddenError);
      expect(() => orch.toolService.list(w2, { scope: 'project:p1' })).toThrow(PolicyForbiddenError);
      await expect(
        orch.toolService.run(w2, { name: 'json-metrics', scope: 'project:p1', input: { label: 'x', values: [1] } }),
      ).rejects.toThrow(PolicyForbiddenError);

      // 3. PM1 nominates L2 -> Chief approves -> default `require-approval` routes to human ApprovalHub!
      const nom = orch.toolService.nominateL2(pm1, 'cmd-nom-1', { name: 'json-metrics', version: '1.0.0' });
      expect(nom.proposal.status).toBe('pending_chief');

      const chiefRes = await orch.toolService.reviewL2Promotion(chief, 'cmd-chief-1', {
        proposalId: nom.proposal.proposalId,
        verdict: 'approve',
      });
      expect(chiefRes.proposal.status).toBe('pending_human');
      expect(chiefRes.approvalId).toBeTruthy();

      // Not published yet before human approval
      expect(commons.listL2Tools({ name: 'json-metrics' })).toHaveLength(0);

      // Human approves via ApprovalHub -> atomically publishes to L2!
      await orch.decideApproval('user:op', 'cmd-human-approve-tool', {
        approvalId: chiefRes.approvalId!,
        decision: 'allow_once',
      });
      expect(orch.store.getToolPromotionProposal(nom.proposal.proposalId)?.status).toBe('published');

      // 4. Zero-restart cross-project hot-invoke by p2/w2 with shell-injection string safely passed over JSON stdin!
      const visibleToW2 = orch.toolService.list(w2);
      expect(visibleToW2.some((t) => t.name === 'json-metrics' && t.layer === 'L2' && t.enabled)).toBe(true);

      const shellPayload = '"; touch /tmp/should-never-exist && echo PWNED #';
      const runRes = await orch.toolService.run(w2, {
        name: 'json-metrics',
        input: { label: shellPayload, values: [10, 20, 12] },
      });
      expect(runRes.ok).toBe(true);
      expect(runRes.layer).toBe('L2');
      expect(runRes.effectivePermissions).toEqual({ filesystem: 'none', network: false });
      expect(runRes.output).toEqual({
        count: 3,
        sum: 42,
        label: shellPayload,
        fsMode: 'none',
        netMode: '0',
        tokenLeaked: false,
      });

      // 5. Invalid JSON Schema input rejected with 400 INVALID_TOOL_INPUT
      await expect(
        orch.toolService.run(w2, { name: 'json-metrics', input: { label: '', values: ['not-a-number'], extra: true } }),
      ).rejects.toMatchObject({ code: 'INVALID_TOOL_INPUT', statusCode: 400 });

      // 6. Tampering with published L2 snapshot on disk fails closed with 409 TOOL_SNAPSHOT_TAMPERED!
      const l2Tool = commons.resolveL2Tool('json-metrics', '1.0.0')!;
      writeFileSync(join(l2Tool.snapshotDir, 'index.mjs'), 'console.log("tampered")', 'utf8');
      await expect(
        orch.toolService.run(w2, { name: 'json-metrics', input: { label: 'ok', values: [1] } }),
      ).rejects.toThrow(/tampered|mismatch/i);
    } finally {
      await orch.shutdown();
      commons.close();
    }
  });

  it('enforces auto-approve safety floor (none/read-only + no-net only) and tool ∩ caller ∩ localPolicy intersection', async () => {
    const commons = new CommonsCoordinator({ commonsDir: join(tempDir, 'commons-auto') });
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-auto',
      dbPath: join(tempDir, 'auto.sqlite'),
      commonsCoordinator: commons,
      config: parseAgoraConfig({
        commons: { toolPromotionPolicy: 'auto-approve' },
      }),
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-auto', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-auto', 'p1/pm', 'pm', 'p1', join(tempDir, 'p1'));
    const w1 = makePrincipal('ws-auto', 'p1/w1', 'worker', 'p1', join(tempDir, 'p1'));
    const planWorker = makePrincipal('ws-auto', 'p1/w-plan', 'worker', 'p1', join(tempDir, 'p1'));
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock', permissionMode: 'ask' });
    orch.registerAgent(planWorker, { engineKind: 'scripted-mock', permissionMode: 'plan' });
    orch.boot();

    try {
      const promoteTool = async (
        name: string,
        permissions: { filesystem: 'none' | 'read-only' | 'workspace-write'; network: boolean },
      ) => {
        await orch.toolService.registerL1(w1, `reg-${name}`, {
          manifest: {
            name,
            version: '1.0.0',
            summary: `Tool ${name}`,
            runtime: 'node',
            entry: 'index.mjs',
            testEntry: 'run.test.ts',
            inputSchema: { type: 'object', properties: { label: { type: 'string' }, values: { type: 'array' } } },
            permissions,
            timeoutSec: 10,
          },
          files: makeSampleMetricsToolFiles(),
        });
        orch.toolService.reviewL1(pm1, `rev-${name}`, { name, version: '1.0.0', verdict: 'verified' });
        const nom = orch.toolService.nominateL2(pm1, `nom-${name}`, { name, version: '1.0.0' });
        return orch.toolService.reviewL2Promotion(chief, `chief-${name}`, {
          proposalId: nom.proposal.proposalId,
          verdict: 'approve',
        });
      };

      // A. Safe tool (read-only + no-net) auto-publishes immediately under auto-approve!
      const safeRes = await promoteTool('safe-reader', { filesystem: 'read-only', network: false });
      expect(safeRes.proposal.status).toBe('published');
      expect(safeRes.approvalId).toBeUndefined();

      // B. Workspace-write tool MUST escalate to human approval despite auto-approve!
      const writeRes = await promoteTool('writer-tool', { filesystem: 'workspace-write', network: false });
      expect(writeRes.proposal.status).toBe('pending_human');
      expect(writeRes.escalatedToHumanBySafetyFloor).toBe(true);
      expect(writeRes.approvalId).toBeTruthy();

      // C. Network tool MUST escalate to human approval despite auto-approve!
      const netRes = await promoteTool('net-tool', { filesystem: 'none', network: true });
      expect(netRes.proposal.status).toBe('pending_human');
      expect(netRes.escalatedToHumanBySafetyFloor).toBe(true);

      // Approve both via human so we can test permission intersection at runtime
      await orch.decideApproval('user:op', 'appr-writer', { approvalId: writeRes.approvalId!, decision: 'allow_once' });
      await orch.decideApproval('user:op', 'appr-net', { approvalId: netRes.approvalId!, decision: 'allow_once' });

      // Caller in `plan` mode (max read-only, no net) CANNOT run `writer-tool` or `net-tool`!
      await expect(
        orch.toolService.run(planWorker, { name: 'writer-tool', input: { label: 'a', values: [1] } }),
      ).rejects.toThrow(PolicyForbiddenError);
      await expect(
        orch.toolService.run(planWorker, { name: 'net-tool', input: { label: 'a', values: [1] } }),
      ).rejects.toThrow(PolicyForbiddenError);

      // Caller with workspace-write CAN run `safe-reader`, and effective permissions are capped to tool's `read-only`!
      const safeRun = await orch.toolService.run(w1, { name: 'safe-reader', input: { label: 'ok', values: [1, 2] } });
      expect(safeRun.effectivePermissions).toEqual({ filesystem: 'read-only', network: false });
      expect((safeRun.output as { fsMode: string }).fsMode).toBe('read-only');

      // Local policy cap (`maxFilesystemPermission: 'read-only'`, `allowNetwork: false`) blocks write & net tools even for w1!
      await commons.updateLocalPolicySettings({ maxFilesystemPermission: 'read-only', allowNetwork: false });
      await expect(
        orch.toolService.run(w1, { name: 'writer-tool', input: { label: 'a', values: [1] } }),
      ).rejects.toThrow(PolicyForbiddenError);
      await expect(
        orch.toolService.run(w1, { name: 'net-tool', input: { label: 'a', values: [1] } }),
      ).rejects.toThrow(PolicyForbiddenError);
    } finally {
      await orch.shutdown();
      commons.close();
    }
  });

  it('propagates Git sync, local-policy permission upgrades, rollback, global revocation tombstones, crash recovery, skills, and preserves in-flight runs', async () => {
    // 1. Setup REAL bare Git remote + Machine A clone + Machine B clone
    const remoteDir = join(tempDir, 'remote-commons.git');
    mkdirSync(remoteDir, { recursive: true });
    git(remoteDir, ['init', '--bare']);

    const machineADir = join(tempDir, 'machine-a', 'commons');
    const machineBDir = join(tempDir, 'machine-b', 'commons');
    git(tempDir, ['clone', remoteDir, machineADir]);

    const commonsA = new CommonsCoordinator({ commonsDir: machineADir });
    // Initial commit so HEAD exists on remote
    git(machineADir, ['add', '-A']);
    git(machineADir, ['commit', '-m', 'init commons']);
    const branch = git(machineADir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git(machineADir, ['push', '-u', 'origin', branch]);

    git(tempDir, ['clone', remoteDir, machineBDir]);
    const commonsB = new CommonsCoordinator({ commonsDir: machineBDir });

    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orchA = new AgoraOrchestrator({
      workspaceId: 'ws-a',
      dbPath: join(tempDir, 'machine-a', 'state.sqlite'),
      commonsCoordinator: commonsA,
      config: parseAgoraConfig({ commons: { toolPromotionPolicy: 'auto-approve' } }),
      providers: { 'scripted-mock': mock },
    });
    const orchB = new AgoraOrchestrator({
      workspaceId: 'ws-b',
      dbPath: join(tempDir, 'machine-b', 'state.sqlite'),
      commonsCoordinator: commonsB,
      providers: { 'scripted-mock': mock },
    });

    const chiefA = makePrincipal('ws-a', 'chief', 'chief', null, join(tempDir, 'machine-a'));
    const pmA = makePrincipal('ws-a', 'p1/pm', 'pm', 'p1', join(tempDir, 'machine-a', 'p1'));
    const wA = makePrincipal('ws-a', 'p1/w1', 'worker', 'p1', join(tempDir, 'machine-a', 'p1'));
    for (const p of [chiefA, pmA, wA]) orchA.registerAgent(p, { engineKind: 'scripted-mock' });
    orchA.boot();

    const wB = makePrincipal('ws-b', 'p2/w1', 'worker', 'p2', join(tempDir, 'machine-b', 'p2'));
    orchB.registerAgent(wB, { engineKind: 'scripted-mock' });
    orchB.boot();

    try {
      // 2. Machine A registers & publishes slow-metrics@1.0.0 (safe) + tests crash recovery on after_rename_before_commit!
      await orchA.toolService.registerL1(wA, 'reg-v1', {
        manifest: {
          name: 'slow-metrics',
          version: '1.0.0',
          summary: 'v1 safe tool',
          runtime: 'node',
          entry: 'index.mjs',
          testEntry: 'run.test.ts',
          inputSchema: { type: 'object', properties: { label: { type: 'string' }, values: { type: 'array' } } },
          permissions: { filesystem: 'none', network: false },
          timeoutSec: 10,
        },
        files: makeSampleMetricsToolFiles({ delayMs: 220 }),
      });
      orchA.toolService.reviewL1(pmA, 'rev-v1', { name: 'slow-metrics', version: '1.0.0', verdict: 'verified' });
      const nomV1 = orchA.toolService.nominateL2(pmA, 'nom-v1', { name: 'slow-metrics', version: '1.0.0' });

      // Simulate crash after atomic rename before SQLite commit!
      await expect(
        orchA.toolService.reviewL2Promotion(chiefA, 'chief-v1', {
          proposalId: nomV1.proposal.proposalId,
          verdict: 'approve',
          crashPoint: 'after_rename_before_commit',
        }),
      ).rejects.toThrow(SimulatedCommonsCrashError);

      // Recovery on restart completes publish automatically!
      const recovered = commonsA.recoverPendingPublishes();
      expect(recovered.completed).toHaveLength(1);
      orchA.toolService.reconcilePendingPublishesSync();
      expect(orchA.store.getToolPromotionProposal(nomV1.proposal.proposalId)?.status).toBe('published');

      // Also publish an L2 Skill (`SKILL.md`) on Machine A!
      orchA.toolService.registerSkillL1(wA, 'skill-reg-1', {
        manifest: { name: 'clean-pr-skill', version: '1.0.0', summary: 'PR review checklist', entry: 'SKILL.md' },
        skillMarkdown: '# Clean PR Skill\nAlways check invariants.\n',
      });
      const skillNom = orchA.toolService.nominateSkillL2(pmA, 'skill-nom-1', { name: 'clean-pr-skill', version: '1.0.0' });
      const skillRev = await orchA.toolService.reviewL2Promotion(chiefA, 'skill-chief-1', {
        proposalId: skillNom.proposal.proposalId,
        verdict: 'approve',
      });
      expect(skillRev.proposal.status).toBe('published');
      const loadedSkill = orchA.toolService.loadSkill(wA, { name: 'clean-pr-skill' });
      expect(loadedSkill.skillMarkdown).toContain('Clean PR Skill');

      // Commit & push v1 + skill to remote
      git(machineADir, ['add', '-A']);
      git(machineADir, ['commit', '-m', 'publish slow-metrics@1.0.0 and skill']);
      git(machineADir, ['push', 'origin', branch]);

      // 3. Machine B syncs -> v1 is `pending_local_enable` until explicitly enabled!
      const sync1 = await commonsB.sync({ remote: 'origin', branch });
      expect(sync1.synced).toBe(true);
      expect(sync1.pendingLocalEnablement).toContain('slow-metrics@1.0.0');

      await expect(
        orchB.toolService.run(wB, { name: 'slow-metrics', input: { label: 'b', values: [1] } }),
      ).rejects.toMatchObject({ code: 'TOOL_NOT_ENABLED_LOCALLY', statusCode: 403 });

      await commonsB.enableLocalTool('slow-metrics', '1.0.0');
      const bRun1 = await orchB.toolService.run(wB, { name: 'slow-metrics', input: { label: 'b', values: [4, 5] } });
      expect(bRun1.ok).toBe(true);
      expect((bRun1.output as { sum: number }).sum).toBe(9);

      // Broken remote sync preserves previous usable version untouched!
      const badSync = await commonsB.sync({ remote: 'file:///nonexistent-remote-xyz.git', branch });
      expect(badSync.synced).toBe(false);
      expect(badSync.preservedPreviousVersion).toBe(true);
      const bStillWorks = await orchB.toolService.run(wB, { name: 'slow-metrics', input: { label: 'b2', values: [1, 2] } });
      expect(bStillWorks.ok).toBe(true);

      // 4. Machine A publishes v2.0.0 with permission upgrade (`workspace-write`) + pushes
      await orchA.toolService.registerL1(wA, 'reg-v2', {
        manifest: {
          name: 'slow-metrics',
          version: '2.0.0',
          summary: 'v2 upgraded write permission',
          runtime: 'node',
          entry: 'index.mjs',
          testEntry: 'run.test.ts',
          inputSchema: { type: 'object', properties: { label: { type: 'string' }, values: { type: 'array' } } },
          permissions: { filesystem: 'workspace-write', network: false },
          timeoutSec: 10,
        },
        files: makeSampleMetricsToolFiles(),
      });
      orchA.toolService.reviewL1(pmA, 'rev-v2', { name: 'slow-metrics', version: '2.0.0', verdict: 'verified' });
      const nomV2 = orchA.toolService.nominateL2(pmA, 'nom-v2', { name: 'slow-metrics', version: '2.0.0' });
      const revV2 = await orchA.toolService.reviewL2Promotion(chiefA, 'chief-v2', {
        proposalId: nomV2.proposal.proposalId,
        verdict: 'approve',
      });
      expect(revV2.proposal.status).toBe('pending_human'); // Safety floor!
      await orchA.decideApproval('user:op', 'appr-v2', { approvalId: revV2.approvalId!, decision: 'allow_once' });

      // Also test rejected v3.0.0 does NOT affect existing enabled versions!
      await orchA.toolService.registerL1(wA, 'reg-v3', {
        manifest: {
          name: 'slow-metrics',
          version: '3.0.0',
          summary: 'v3 rejected candidate',
          runtime: 'node',
          entry: 'index.mjs',
          testEntry: 'run.test.ts',
          inputSchema: { type: 'object' },
          permissions: { filesystem: 'none', network: false },
          timeoutSec: 10,
        },
        files: makeSampleMetricsToolFiles(),
      });
      orchA.toolService.reviewL1(pmA, 'rev-v3', { name: 'slow-metrics', version: '3.0.0', verdict: 'verified' });
      const nomV3 = orchA.toolService.nominateL2(pmA, 'nom-v3', { name: 'slow-metrics', version: '3.0.0' });
      const rejV3 = await orchA.toolService.reviewL2Promotion(chiefA, 'chief-v3-rej', {
        proposalId: nomV3.proposal.proposalId,
        verdict: 'reject',
        note: 'Not ready',
      });
      expect(rejV3.proposal.status).toBe('rejected');

      git(machineADir, ['add', '-A']);
      git(machineADir, ['commit', '-m', 'publish slow-metrics@2.0.0']);
      git(machineADir, ['push', 'origin', branch]);

      // Machine B syncs v2 -> detects permissionUpgrade, keeps enabledVersion === '1.0.0'!
      const sync2 = await commonsB.sync({ remote: 'origin', branch });
      expect(sync2.synced).toBe(true);
      const bPol = commonsB.getLocalPolicy().tools['slow-metrics']!;
      expect(bPol.enabledVersion).toBe('1.0.0');
      expect(bPol.versions['2.0.0']?.state).toBe('pending_local_enable');
      expect(bPol.versions['2.0.0']?.permissionUpgrade).toBe(true);

      // Machine B enables v2, then rolls back cleanly to v1!
      await commonsB.enableLocalTool('slow-metrics', '2.0.0');
      expect(commonsB.getLocalPolicy().tools['slow-metrics']?.enabledVersion).toBe('2.0.0');
      const rb = await commonsB.rollbackLocalTool('slow-metrics');
      expect(rb.enabledVersion).toBe('1.0.0');

      // 5. In-flight run preservation + Global Revocation Tombstone Propagation!
      // Roll back Machine A to v1.0.0 so v1.0.0 is enabled on Machine A, then start an in-flight execution (220ms runtime)
      const rbA = await commonsA.rollbackLocalTool('slow-metrics');
      expect(rbA.enabledVersion).toBe('1.0.0');
      let spawnedResolve!: () => void;
      const spawnedPromise = new Promise<void>((r) => {
        spawnedResolve = r;
      });
      const inFlightPromise = orchA.toolService.run(wA, {
        name: 'slow-metrics',
        version: '1.0.0',
        input: { label: 'in-flight', values: [7, 8] },
        onSpawned: () => spawnedResolve(),
      });
      await spawnedPromise;

      // Revoke v1.0.0 GLOBALLY while `inFlightPromise` is running!
      // Also verify push-failure preserves local revocation with `retryable: true`, and retry propagates automatically!
      const failedProp = await commonsA.revokeGlobalTool({
        name: 'slow-metrics',
        version: '1.0.0',
        revokedBy: 'chief',
        reason: 'CVE-TEST-001',
        remote: 'file:///nonexistent-push-remote.git',
      });
      expect(failedProp.propagation.propagated).toBe(false);
      expect(failedProp.propagation.committed).toBe(true);
      expect(failedProp.propagation.retryable).toBe(true);
      expect(commonsA.getLocalPolicy().tools['slow-metrics']?.enabledVersion).toBeNull();

      // Retry propagation to real origin -> commits ONLY tombstone & pushes cleanly!
      const toolRev = await commonsA.revokeGlobalTool({
        name: 'slow-metrics',
        version: '1.0.0',
        revokedBy: 'chief',
        reason: 'CVE-TEST-001',
      });
      expect(toolRev.propagation.propagated).toBe(true);
      expect(toolRev.propagation.pushed).toBe(true);

      const skillRevokeRes = await commonsA.revokeGlobalSkill({
        name: 'clean-pr-skill',
        version: '1.0.0',
        revokedBy: 'chief',
        reason: 'Deprecated skill',
      });
      expect(skillRevokeRes.propagation.propagated).toBe(true);
      expect(skillRevokeRes.propagation.pushed).toBe(true);

      // Any NEW invocation of v1.0.0 is IMMEDIATELY rejected with 403 TOOL_VERSION_REVOKED!
      await expect(
        orchA.toolService.run(wA, { name: 'slow-metrics', version: '1.0.0', input: { label: 'new', values: [1] } }),
      ).rejects.toMatchObject({ code: 'TOOL_VERSION_REVOKED', statusCode: 403 });

      // Revoked skill cannot be loaded!
      expect(() => orchA.toolService.loadSkill(wA, { name: 'clean-pr-skill' })).toThrow(/revoked/i);

      // The ALREADY IN-FLIGHT execution finishes naturally with `revokedWhileInFlight: true`!
      const inFlightRes = await inFlightPromise;
      expect(inFlightRes.ok).toBe(true);
      expect(inFlightRes.revokedWhileInFlight).toBe(true);
      expect((inFlightRes.output as { sum: number }).sum).toBe(15);

      // Machine B syncs directly (ZERO manual git commit/push!) -> auto-disables v1.0.0!
      const sync3 = await commonsB.sync({ remote: 'origin', branch });
      expect(sync3.revokedByTombstone).toContain('slow-metrics@1.0.0');
      expect(commonsB.getLocalPolicy().tools['slow-metrics']?.enabledVersion).toBeNull();
      await expect(
        orchB.toolService.run(wB, { name: 'slow-metrics', version: '1.0.0', input: { label: 'after', values: [1] } }),
      ).rejects.toMatchObject({ code: 'TOOL_VERSION_REVOKED', statusCode: 403 });
    } finally {
      await orchA.shutdown();
      await orchB.shutdown();
      commonsA.close();
      commonsB.close();
    }
  });

  it('supports concurrent multi-writer Git worktrees, conflict detection/resolution, and mandatory post-merge re-acceptance', async () => {
    const repoDir = join(tempDir, 'project-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'shared.txt'), 'line1\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'initial commit']);

    let concurrentActive = 0;
    let peakConcurrent = 0;
    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        concurrentActive++;
        peakConcurrent = Math.max(peakConcurrent, concurrentActive);
        await new Promise((r) => setTimeout(r, 80));
        concurrentActive--;
        emit({ type: 'message.final', turnId, hostSessionId, text: 'coded in worktree', timestamp: Date.now() });
      },
    });

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-wt',
      dbPath: join(tempDir, 'wt.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-wt', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-wt', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-wt', 'p1/w1', 'worker', 'p1', repoDir);
    const w2 = makePrincipal('ws-wt', 'p1/w2', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1, w2]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-wt', goal: 'Parallel coding', budget: orch.config.runtime.waveBudget });
      const t1 = orch.store.createTask({
        taskId: 't-wt-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Feature A',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'merged and verified',
        targetDir: repoDir,
      });
      const t2 = orch.store.createTask({
        taskId: 't-wt-2',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Feature B',
        assignee: 'p1/w2',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'merged and verified',
        targetDir: repoDir,
      });

      // Worker cannot allocate worktree (403); PM allocates two isolated Git worktrees
      expect(() =>
        orch.worktreeManager.createWorktree(w1, 'cmd-w1-forbidden', { projectId: 'p1', taskId: t1.taskId, agentId: 'p1/w1' }),
      ).toThrow(PolicyForbiddenError);

      const wt1 = orch.worktreeManager.createWorktree(pm1, 'cmd-wt1', { projectId: 'p1', taskId: t1.taskId, agentId: 'p1/w1' }).worktree;
      const wt2 = orch.worktreeManager.createWorktree(pm1, 'cmd-wt2', { projectId: 'p1', taskId: t2.taskId, agentId: 'p1/w2' }).worktree;
      expect(wt1.worktreePath).not.toBe(wt2.worktreePath);

      // Both workers run TRULY concurrently because each holds a distinct worktree DirectoryWriteLock!
      const [res1, res2] = await Promise.all([
        orch.dispatchTaskAttempt(t1.taskId, { prompt: 'implement feature A' }),
        orch.dispatchTaskAttempt(t2.taskId, { prompt: 'implement feature B' }),
      ]);
      expect(peakConcurrent).toBe(2);

      // Worker 1 edits & commits in wt1; Worker 2 edits & commits conflicting shared.txt in wt2
      writeFileSync(join(wt1.worktreePath, 'feature-a.txt'), 'A\n', 'utf8');
      writeFileSync(join(wt1.worktreePath, 'shared.txt'), 'line1-from-A\n', 'utf8');
      git(wt1.worktreePath, ['add', '-A']);
      const sha1 = (git(wt1.worktreePath, ['commit', '-m', 'feat A']), git(wt1.worktreePath, ['rev-parse', 'HEAD']));

      writeFileSync(join(wt2.worktreePath, 'feature-b.txt'), 'B\n', 'utf8');
      writeFileSync(join(wt2.worktreePath, 'shared.txt'), 'line1-from-B\n', 'utf8');
      git(wt2.worktreePath, ['add', '-A']);
      const sha2 = (git(wt2.worktreePath, ['commit', '-m', 'feat B']), git(wt2.worktreePath, ['rev-parse', 'HEAD']));

      // Workers submit branch-level artifacts
      const art1 = orch.submitArtifact(w1, 'cmd-art1', {
        taskId: t1.taskId,
        attemptId: res1.attempt.attemptId,
        kind: 'git_commit',
        versionRef: sha1,
        checksPassed: true,
      }).artifact;
      const art2 = orch.submitArtifact(w2, 'cmd-art2', {
        taskId: t2.taskId,
        attemptId: res2.attempt.attemptId,
        kind: 'git_commit',
        versionRef: sha2,
        checksPassed: true,
      }).artifact;

      // PM accepts art1 before merge -> historical audit truth!
      orch.reviewArtifact(pm1, 'cmd-acc-art1', { artifactId: art1.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');

      // Worker cannot merge worktree (403)
      expect(() => orch.worktreeManager.mergeWorktree(w1, 'cmd-w1-merge', { worktreeId: wt1.worktreeId })).toThrow(
        PolicyForbiddenError,
      );

      // PM merges wt1 cleanly -> produces mergeSha1 and triggers new-version re-acceptance on t1!
      const m1 = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-1', {
        worktreeId: wt1.worktreeId,
        postMergeChecksPassed: true,
      });
      expect(m1.merged).toBe(true);
      expect(m1.mergedCommitSha).toBeTruthy();
      expect(m1.reacceptanceArtifacts).toHaveLength(1);
      expect(orch.store.getTask(t1.taskId)?.status).toBe('awaiting_review');
      // Historical art1 stays accepted!
      expect(orch.store.getArtifact(art1.artifactId)?.verdict).toBe('accepted');

      // PM accepts post-merge v1
      orch.reviewArtifact(pm1, 'cmd-acc-m1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');

      // PM attempts to merge wt2 without resolution -> detects conflict & keeps repoRoot clean!
      const m2Conflict = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-2-conflict', {
        worktreeId: wt2.worktreeId,
      });
      expect(m2Conflict.merged).toBe(false);
      expect(m2Conflict.conflictedFiles).toEqual(['shared.txt']);
      expect(m2Conflict.worktree.status).toBe('conflict');
      expect(git(repoDir, ['status', '--porcelain'])).toBe('');

      // PM resolves conflict & merges wt2 -> BOTH t1 AND t2 require fresh re-acceptance against mergeSha2!
      const m2 = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-2-resolve', {
        worktreeId: wt2.worktreeId,
        resolvedFiles: { 'shared.txt': 'line1-from-A-and-B\n' },
        postMergeChecksPassed: true,
      });
      expect(m2.merged).toBe(true);
      expect(m2.mergedCommitSha).toBeTruthy();
      expect(readFileSync(join(repoDir, 'shared.txt'), 'utf8')).toBe('line1-from-A-and-B\n');
      expect(m2.reacceptanceArtifacts).toHaveLength(2);
      expect(orch.store.getTask(t1.taskId)?.status).toBe('awaiting_review');
      expect(orch.store.getTask(t2.taskId)?.status).toBe('awaiting_review');

      // Stale pre-merge art2 CANNOT finalize t2 anymore!
      expect(() =>
        orch.reviewArtifact(pm1, 'cmd-stale-art2', { artifactId: art2.artifactId, verdict: 'accepted' }),
      ).toThrow(AgoraCoreError);

      // PM re-accepts BOTH new mergeSha2 artifacts -> both tasks succeed!
      for (let i = 0; i < m2.reacceptanceArtifacts.length; i++) {
        orch.reviewArtifact(pm1, `cmd-reacc-${i}`, {
          artifactId: m2.reacceptanceArtifacts[i]!.artifactId,
          verdict: 'accepted',
        });
      }
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');
      expect(orch.store.getTask(t2.taskId)?.status).toBe('succeeded');

      // Cleanup worktrees cleanly -> unbinds task.targetDir & worker writableRoots (W3)
      const c1 = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-clean-1', { worktreeId: wt1.worktreeId });
      const c2 = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-clean-2', { worktreeId: wt2.worktreeId });
      expect(c1.worktree.status).toBe('removed');
      expect(c2.worktree.status).toBe('removed');
      expect(orch.store.getTask(t1.taskId)?.targetDir).toBe(repoDir);
      expect(orch.store.getPrincipal('p1/w1')?.fileScope.writableRoots).not.toContain(wt1.worktreePath);
      expect(orch.store.getPrincipal('p1/w2')?.fileScope.writableRoots).not.toContain(wt2.worktreePath);
    } finally {
      await orch.shutdown();
    }
  });

  it('executes in-project /compare, /review, and /plan-exec presets with strict single-project isolation and WaitGroup gating', async () => {
    const repoDir = join(tempDir, 'p1-preset-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'README.md'), '# P1\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'done', timestamp: Date.now() });
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-presets',
      dbPath: join(tempDir, 'presets.sqlite'),
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-presets', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-presets', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-presets', 'p1/w1', 'worker', 'p1', repoDir);
    const w2 = makePrincipal('ws-presets', 'p1/w2', 'worker', 'p1', repoDir);
    const wOther = makePrincipal('ws-presets', 'p2/w1', 'worker', 'p2', join(tempDir, 'p2'));
    for (const p of [chief, pm1, w1, w2, wOther]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-pre', goal: 'Presets', budget: orch.config.runtime.waveBudget });

      // Cross-project worker MUST be rejected (403)!
      expect(() =>
        orch.presetService.launch(pm1, 'cmd-cross-forbid', {
          kind: 'compare',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Compare approaches',
          workerIds: ['p1/w1', 'p2/w1'],
        }),
      ).toThrow(PolicyForbiddenError);

      // 1. /compare with worktrees
      const cmp = orch.presetService.launch(pm1, 'cmd-cmp', {
        kind: 'compare',
        waveId: wave.waveId,
        projectId: 'p1',
        goal: 'Benchmark parser designs',
        workerIds: ['p1/w1', 'p1/w2'],
        useWorktrees: true,
      });
      expect(cmp.createdTasks).toHaveLength(3); // 1 synth + 2 candidates
      expect(cmp.worktrees).toHaveLength(2);
      const [synthTask, cand1, cand2] = cmp.createdTasks;
      expect(orch.store.getTask(synthTask!.taskId)?.status).toBe('waiting_dependency');

      // Completing & accepting candidate 1 alone does NOT wake synthTask
      const r1 = await orch.dispatchTaskAttempt(cand1!.taskId, { prompt: 'cand1' });
      const a1 = orch.submitArtifact(w1, 'cmd-ca1', {
        taskId: cand1!.taskId,
        attemptId: r1.attempt.attemptId,
        kind: 'report',
        versionRef: 'cand1-v1',
        checksPassed: true,
      }).artifact;
      orch.reviewArtifact(pm1, 'cmd-cr1', { artifactId: a1.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(synthTask!.taskId)?.status).toBe('waiting_dependency');

      // Completing & accepting candidate 2 satisfies WaitGroup(all: 2) -> wakes synthTask ONCE!
      const r2 = await orch.dispatchTaskAttempt(cand2!.taskId, { prompt: 'cand2' });
      const a2 = orch.submitArtifact(w2, 'cmd-ca2', {
        taskId: cand2!.taskId,
        attemptId: r2.attempt.attemptId,
        kind: 'report',
        versionRef: 'cand2-v1',
        checksPassed: true,
      }).artifact;
      orch.reviewArtifact(pm1, 'cmd-cr2', { artifactId: a2.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(synthTask!.taskId)?.status).toBe('ready');
      expect(orch.store.listResumeIntents('queued').filter((r) => r.taskId === synthTask!.taskId)).toHaveLength(1);

      // 2. /review (distinct author & reviewer)
      expect(() =>
        orch.presetService.launch(pm1, 'cmd-rev-same', {
          kind: 'review',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Refactor lock',
          authorWorkerId: 'p1/w1',
          reviewerWorkerId: 'p1/w1',
        }),
      ).toThrow(/distinct/i);

      const rev = orch.presetService.launch(pm1, 'cmd-rev', {
        kind: 'review',
        waveId: wave.waveId,
        projectId: 'p1',
        goal: 'Refactor lock',
        authorWorkerId: 'p1/w1',
        reviewerWorkerId: 'p1/w2',
      });
      const [authorTask, reviewTask] = rev.createdTasks;
      expect(orch.store.getTask(reviewTask!.taskId)?.status).toBe('waiting_dependency');
      const ra = await orch.dispatchTaskAttempt(authorTask!.taskId, { prompt: 'author' });
      const aa = orch.submitArtifact(w1, 'cmd-auth-a', {
        taskId: authorTask!.taskId,
        attemptId: ra.attempt.attemptId,
        kind: 'diff',
        versionRef: 'diff-1',
        checksPassed: true,
      }).artifact;
      orch.reviewArtifact(pm1, 'cmd-auth-acc', { artifactId: aa.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(reviewTask!.taskId)?.status).toBe('ready');

      // 3. /plan-exec with human plan approval gate
      const pe = orch.presetService.launch(pm1, 'cmd-pe', {
        kind: 'plan-exec',
        waveId: wave.waveId,
        projectId: 'p1',
        goal: 'Migrate index schema',
        plannerAgentId: 'p1/w1',
        executorWorkerId: 'p1/w2',
        requireHumanPlanApproval: true,
      });
      const [planTask, execTask] = pe.createdTasks;
      expect(pe.approvalId).toBeTruthy();
      expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');

      // Plan task accepted, but human gate still pending -> execTask MUST still wait!
      const rp = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan' });
      const ap = orch.submitArtifact(w1, 'cmd-plan-a', {
        taskId: planTask!.taskId,
        attemptId: rp.attempt.attemptId,
        kind: 'report',
        versionRef: 'plan-v1',
        checksPassed: true,
      }).artifact;
      orch.reviewArtifact(pm1, 'cmd-plan-acc', { artifactId: ap.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');

      // Human approves plan gate -> execTask wakes ONCE!
      await orch.decideApproval('user:op', 'cmd-human-plan-ok', {
        approvalId: pe.approvalId!,
        decision: 'allow_once',
      });
      expect(orch.store.getTask(execTask!.taskId)?.status).toBe('ready');
      expect(orch.store.listResumeIntents('queued').filter((r) => r.taskId === execTask!.taskId)).toHaveLength(1);

      // Unrelated pending asset promotion approval MUST NOT block a separate Wave from settling!
      const unrelatedApr = orch.approvalHub.recordAssetPromotionApproval({
        assetRef: { assetType: 'tool', assetId: 'other-tool@1.0.0', candidateSnapshotHash: 'abc', targetScope: 'global' },
        summary: 'Unrelated tool promotion',
      });
      expect(unrelatedApr.decisionState).toBe('pending');
      const wv2 = orch.store.createWave({ waveId: 'wv-unrelated', goal: 'Independent wave', budget: orch.config.runtime.waveBudget });
      const tSolo = orch.store.createTask({
        taskId: 't-solo',
        waveId: wv2.waveId,
        projectId: 'p1',
        title: 'Solo task',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
      });
      const rs = await orch.dispatchTaskAttempt(tSolo.taskId, { prompt: 'solo' });
      const as = orch.submitArtifact(w1, 'cmd-solo-a', {
        taskId: tSolo.taskId,
        attemptId: rs.attempt.attemptId,
        kind: 'report',
        versionRef: 'solo-v1',
        checksPassed: true,
      }).artifact;
      orch.reviewArtifact(pm1, 'cmd-solo-acc', { artifactId: as.artifactId, verdict: 'accepted' });
      const soloSummary = orch.budgetTracker.evaluateWaveSummary(wv2.waveId);
      expect(soloSummary.status).toBe('succeeded');
      expect(soloSummary.exitCode).toBe(0);
    } finally {
      await orch.shutdown();
    }
  });

  it('persists session checkpoint cwd and never passes stale resumeNativeSessionId after hibernation + Worktree assignment', async () => {
    const repoDir = join(tempDir, 'p1-hib-wt-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'base.txt'), 'v0\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const openedInputs: Array<{ cwd: string; resumeNativeSessionId?: string }> = [];
    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'ok', timestamp: Date.now() });
      },
    });
    const origOpen = mock.openSession.bind(mock);
    mock.openSession = async (input) => {
      openedInputs.push({
        cwd: input.cwd,
        ...(input.resumeNativeSessionId ? { resumeNativeSessionId: input.resumeNativeSessionId } : {}),
      });
      return origOpen(input);
    };

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-hib-wt',
      dbPath: join(tempDir, 'hib-wt.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-hib-wt', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-hib-wt', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-hib-wt', 'p1/w1', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-hib', goal: 'Hibernate then worktree', budget: orch.config.runtime.waveBudget });
      const task = orch.store.createTask({
        taskId: 't-hib-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Run in root then worktree',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: repoDir,
      });

      // Turn 1 in repoDir, then hibernate idle worker session
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'turn1' });
      const hibernated = await orch.hibernateIdleWorkers(Date.now() + 600_000, 1);
      expect(hibernated).toContain('ws-hib-wt:p1/w1');

      // Assign Worktree on the SAME task after hibernation -> Turn 2 MUST open fresh session in worktree (NO stale resumeNativeSessionId!)
      const wt = orch.worktreeManager.createWorktree(pm1, 'cmd-wt-hib', {
        projectId: 'p1',
        taskId: task.taskId,
        agentId: 'p1/w1',
      }).worktree;

      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'turn2' });
      expect(openedInputs).toHaveLength(2);
      expect(openedInputs[0]?.cwd).toBe(repoDir);
      expect(openedInputs[1]?.cwd).toBe(wt.worktreePath);
      expect(openedInputs[1]?.resumeNativeSessionId).toBeUndefined();
    } finally {
      await orch.shutdown();
    }
  });

  it('rejects merge and non-force cleanup when Worktree HEAD is detached or switched off its assigned branch (W2c/W3c)', async () => {
    const repoDir = join(tempDir, 'p1-detached-wt-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'answer.txt'), 'base\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'ok', timestamp: Date.now() });
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-wt-branch-guard',
      dbPath: join(tempDir, 'wt-branch-guard.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-wt-branch-guard', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-wt-branch-guard', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-wt-branch-guard', 'p1/w1', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-det', goal: 'Guard detached HEAD', budget: orch.config.runtime.waveBudget });
      const task = orch.store.createTask({
        taskId: 't-det-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Worktree branch guard',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: repoDir,
      });
      const wt = orch.worktreeManager.createWorktree(pm1, 'cmd-det-wt', {
        projectId: 'p1',
        taskId: task.taskId,
        agentId: 'p1/w1',
      }).worktree;

      // First clean commit & merge on assigned branch
      writeFileSync(join(wt.worktreePath, 'answer.txt'), 'v1\n', 'utf8');
      git(wt.worktreePath, ['add', 'answer.txt']);
      git(wt.worktreePath, ['commit', '-m', 'v1']);
      const first = orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-1', { worktreeId: wt.worktreeId });
      expect(first.merged).toBe(true);

      // Detach HEAD and commit rework inside worktree
      git(wt.worktreePath, ['switch', '--detach']);
      writeFileSync(join(wt.worktreePath, 'answer.txt'), 'v2-detached\n', 'utf8');
      git(wt.worktreePath, ['add', 'answer.txt']);
      git(wt.worktreePath, ['commit', '-m', 'v2 detached']);
      const detachedSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

      // Merge MUST fail closed with 409 WORKTREE_HEAD_UNBOUND
      expect(() =>
        orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-2', { worktreeId: wt.worktreeId }),
      ).toThrow(/detached|unreadable/i);
      expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(first.mergedCommitSha);

      // Non-force cleanup MUST fail closed and preserve worktree + detached commit
      expect(() =>
        orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-1', { worktreeId: wt.worktreeId }),
      ).toThrow(/detached|unreadable/i);
      expect(existsSync(wt.worktreePath)).toBe(true);
      expect(git(wt.worktreePath, ['rev-parse', 'HEAD'])).toBe(detachedSha);

      // Switching to a different branch MUST also fail closed with 409 WORKTREE_BRANCH_CHANGED
      git(wt.worktreePath, ['switch', '-c', 'rogue-branch']);
      expect(() =>
        orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-3', { worktreeId: wt.worktreeId }),
      ).toThrow(/assigned branch/i);
      expect(() =>
        orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-2', { worktreeId: wt.worktreeId }),
      ).toThrow(/assigned branch/i);

      // Explicit force=true cleanup is still allowed
      const forced = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-force', {
        worktreeId: wt.worktreeId,
        force: true,
      });
      expect(forced.worktree.status).toBe('removed');
      expect(existsSync(wt.worktreePath)).toBe(false);
    } finally {
      await orch.shutdown();
    }
  });

  it('refuses global revocation push when target branch does not yet exist on remote (G1d)', async () => {
    const bareRemote = join(tempDir, 'g1d-origin.git');
    const localCommonsDir = join(tempDir, 'g1d-local-commons');
    git(tempDir, ['init', '--bare', '-b', 'main', bareRemote]);
    git(tempDir, ['clone', bareRemote, localCommonsDir]);

    const commons = new CommonsCoordinator({ commonsDir: localCommonsDir, gitRemote: 'origin' });
    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'ok', timestamp: Date.now() });
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-g1d',
      dbPath: join(tempDir, 'g1d.sqlite'),
      providers: { 'scripted-mock': mock },
      commonsCoordinator: commons,
      config: parseAgoraConfig({ commons: { toolPromotionPolicy: 'auto-approve' } }),
    });
    const chief = makePrincipal('ws-g1d', 'chief', 'chief', null, tempDir);
    const pm = makePrincipal('ws-g1d', 'p1/pm', 'pm', 'p1', tempDir);
    const w = makePrincipal('ws-g1d', 'p1/w1', 'worker', 'p1', tempDir);
    for (const p of [chief, pm, w]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: tempDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const reg = await orch.toolService.registerL1(w, 'g1d-reg', {
        manifest: {
          name: 'g1d-tool',
          version: '1.0.0',
          summary: 'G1d test tool',
          runtime: 'node',
          entry: 'index.mjs',
          testEntry: 'run.test.ts',
          inputSchema: { type: 'object' },
          permissions: { filesystem: 'none', network: false },
          timeoutSec: 5,
        },
        files: {
          'index.mjs': 'process.stdout.write(JSON.stringify({ ok: true }));',
          'run.test.ts': "import './index.mjs';",
        },
      });
      expect(reg.candidate.status).toBe('test_passed');
      orch.toolService.reviewL1(pm, 'g1d-ver', { name: 'g1d-tool', version: '1.0.0', verdict: 'verified' });
      const { proposal } = orch.toolService.nominateL2(pm, 'g1d-nom', { name: 'g1d-tool', version: '1.0.0' });
      const pub = await orch.toolService.reviewL2Promotion(chief, 'g1d-pub', {
        proposalId: proposal.proposalId,
        verdict: 'approve',
      });
      expect(pub.proposal.status).toBe('published');

      git(localCommonsDir, ['add', '-A']);
      git(localCommonsDir, ['commit', '-m', 'publish g1d-tool']);
      git(localCommonsDir, ['push', '-u', 'origin', 'main']);

      // Switch to an unpushed local branch with an unrelated commit
      git(localCommonsDir, ['switch', '-c', 'draft']);
      writeFileSync(join(localCommonsDir, 'private.txt'), 'secret local work\n', 'utf8');
      git(localCommonsDir, ['add', 'private.txt']);
      git(localCommonsDir, ['commit', '-m', 'local draft']);
      const privateSha = git(localCommonsDir, ['rev-parse', 'HEAD']);

      // Global revocation targeting non-existent remote branch `draft` MUST keep local revocation active
      // while refusing to push `draft` or `privateSha` to `origin`!
      const rev = await commons.revokeGlobalTool({
        name: 'g1d-tool',
        version: '1.0.0',
        revokedBy: 'chief',
        reason: 'retired',
        remote: 'origin',
        branch: 'draft',
      });
      expect(rev.propagation.propagated).toBe(false);
      expect(rev.propagation.pushed).toBe(false);
      expect(rev.propagation.retryable).toBe(true);
      expect(rev.propagation.error).toMatch(/Cannot verify target remote branch/i);
      expect(commons.getLocalPolicy().tools['g1d-tool']?.enabledVersion).toBeNull();

      const remoteRefs = git(bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
      expect(remoteRefs.split('\n')).toEqual(['refs/heads/main']);
      const remoteCommits = git(bareRemote, ['rev-list', '--all']).split('\n');
      expect(remoteCommits).not.toContain(privateSha);
    } finally {
      await orch.shutdown();
      commons.close();
    }
  });
});
