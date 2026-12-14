import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAcpAdapter, CodexAppServerAdapter } from '@agora/adapters';
import { AgoraOrchestrator, CommonsCoordinator } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, describe, expect, it } from 'vitest';

const RUN_LIVE = process.env.AGORA_RUN_LIVE_PROBES === '1';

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

describe.skipIf(!RUN_LIVE)('Phase 4 Live Dual-Engine Shared Tool Hot-Invoke (Codex authors from spec -> L1->L2 -> same Gemini session invokes)', () => {
  let tempDir = '';

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  it(
    'Gemini pre-checks empty catalog in an open session, Codex independently writes & self-tests word-stats from spec, promotes L1->L2, and Gemini hot-invokes it in the SAME native session without restart',
    async () => {
      tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-live-tool-'));
      const p1Dir = join(tempDir, 'p1');
      const p2Dir = join(tempDir, 'p2');
      const commonsDir = join(tempDir, 'commons');
      const socketPath = join(tempDir, 'daemon.sock');

      const commons = new CommonsCoordinator({ commonsDir });
      const codex = new CodexAppServerAdapter();
      const agy = new AgyAcpAdapter();

      const orch = new AgoraOrchestrator({
        workspaceId: 'ws-p4-live',
        dbPath: join(tempDir, 'state.sqlite'),
        commonsCoordinator: commons,
        config: parseAgoraConfig({
          runtime: {
            defaultPermissionMode: 'ask',
            fileIsolationMode: 'write-sandboxed',
            waveBudget: { maxTotalTurns: 12, maxDurationMin: 5, maxParallelBranches: 4 },
          },
          commons: { toolPromotionPolicy: 'auto-approve' },
        }),
        providers: {
          'codex-app-server': codex,
          'agy-acp': agy,
        },
      });

      const chief = makePrincipal('ws-p4-live', 'chief', 'chief', null, tempDir);
      const pm1 = makePrincipal('ws-p4-live', 'p1/pm', 'pm', 'p1', p1Dir);
      const w1Codex = makePrincipal('ws-p4-live', 'p1/w1-codex', 'worker', 'p1', p1Dir);
      const w2Gemini = makePrincipal('ws-p4-live', 'p2/w2-gemini', 'worker', 'p2', p2Dir);

      orch.registerAgent(chief, { engineKind: 'agy-acp', model: 'gemini-4-hydrogen-low' });
      orch.registerAgent(pm1, { engineKind: 'codex-app-server', model: 'gpt-6.2-sol' });
      orch.registerAgent(w1Codex, {
        engineKind: 'codex-app-server',
        model: 'gpt-6.2-sol',
        systemPrompt: 'You are p1/w1-codex. Author tools and register them using MCP tool `agora_tool` directly.',
      });
      orch.registerAgent(w2Gemini, {
        engineKind: 'agy-acp',
        model: 'gemini-4-hydrogen-low',
        systemPrompt: 'You are p2/w2-gemini. Always call the requested agora MCP tool directly and report its exact JSON output.',
      });
      orch.boot();

      const daemon = new AgoraDaemonServer({ socketPath, commonsCoordinator: commons });
      daemon.registerWorkspace(orch);
      await daemon.start();

      // Auto-approve MCP tool elicitations/permissions during the live test
      const unsubApprove = orch.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'approval.requested') {
            const approvalId = String(ev.payload.approvalId ?? '');
            if (approvalId) {
              void orch.decideApproval('user:live-test', `auto-${approvalId}`, {
                approvalId,
                decision: 'allow_once',
              });
            }
          }
        },
      });

      try {
        const wave = orch.store.createWave({
          waveId: 'wv-p4-live',
          goal: 'Codex authors tool from spec -> L2 -> same Gemini session hot-invokes',
          budget: orch.config.runtime.waveBudget,
        });

        // Step 0: Open Gemini Worker's session BEFORE tool exists and verify `agora_tool(list)` sees no `word-stats`!
        const t0 = orch.store.createTask({
          taskId: 't-gemini-precheck',
          waveId: wave.waveId,
          projectId: 'p2',
          title: 'Pre-check agora_tool list before promotion',
          assignee: 'p2/w2-gemini',
          acceptor: 'chief',
          acceptanceCriteria: 'Confirmed word-stats is absent prior to publication',
          targetDir: p2Dir,
        });
        const gPre = await orch.dispatchTaskAttempt(t0.taskId, {
          prompt:
            'Call MCP tool `agora_tool` with action="list". Confirm whether a tool named "word-stats" exists right now, then reply concisely.',
        });
        expect(gPre.terminalEvent.type).toBe('turn.completed');

        const geminiHostId = 'ws-p4-live:p2/w2-gemini';
        const geminiOpenedBefore = orch.store
          .listEventsAfter(0, 500)
          .filter((e) => e.eventType === 'session.opened' && e.payload.hostSessionId === geminiHostId);
        expect(geminiOpenedBefore).toHaveLength(1);
        const geminiNativeSessionIdBefore = String(geminiOpenedBefore[0]!.payload.nativeSessionId);

        // Step 1: Real Codex Worker in p1 independently writes & self-tests `word-stats@1.0.0` from functional spec (NO pre-filled source code!)
        const t1 = orch.store.createTask({
          taskId: 't-codex-author',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Author word-stats tool from functional spec via agora_tool(register_l1)',
          assignee: 'p1/w1-codex',
          acceptor: 'p1/pm',
          acceptanceCriteria: 'word-stats@1.0.0 authored from spec, registered, and self-test passed',
          targetDir: p1Dir,
        });

        await orch.dispatchTaskAttempt(t1.taskId, {
          prompt: [
            'Write and register a Node.js ESM tool named "word-stats" version "1.0.0" by calling MCP tool `agora_tool` with action="register_l1" and commandId="live-codex-spec-1".',
            'Requirements (write the code yourself — do not run shell commands):',
            '- manifest: { name: "word-stats", version: "1.0.0", summary: "Count words and uppercase input text", runtime: "node", entry: "index.mjs", testEntry: "run.test.ts", inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } } }, permissions: { filesystem: "none", network: false }, timeoutSec: 10 }',
            '- files["index.mjs"]: reads JSON object `{ text: string }` from stdin (fd 0), splits trimmed text on whitespace to count words, and prints JSON `{ "wordCount": <number>, "upper": <text.toUpperCase()> }` to stdout.',
            '- files["run.test.ts"]: spawns `process.execPath` on `join(process.env.AGORA_TOOL_SNAPSHOT_DIR, "index.mjs")` passing `{"text":"hello agora world"}` via stdin, parses JSON stdout, asserts `wordCount === 3` and `upper === "HELLO AGORA WORLD"`, and exits 0 (exits 1 on mismatch).',
            'After `agora_tool` returns `candidate.status === "test_passed"`, respond with DONE.',
          ].join('\n'),
        });

        const candidate = orch.store.getL1ToolCandidate('p1', 'word-stats', '1.0.0');
        expect(candidate).toBeTruthy();
        expect(candidate?.status).toBe('test_passed');
        expect(candidate?.selfTestReport?.passed).toBe(true);

        // Step 2: PM1 verifies L1 & nominates L2 -> Chief promotes L2 (`auto-approve` safe floor)
        orch.toolService.reviewL1(pm1, 'live-pm-rev', { name: 'word-stats', version: '1.0.0', verdict: 'verified' });
        const nom = orch.toolService.nominateL2(pm1, 'live-pm-nom', { name: 'word-stats', version: '1.0.0' });
        const prom = await orch.toolService.reviewL2Promotion(chief, 'live-chief-prom', {
          proposalId: nom.proposal.proposalId,
          verdict: 'approve',
        });
        expect(prom.proposal.status).toBe('published');

        // Step 3: Same ALREADY-OPEN Gemini Worker session in p2 hot-invokes `word-stats` via MCP `agora_tool(run)` with ZERO restart!
        const t2 = orch.store.createTask({
          taskId: 't-gemini-invoke',
          waveId: wave.waveId,
          projectId: 'p2',
          title: 'Hot-invoke word-stats via agora_tool(run) in same session',
          assignee: 'p2/w2-gemini',
          acceptor: 'chief',
          acceptanceCriteria: 'Invoked L2 word-stats in same session and returned wordCount=4 and PHASE FOUR LIVE TEST',
          targetDir: p2Dir,
        });

        const gRes = await orch.dispatchTaskAttempt(t2.taskId, {
          prompt:
            'Call MCP tool `agora_tool` with action="run", name="word-stats", input={"text":"phase four live test"}. Then reply with the exact JSON result containing wordCount and upper.',
        });

        expect(gRes.terminalEvent.type).toBe('turn.completed');

        // Prove ZERO restart: Gemini opened its session EXACTLY ONCE with identical nativeSessionId!
        const geminiOpenedAfter = orch.store
          .listEventsAfter(0, 500)
          .filter((e) => e.eventType === 'session.opened' && e.payload.hostSessionId === geminiHostId);
        expect(geminiOpenedAfter).toHaveLength(1);
        expect(String(geminiOpenedAfter[0]!.payload.nativeSessionId)).toBe(geminiNativeSessionIdBefore);

        // Prove L2 execution audit + accurate wordCount=4 & PHASE FOUR LIVE TEST!
        const executedEvents = orch.store
          .listEventsAfter(0, 500)
          .filter((e) => e.eventType === 'tool.executed' && e.payload.toolName === 'word-stats');
        expect(executedEvents.length).toBeGreaterThanOrEqual(1);
        expect(executedEvents[0]?.payload.callerAgentId).toBe('p2/w2-gemini');
        expect(executedEvents[0]?.payload.layer).toBe('L2');
        expect(executedEvents[0]?.payload.ok).toBe(true);

        const finalText =
          gRes.terminalEvent.type === 'turn.completed' ? (gRes.terminalEvent.finalText ?? '') : '';
        expect(finalText).toContain('4');
        expect(finalText).toContain('PHASE FOUR LIVE TEST');
      } finally {
        unsubApprove();
        await daemon.stop();
        await orch.shutdown();
        commons.close();
      }
    },
    180_000,
  );
});
