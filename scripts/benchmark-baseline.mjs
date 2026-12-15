#!/usr/bin/env node
// Reproducible baseline & comparison benchmark for AgentAgora architecture milestones (M1/M3/M6/M8).
// Usage:
//   pnpm build && node scripts/benchmark-baseline.mjs --out docs/benchmarks/v052-baseline.json
// Runs completely offline in an isolated temp directory with deterministic fixtures (no sockets/network).

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { TuiStreamStore } from '../packages/cli/dist/index.js';
import { conversationPage } from '../packages/cli/dist/tui/history.js';
import { AgoraOrchestrator, ManualClock } from '../packages/core/dist/index.js';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../packages/mcp-server/dist/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DATASET_SPEC = Object.freeze({
  projects: 3,
  workersPerProject: 4,
  waves: 10,
  tasksPerWave: 25,
  totalTasks: 250,
  readOnlyTaskModulo: 2, // 125 readOnly tasks -> 125 readOnly.task:* KV rows
  autoTreeTasks: 60, // 60 autoTree:* KV rows
  waitGroups: 50,
  dependenciesPerWaitGroup: 2,
  externalDependencies: 20,
  executionIntents: 25,
  approvals: 10,
  userInputs: 10,
  contracts: 10,
  channelMessages: 300,
  extraTurnOutputEvents: 1200, // combined with entity creation events -> >2000 events total
  pagingPageSize100Iterations: 200,
  pagingPageSize500Iterations: 100,
  pagingWarmupIterations: 20,
});

function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const shortCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    return { commit, shortCommit, dirty: status.length > 0 };
  } catch {
    return { commit: 'unknown', shortCommit: 'unknown', dirty: false };
  }
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    iterations: sorted.length,
    minMs: round(sorted[0] ?? 0, 4),
    meanMs: round(sorted.length ? sum / sorted.length : 0, 4),
    p50Ms: round(percentile(sorted, 50), 4),
    p95Ms: round(percentile(sorted, 95), 4),
    p99Ms: round(percentile(sorted, 99), 4),
    maxMs: round(sorted.at(-1) ?? 0, 4),
  };
}

function estimateTokens(serializedJson) {
  const bytes = Buffer.byteLength(serializedJson, 'utf8');
  const chars = serializedJson.length;
  const wordPunctTokens = (serializedJson.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) ?? []).length;
  return {
    schemaBytes: bytes,
    schemaChars: chars,
    estimatedTokensBytesDiv4: Math.ceil(bytes / 4),
    estimatedTokensWordPunct: wordPunctTokens,
  };
}

function countSchemaProperties(tools) {
  let totalPropertyCount = 0;
  let handoffPropertyCount = 0;
  for (const tool of tools) {
    const props = tool.inputSchema?.properties;
    const count = props && typeof props === 'object' ? Object.keys(props).length : 0;
    totalPropertyCount += count;
    if (tool.name === 'agora_handoff') handoffPropertyCount = count;
  }
  return { totalPropertyCount, handoffPropertyCount };
}

/**
 * Non-invasive SQLite statement profiler for node:sqlite DatabaseSync.
 * Measures exact SQL count, rows returned/mutated, full-table scans, and estimated rows visited
 * using EXPLAIN QUERY PLAN combined with live table cardinalities.
 */
function createSqlProfiler(db) {
  const origPrepare = db.prepare.bind(db);
  const origExec = db.exec.bind(db);
  const planCache = new Map();
  let tableCounts = new Map();
  let active = null;

  function refreshTableCounts() {
    const counts = new Map();
    const tables = origPrepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all();
    for (const row of tables) {
      const name = String(row.name);
      const res = origPrepare(`SELECT COUNT(*) AS cnt FROM "${name}"`).get();
      counts.set(name, Number(res?.cnt ?? 0));
    }
    tableCounts = counts;
    return Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  function analyzePlan(sql) {
    const trimmed = sql.trim();
    if (planCache.has(trimmed)) return planCache.get(trimmed);
    const upper = trimmed.toUpperCase();
    if (
      upper.startsWith('EXPLAIN') ||
      upper.startsWith('PRAGMA') ||
      upper.startsWith('BEGIN') ||
      upper.startsWith('COMMIT') ||
      upper.startsWith('ROLLBACK') ||
      upper.startsWith('SAVEPOINT') ||
      upper.startsWith('RELEASE')
    ) {
      const entry = { tables: [], fullScans: [], workspaceWideScans: [], searches: [], details: [] };
      planCache.set(trimmed, entry);
      return entry;
    }
    try {
      const rows = origPrepare('EXPLAIN QUERY PLAN ' + trimmed).all();
      const fullScans = [];
      const workspaceWideScans = [];
      const searches = [];
      const tables = new Set();
      const details = [];
      const isMinMaxProbe = /^\s*SELECT\s+(?:COALESCE\s*\(\s*)?(?:MAX|MIN)\s*\(/i.test(trimmed);
      for (const r of rows) {
        const detail = String(r.detail ?? '');
        details.push(detail);
        const scanMatch = /\bSCAN\s+(?:TABLE\s+)?([a-zA-Z0-9_]+)/i.exec(detail);
        if (scanMatch && !/SUBQUERY|CONSTANT/i.test(scanMatch[1])) {
          fullScans.push(scanMatch[1]);
          tables.add(scanMatch[1]);
        }
        const searchMatch = /\bSEARCH\s+(?:TABLE\s+)?([a-zA-Z0-9_]+)/i.exec(detail);
        if (searchMatch) {
          const tbl = searchMatch[1];
          tables.add(tbl);
          const onlyWorkspacePrefix = /\(\s*workspace_id\s*=\s*\?\s*\)\s*$/i.test(detail);
          if (onlyWorkspacePrefix && !isMinMaxProbe) {
            workspaceWideScans.push(tbl);
          } else {
            searches.push(tbl);
          }
        }
      }
      const entry = { tables: [...tables], fullScans, workspaceWideScans, searches, details };
      planCache.set(trimmed, entry);
      return entry;
    } catch {
      const entry = { tables: [], fullScans: [], workspaceWideScans: [], searches: [], details: [] };
      planCache.set(trimmed, entry);
      return entry;
    }
  }

  function record(sql, rowsReturned) {
    if (!active) return;
    active.sqlCount++;
    active.rowsReturned += rowsReturned;
    const plan = analyzePlan(sql);
    let visited = 0;
    for (const tbl of plan.fullScans) {
      active.fullTableScans++;
      const card = tableCounts.get(tbl) ?? 0;
      visited += card;
      const stat = (active.byTable[tbl] ??= {
        sqlCount: 0,
        fullScans: 0,
        workspaceWideScans: 0,
        rowsVisited: 0,
        rowsReturned: 0,
      });
      stat.sqlCount++;
      stat.fullScans++;
      stat.rowsVisited += card;
      stat.rowsReturned += rowsReturned;
    }
    for (const tbl of plan.workspaceWideScans) {
      active.workspaceWideScans++;
      const card = tableCounts.get(tbl) ?? 0;
      visited += card;
      const stat = (active.byTable[tbl] ??= {
        sqlCount: 0,
        fullScans: 0,
        workspaceWideScans: 0,
        rowsVisited: 0,
        rowsReturned: 0,
      });
      stat.sqlCount++;
      stat.workspaceWideScans++;
      stat.rowsVisited += card;
      stat.rowsReturned += rowsReturned;
    }
    for (const tbl of plan.searches) {
      const est = Math.max(rowsReturned, 1);
      visited += est;
      const stat = (active.byTable[tbl] ??= {
        sqlCount: 0,
        fullScans: 0,
        workspaceWideScans: 0,
        rowsVisited: 0,
        rowsReturned: 0,
      });
      stat.sqlCount++;
      stat.rowsVisited += est;
      stat.rowsReturned += rowsReturned;
    }
    if (plan.fullScans.length === 0 && plan.workspaceWideScans.length === 0 && plan.searches.length === 0) {
      visited = rowsReturned;
    }
    active.estimatedRowsVisited += visited;
  }

  db.exec = (sql) => {
    if (active) active.sqlCount++;
    return origExec(sql);
  };

  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    const origRun = stmt.run.bind(stmt);
    stmt.all = (...args) => {
      const res = origAll(...args);
      record(sql, res.length);
      return res;
    };
    stmt.get = (...args) => {
      const res = origGet(...args);
      record(sql, res !== undefined ? 1 : 0);
      return res;
    };
    stmt.run = (...args) => {
      const res = origRun(...args);
      record(sql, Number(res?.changes ?? 0));
      return res;
    };
    return stmt;
  };

  return {
    refreshTableCounts,
    measure(fn) {
      const bucket = {
        sqlCount: 0,
        rowsReturned: 0,
        estimatedRowsVisited: 0,
        fullTableScans: 0,
        workspaceWideScans: 0,
        byTable: {},
      };
      active = bucket;
      const t0 = performance.now();
      let value;
      try {
        value = fn();
      } finally {
        active = null;
      }
      const durationMs = round(performance.now() - t0, 4);
      return {
        value,
        metrics: {
          durationMs,
          sqlCount: bucket.sqlCount,
          rowsReturned: bucket.rowsReturned,
          estimatedRowsVisited: bucket.estimatedRowsVisited,
          fullTableScans: bucket.fullTableScans,
          workspaceWideScans: bucket.workspaceWideScans,
          byTable: bucket.byTable,
        },
      };
    },
  };
}

function populateFixture(orch, rootDir, clock) {
  const { store, topologyManager: org, approvalHub } = orch;
  const engineKind = 'scripted-mock';
  const chief = {
    workspaceId: 'bench-ws',
    agentId: 'chief',
    role: 'chief',
    projectId: null,
    generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [rootDir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.registerAgent(chief, { engineKind });

  const projects = [];
  const pms = [];
  const workers = [];

  for (let p = 1; p <= DATASET_SPEC.projects; p++) {
    const projectId = `p${p}`;
    const pDir = join(rootDir, projectId);
    mkdirSync(pDir, { recursive: true });
    const created = org.createProject(chief, `bench-proj-${p}`, {
      projectId,
      name: `Project ${p}`,
      rootDir: pDir,
      engineKind,
    });
    projects.push(projectId);
    pms.push(created.pmPrincipal);
    for (let w = 1; w <= DATASET_SPEC.workersPerProject; w++) {
      const agentId = `${projectId}/w${w}`;
      const wr = org.createWorker(created.pmPrincipal, `bench-w-${p}-${w}`, { agentId, engineKind });
      workers.push(wr.worker);
    }
  }

  // Publish contracts
  for (let c = 1; c <= DATASET_SPEC.contracts; c++) {
    const pubIdx = (c - 1) % projects.length;
    store.publishContract({
      contractId: `contract-${c}`,
      publisherProjectId: projects[pubIdx],
      publishedByAgentId: pms[pubIdx].agentId,
      schemaPayload: JSON.stringify({ contract: `contract-${c}`, version: 1, fields: ['id', 'status', 'payload'] }),
      changelog: `Initial contract ${c}`,
    });
  }

  // Create waves, tasks, attempts, artifacts, KV settings, wait_groups, dependencies
  const allTasks = [];
  let autoTreeAssigned = 0;
  let waitGroupCount = 0;
  let extDepCount = 0;
  let intentCount = 0;

  for (let w = 0; w < DATASET_SPEC.waves; w++) {
    clock.advance(10);
    const waveId = `wave-${String(w).padStart(2, '0')}`;
    const isActiveWave = w === DATASET_SPEC.waves - 1;
    store.createWave({
      waveId,
      goal: `Benchmark wave ${w}: multi-project architecture workload`,
      budget: orch.config.runtime.waveBudget,
    });

    for (let t = 0; t < DATASET_SPEC.tasksPerWave; t++) {
      clock.advance(1);
      const globalIdx = w * DATASET_SPEC.tasksPerWave + t;
      const projIdx = globalIdx % projects.length;
      const projectId = projects[projIdx];
      const worker = workers[projIdx * DATASET_SPEC.workersPerProject + (t % DATASET_SPEC.workersPerProject)];
      const pm = pms[projIdx];
      const readOnly = globalIdx % DATASET_SPEC.readOnlyTaskModulo === 0;
      const taskId = `task-${String(globalIdx).padStart(4, '0')}`;

      const task = store.createTask({
        taskId,
        waveId,
        projectId,
        title: `Task ${globalIdx} (${readOnly ? 'RO' : 'RW'}) in ${projectId}`,
        assignee: worker.agentId,
        acceptor: pm.agentId,
        acceptanceCriteria: `Verify deliverable ${globalIdx} meets contract and test criteria`,
        readOnly,
      });

      if (autoTreeAssigned < DATASET_SPEC.autoTreeTasks) {
        store.setSetting('autoTree:' + taskId, {
          id: `wt-${String(autoTreeAssigned).padStart(3, '0')}`,
          branch: 'refs/heads/main',
          prepared: '2b907918b08c26678d8dfadb52f7c4bc7d870b33',
          approved: isActiveWave ? undefined : '2b907918b08c26678d8dfadb52f7c4bc7d870b33',
        });
        autoTreeAssigned++;
      }

      const turnId = `turn-${String(globalIdx).padStart(4, '0')}`;
      const attempt = store.createAttempt({
        attemptId: `att-${String(globalIdx).padStart(4, '0')}`,
        taskId,
        taskRevision: 1,
        executorAgentId: worker.agentId,
        turnId,
      });

      if (intentCount < DATASET_SPEC.executionIntents) {
        const ei = store.createExecutionIntent({
          intentId: `ei-${String(intentCount).padStart(3, '0')}`,
          taskId,
          attemptId: attempt.attemptId,
          targetDir: readOnly ? null : join(rootDir, projectId),
          writeGeneration: intentCount + 1,
          hostSessionId: `bench-ws:${worker.agentId}`,
        });
        store.updateExecutionIntent(ei.intentId, {
          status: isActiveWave && t < 2 ? 'dispatched' : 'completed',
          stopEvidence: isActiveWave && t < 2 ? 'running' : 'stopped_complete',
        });
        intentCount++;
      }

      if (isActiveWave && t < 10) {
        // Active wave: 10 tasks awaiting review with pending artifacts
        store.updateAttemptStatus(attempt.attemptId, 'succeeded');
        store.updateTask(taskId, { status: 'awaiting_review' });
        store.createArtifact({
          artifactId: `art-${String(globalIdx).padStart(4, '0')}`,
          taskId,
          attemptId: attempt.attemptId,
          kind: 'report',
          versionRef: `rev-${globalIdx}`,
          checksPassed: true,
          evidence: `Benchmark pending deliverable evidence payload for ${taskId}: `.padEnd(240, 'x'),
        });
      } else if (isActiveWave && t < 15) {
        // Active wave: 5 tasks still ready/running
        if (t < 12) {
          store.updateTask(taskId, { status: 'running' });
        } else {
          store.updateAttemptStatus(attempt.attemptId, 'failed');
          store.updateTask(taskId, { status: 'ready' });
        }
      } else {
        // Historical & completed tasks
        store.updateAttemptStatus(attempt.attemptId, 'succeeded');
        const art = store.createArtifact({
          artifactId: `art-${String(globalIdx).padStart(4, '0')}`,
          taskId,
          attemptId: attempt.attemptId,
          kind: 'report',
          versionRef: `rev-${globalIdx}`,
          checksPassed: true,
          evidence: `Benchmark accepted deliverable evidence payload for ${taskId}: `.padEnd(240, 'y'),
        });
        store.recordArtifactVerdict(art.artifactId, 'accepted', `agent:${pm.agentId}`, 'ok');
        store.updateTask(taskId, { status: 'succeeded' });
      }

      if (waitGroupCount < DATASET_SPEC.waitGroups && globalIdx % 5 === 0) {
        const wg = store.createWaitGroup({
          waitGroupId: `wg-${String(waitGroupCount).padStart(3, '0')}`,
          taskId,
          taskRevision: 1,
          originTurnId: turnId,
          originTurnEnded: true,
          quorum: { mode: 'all', threshold: DATASET_SPEC.dependenciesPerWaitGroup },
          deadlineAt: null,
        });
        for (let d = 0; d < DATASET_SPEC.dependenciesPerWaitGroup; d++) {
          const dep = store.createDependency({
            requestId: `req-${String(waitGroupCount).padStart(3, '0')}-${d}`,
            waitGroupId: wg.waitGroupId,
            requesterTaskId: taskId,
            requesterAgentId: worker.agentId,
            handlerAgentId: pm.agentId,
            contractId: `contract-${((waitGroupCount + d) % DATASET_SPEC.contracts) + 1}`,
            summary: `Dependency ${d} for ${taskId}`,
            deadlineAt: null,
          });
          if (!isActiveWave) {
            store.updateDependency(dep.requestId, { stage: 'adopted', adoptedContractRevision: 1 });
          } else if (d === 0 && extDepCount < DATASET_SPEC.externalDependencies) {
            const targetProjIdx = (projIdx + 1) % projects.length;
            const ext = store.createExternalDependency({
              externalRequestId: `ext-${String(extDepCount).padStart(3, '0')}`,
              internalRequestId: dep.requestId,
              fromProjectId: projectId,
              toProjectId: projects[targetProjIdx],
              fromPmId: pm.agentId,
              toPmId: pms[targetProjIdx].agentId,
              contractId: `contract-${((waitGroupCount + d) % DATASET_SPEC.contracts) + 1}`,
              summary: `Sanitized cross-project request ${extDepCount}`,
              deadlineAt: null,
            });
            store.updateDependency(dep.requestId, { externalRequestId: ext.externalRequestId });
            extDepCount++;
          }
        }
        if (!isActiveWave) {
          store.updateWaitGroup(wg.waitGroupId, { status: 'satisfied' });
        }
        waitGroupCount++;
      }

      allTasks.push(task);
    }

    if (!isActiveWave) {
      store.updateWave(waveId, { status: 'succeeded' });
    }
  }

  // Remaining external dependencies if not yet filled
  while (extDepCount < DATASET_SPEC.externalDependencies) {
    const fromIdx = extDepCount % projects.length;
    const toIdx = (fromIdx + 1) % projects.length;
    store.createExternalDependency({
      externalRequestId: `ext-${String(extDepCount).padStart(3, '0')}`,
      fromProjectId: projects[fromIdx],
      toProjectId: projects[toIdx],
      fromPmId: pms[fromIdx].agentId,
      toPmId: pms[toIdx].agentId,
      contractId: `contract-${(extDepCount % DATASET_SPEC.contracts) + 1}`,
      summary: `Cross-project contract inquiry ${extDepCount}`,
      deadlineAt: null,
    });
    extDepCount++;
  }

  // Approvals & user inputs
  for (let a = 0; a < DATASET_SPEC.approvals; a++) {
    const apr = approvalHub.recordAssetPromotionApproval({
      assetRef: {
        assetType: 'knowledge',
        assetId: `kb-bench-${a}`,
        candidateSnapshotHash: `hash-${a}`,
        targetScope: 'global',
      },
      summary: `Benchmark approval item #${a}`,
    });
    if (a >= 3) {
      store.decideApprovalAtomic(apr.approvalId, 'decided', 'allow_once', 'user:bench');
    }
  }

  for (let u = 0; u < DATASET_SPEC.userInputs; u++) {
    const targetTask = allTasks[u];
    const rec = approvalHub.recordUserInputRequest({
      waveId: targetTask.waveId,
      taskId: targetTask.taskId,
      attemptId: `att-${String(u).padStart(4, '0')}`,
      hostSessionId: `bench-ws:${targetTask.assignee}`,
      nativeRef: {
        connectionInstanceId: 'conn-bench',
        connectionGeneration: 1,
        turnId: `turn-${String(u).padStart(4, '0')}`,
        nativeRequestId: `nreq-${u}`,
      },
      isBlocking: u < 2 ? false : true,
      questions: [{ question: `Clarify requirement #${u}?`, options: ['A', 'B'] }],
    });
    if (u >= 2) {
      store.answerUserInputAtomic(rec.inputId, { q: ['A'] }, 'user:bench');
      store.markUserInputConsumed(rec.inputId);
    }
  }

  // Channel messages
  for (let m = 0; m < DATASET_SPEC.channelMessages; m++) {
    clock.advance(1);
    const projIdx = m % projects.length;
    const scopeId = m % 5 === 0 ? 'council' : `project:${projects[projIdx]}`;
    store.appendChannelMessage({
      scopeId,
      fromActor: `agent:${pms[projIdx].agentId}`,
      toActor: null,
      body: `Benchmark coordination message #${m}: status update and alignment payload `.padEnd(140, 'm'),
    });
  }

  // Turn final output events (drives snapshot recentTurnOutputs & paging event corpus)
  for (let e = 0; e < DATASET_SPEC.extraTurnOutputEvents; e++) {
    clock.advance(1);
    const worker = workers[e % workers.length];
    store.appendEvent('turn.message_final', {
      turnId: `bench-turn-${e}`,
      taskId: allTasks[e % allTasks.length].taskId,
      agentId: worker.agentId,
      hostSessionId: `bench-ws:${worker.agentId}`,
      text: `Benchmark turn final output #${e} for ${worker.agentId}: verified module changes and tests. `.padEnd(220, 't'),
    });
  }

  return { chief, pms, workers, activeWaveId: `wave-${String(DATASET_SPEC.waves - 1).padStart(2, '0')}` };
}

async function measureMcpAndMisinvocation(orch, chief, pms, workers) {
  const auth = new AgentTokenAuthority('benchmark-token-secret-fixed');
  const router = new RoleScopedMcpRouter(orch, auth);

  const chiefToken = auth.issue(chief);
  const pmToken = auth.issue(pms[0]);
  const workerToken = auth.issue(workers[0]);

  const measureCatalog = (token, extra = {}) => {
    const tools = router.listToolsForToken(token).map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    const serialized = JSON.stringify(tools);
    return {
      toolCount: tools.length,
      ...countSchemaProperties(tools),
      ...estimateTokens(serialized),
      ...extra,
    };
  };

  const chiefNormal = measureCatalog(chiefToken);
  const pmNormal = measureCatalog(pmToken);
  const workerNormal = measureCatalog(workerToken);

  // Simulate active consult task on workers[1]
  const consultWorker = workers[1];
  const consultWave = orch.store.createWave({
    waveId: 'wave-bench-consult',
    goal: 'Benchmark consult review wave',
    budget: orch.config.runtime.waveBudget,
  });
  orch.store.upsertBoardItem({
    scopeId: 'council',
    itemId: 'bench-plan',
    content: { plan: 'v1' },
    updatedBy: 'agent:chief',
  });
  const consultTask = orch.store.createTask({
    taskId: 'task-bench-consult',
    waveId: consultWave.waveId,
    projectId: consultWorker.projectId,
    title: 'Benchmark consult review',
    assignee: consultWorker.agentId,
    acceptor: chief.agentId,
    acceptanceCriteria: 'Independent review',
    readOnly: true,
  });
  orch.store.setSetting('consult:' + consultTask.taskId, {
    reviewer: { agentId: consultWorker.agentId, engineKind: 'scripted-mock' },
    item: { itemId: 'bench-plan', revision: 1, content: { plan: 'v1' } },
  });

  const consultWorkerToken = auth.issue(consultWorker);
  const activeAttemptId = 'att-bench-consult';
  const activeTurnId = 'turn-bench-consult';
  orch.store.createAttempt({
    attemptId: activeAttemptId,
    taskId: consultTask.taskId,
    taskRevision: 1,
    executorAgentId: consultWorker.agentId,
    turnId: activeTurnId,
  });

  // Register synthetic live execution on SessionRegistry so RoleScopedMcpRouter sees active consult execution
  orch.sessions.activeTaskExecutions.set(activeAttemptId, {
    turnId: activeTurnId,
    waveId: consultWave.waveId,
    agentId: consultWorker.agentId,
    hostSessionId: `bench-ws:${consultWorker.agentId}`,
    provider: orch.getProvider('scripted-mock'),
    abortController: new AbortController(),
    turnDispatched: true,
    settledPromise: Promise.resolve(),
    markSettled: () => {},
    targetDir: null,
    attemptId: activeAttemptId,
    taskId: consultTask.taskId,
  });

  let workerConsultActive;
  const consultProbe = {
    advertisedTools: 0,
    allowedTools: 0,
    forbiddenAdvertisedTools: 0,
    advertisedHandoffActions: 0,
    forbiddenAdvertisedHandoffActions: 0,
  };
  const probeCalls = [];
  const runProbe = (label, fn) => {
    try {
      const result = fn();
      probeCalls.push({ label, ok: true, retried: false, resultSummary: typeof result });
      return { ok: true, result };
    } catch (err) {
      probeCalls.push({
        label,
        ok: false,
        retried: true,
        errorCode: err?.code ?? err?.name ?? 'ERROR',
      });
      return { ok: false, error: err };
    }
  };

  try {
    workerConsultActive = measureCatalog(consultWorkerToken);
    const advertised = router.listToolsForToken(consultWorkerToken);
    consultProbe.advertisedTools = advertised.length;

    const sampleArgsByTool = {
      agora_roster: {},
      agora_context: {},
      agora_read_channel: { scopeId: `project:${consultWorker.projectId}` },
      agora_board: { action: 'read', scopeId: `project:${consultWorker.projectId}` },
      agora_send: { scopeId: `project:${consultWorker.projectId}`, body: 'ping' },
      agora_handoff: {
        action: 'submit_artifact',
        commandId: 'bench-consult-submit',
        kind: 'report',
        versionRef: 'consult-v1',
        evidence: 'benchmark review',
        checksPassed: true,
      },
      agora_dependency: { action: 'list' },
      agora_ask_parallel: { taskId: consultTask.taskId, originTurnId: activeTurnId, quorum: { mode: 'all', threshold: 1 }, items: [] },
      agora_commit: { files: ['README.md'], message: 'noop' },
      agora_kb: { action: 'list', scope: `project:${consultWorker.projectId}` },
      agora_tool: { action: 'list' },
    };

    for (const tool of advertised) {
      const outcome = runProbe(`consult_advertised:${tool.name}`, () =>
        router.callTool(consultWorkerToken, tool.name, sampleArgsByTool[tool.name] ?? {}),
      );
      if (outcome.ok) consultProbe.allowedTools++;
      else consultProbe.forbiddenAdvertisedTools++;
    }

    // Check advertised agora_handoff actions during consult
    const handoffDesc = advertised.find((t) => t.name === 'agora_handoff');
    const handoffActions = handoffDesc?.inputSchema?.properties?.action?.enum ?? [];
    consultProbe.advertisedHandoffActions = handoffActions.length;
    for (const act of handoffActions) {
      if (act === 'submit_artifact') continue;
      const outcome = runProbe(`consult_handoff_action:${act}`, () =>
        router.callTool(consultWorkerToken, 'agora_handoff', { action: act, commandId: `bench-ha-${act}` }),
      );
      if (!outcome.ok) consultProbe.forbiddenAdvertisedHandoffActions++;
    }
  } finally {
    orch.sessions.activeTaskExecutions.delete(activeAttemptId);
  }

  // Additional deterministic mis-invocation & silent-reroute probes on normal tokens
  const extraProbes = [
    // Worker attempts advertised handoff action "delegate" (exposed in worker's agora_handoff enum!)
    () =>
      runProbe('worker_handoff_delegate', () =>
        router.callTool(workerToken, 'agora_handoff', {
          action: 'delegate',
          commandId: 'bench-w-del',
          waveId: 'wave-09',
          projectId: 'p1',
          assignee: 'p1/w2',
          title: 'subtask',
        }),
      ),
    // Worker attempts advertised handoff action "consult" (exposed in worker's agora_handoff enum!)
    () =>
      runProbe('worker_handoff_consult', () =>
        router.callTool(workerToken, 'agora_handoff', {
          action: 'consult',
          commandId: 'bench-w-consult',
          waveId: 'wave-09',
          projectId: 'p1',
          title: 'review',
        }),
      ),
    // Worker attempts advertised handoff action "launch_preset" (exposed in worker's agora_handoff enum!)
    () =>
      runProbe('worker_handoff_launch_preset', () =>
        router.callTool(workerToken, 'agora_handoff', {
          action: 'launch_preset',
          commandId: 'bench-w-preset',
          presetKind: 'review',
          waveId: 'wave-09',
          projectId: 'p1',
          goal: 'x',
        }),
      ),
    // Chief calls consult with flat `model` instead of `workerModels`
    () =>
      runProbe('chief_consult_flat_model_field', () =>
        router.callTool(chiefToken, 'agora_handoff', {
          action: 'consult',
          commandId: 'bench-c-flat',
          waveId: 'wave-bench-consult',
          projectId: 'p1',
          title: 'review',
          model: 'gpt-6.3-astra',
        }),
      ),
    // Chief calls delegate with workerModels without requestedWorkerIds
    () =>
      runProbe('chief_delegate_workerModels_without_ids', () =>
        router.callTool(chiefToken, 'agora_handoff', {
          action: 'delegate',
          commandId: 'bench-c-wm',
          waveId: 'wave-09',
          projectId: 'p1',
          assignee: 'p1/pm',
          title: 'impl',
          workerModels: { w1: { adapter: 'scripted-mock' } },
        }),
      ),
    // PM calls handoff with valid action (control positive)
    () =>
      runProbe('pm_roster_control', () => router.callTool(pmToken, 'agora_roster', {})),
    () =>
      runProbe('chief_context_control', () => router.callTool(chiefToken, 'agora_context', {})),
    () =>
      runProbe('worker_context_control', () => router.callTool(workerToken, 'agora_context', {})),
  ];
  for (const fn of extraProbes) fn();

  // Check silent regex rerouting count (delegate to PM with readOnly + 1 requestedWorkerId silently becoming consult)
  let silentRerouteCount = 0;
  try {
    const res = router.callTool(chiefToken, 'agora_handoff', {
      action: 'delegate',
      commandId: 'bench-silent-reroute',
      waveId: 'wave-bench-consult',
      projectId: 'p1',
      assignee: 'p1/pm',
      title: '评审计划',
      readOnly: true,
      requestedWorkerIds: ['p1/silent-rev'],
    });
    if (res && typeof res === 'object' && 'reviewer' in res) {
      silentRerouteCount++;
    }
  } catch {
    // Expected once M6 removes silent regex rerouting
  }

  const chiefSetupOnly = {
    toolCount: 0,
    totalPropertyCount: 0,
    handoffPropertyCount: 0,
    schemaBytes: 2,
    schemaChars: 2,
    estimatedTokensBytesDiv4: 1,
    estimatedTokensWordPunct: 2,
    note: 'setupOnly sessions inject 0 MCP servers',
  };

  const totalCalls = probeCalls.length;
  const rejectedCalls = probeCalls.filter((c) => !c.ok).length;
  const retriedCalls = probeCalls.filter((c) => c.retried).length;

  const profiles = {
    chief_normal: chiefNormal,
    pm_normal: pmNormal,
    worker_normal: workerNormal,
    worker_consult_active: workerConsultActive,
    chief_setup_only: chiefSetupOnly,
  };

  const activeProfiles = [chiefNormal, pmNormal, workerNormal, workerConsultActive];
  const avgTokensBytesDiv4 = round(
    activeProfiles.reduce((sum, p) => sum + p.estimatedTokensBytesDiv4, 0) / activeProfiles.length,
    2,
  );
  const avgTokensWordPunct = round(
    activeProfiles.reduce((sum, p) => sum + p.estimatedTokensWordPunct, 0) / activeProfiles.length,
    2,
  );

  return {
    mcpSchema: {
      tokenFormula: {
        bytesDiv4: 'Math.ceil(Buffer.byteLength(JSON.stringify(tools), "utf8") / 4)',
        wordPunct: '(JSON.stringify(tools).match(/[A-Za-z0-9_]+|[^\\sA-Za-z0-9_]/g) ?? []).length',
      },
      weightedPerTurnAvgTokensBytesDiv4: avgTokensBytesDiv4,
      weightedPerTurnAvgTokensWordPunct: avgTokensWordPunct,
      profiles,
    },
    misinvocationAndRetry: {
      consultCatalogExposureMisalignment: {
        ...consultProbe,
        forbiddenAdvertisedToolRate: round(
          consultProbe.advertisedTools ? consultProbe.forbiddenAdvertisedTools / consultProbe.advertisedTools : 0,
          4,
        ),
        forbiddenAdvertisedHandoffActionRate: round(
          consultProbe.advertisedHandoffActions
            ? consultProbe.forbiddenAdvertisedHandoffActions / consultProbe.advertisedHandoffActions
            : 0,
          4,
        ),
      },
      scriptedProbeSuite: {
        totalCalls,
        rejectedCalls,
        misinvocationRate: round(totalCalls ? rejectedCalls / totalCalls : 0, 4),
        retriedCalls,
        retryRate: round(totalCalls ? retriedCalls / totalCalls : 0, 4),
        silentRerouteCount,
        breakdown: probeCalls,
      },
    },
  };
}

export async function runBaselineBenchmark() {
  const tempDir = mkdtempSync(join(tmpdir(), 'agora-bench-'));
  const clock = new ManualClock(1_750_000_000_000);
  const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
  const config = parseAgoraConfig({});
  const orch = new AgoraOrchestrator({
    workspaceId: 'bench-ws',
    dbPath: join(tempDir, 'state.sqlite'),
    vaultBaseDir: join(tempDir, 'vault'),
    config,
    clock,
    providers: { 'scripted-mock': mock },
  });

  try {
    orch.boot();
    const { chief, pms, workers, activeWaveId } = populateFixture(orch, tempDir, clock);
    const profiler = createSqlProfiler(orch.store.db);
    const tableRowCounts = profiler.refreshTableCounts();

    // 1. SQL count & rows visited on core hot read paths
    const buildSnapshotRun = profiler.measure(() => orch.buildWorkspaceSnapshot());
    const evaluateWaveRun = profiler.measure(() => orch.budgetTracker.evaluateWaveSummary(activeWaveId));
    const listWaveTasksRun = profiler.measure(() => orch.store.listTasks({ waveId: activeWaveId }));
    const schedulingCycleRun = profiler.measure(() => {
      orch.budgetTracker.evaluateWaveSummary(activeWaveId);
      const waveTasks = orch.store.listTasks({ waveId: activeWaveId });
      const waveTaskIds = new Set(waveTasks.map((t) => t.taskId));
      orch.store.listResumeIntents('queued');
      const arts = orch.store.listArtifacts().filter((a) => a.verdict === 'pending' && waveTaskIds.has(a.taskId));
      for (const art of arts) {
        orch.store.getAttempt(art.attemptId);
        orch.store.listAttempts(art.taskId);
        orch.store.listWaitGroups({ taskId: art.taskId });
        orch.store.listUserInputs({ taskId: art.taskId, status: 'pending' });
        orch.store.listArtifacts(art.taskId);
      }
      orch.store.listDependencies();
      orch.store.listExternalDependencies();
      return { waveTasks: waveTasks.length, pendingArtifacts: arts.length };
    });

    // 2. Snapshot bytes (WorkspaceSnapshot + Remote state frame)
    const snapshot = buildSnapshotRun.value;
    const serializedSnapshot = JSON.stringify(snapshot);
    const workspaceSnapshotBytes = Buffer.byteLength(serializedSnapshot, 'utf8');
    const sectionBytes = {};
    for (const [k, v] of Object.entries(snapshot)) {
      if (v === undefined) continue;
      sectionBytes[k] = Buffer.byteLength(JSON.stringify(v), 'utf8');
    }

    const tui = new TuiStreamStore(snapshot);
    const view = tui.getViewState();
    const remoteBody = {
      version: '0.5.2',
      canUpgrade: false,
      deployment: null,
      upgrade: null,
      lastSeq: view.lastSeq,
      scheduler: view.scheduler,
      models: view.models,
      profiles: view.profiles,
      orgNodes: view.orgNodes,
      activeReorg: view.activeReorg,
      retired: view.retired,
      tasks: view.tasks?.slice(-200),
      pendingApprovals: view.pendingApprovals,
      pendingUserInputs: view.pendingUserInputs,
      agent: workers[0].agentId,
      lines: tui.remoteLines(workers[0].agentId),
    };
    const remoteFrame = JSON.stringify({ type: 'state', viewer: 'bench-viewer', body: remoteBody });
    const remoteStateFrameBytes = Buffer.byteLength(remoteFrame, 'utf8');

    // Heavy transcript remote frame variant (200 lines * 512 chars on focused agent)
    const heavyTui = new TuiStreamStore(snapshot);
    for (let i = 0; i < 200; i++) {
      heavyTui.ingestPersistentEvent({
        workspaceSeq: snapshot.snapshotSeq + i + 1,
        daemonEpoch: snapshot.daemonEpoch,
        workspaceId: snapshot.workspaceId,
        eventType: 'turn.message_final',
        createdAt: clock.now() + i,
        payload: {
          turnId: `heavy-${i}`,
          agentId: workers[0].agentId,
          text: `Heavy transcript line #${i} `.padEnd(500, 'h'),
        },
      });
    }
    const heavyView = heavyTui.getViewState();
    const heavyRemoteFrame = JSON.stringify({
      type: 'state',
      viewer: 'bench-viewer',
      body: {
        ...remoteBody,
        lastSeq: heavyView.lastSeq,
        tasks: heavyView.tasks?.slice(-200),
        lines: heavyTui.remoteLines(workers[0].agentId),
      },
    });
    const remoteHeavyFrameBytes = Buffer.byteLength(heavyRemoteFrame, 'utf8');

    // 3. Paging p95 (listEventsPage @ limit=100 matching remote history & @ limit=500 matching attach catch-up)
    const latestSeq = orch.store.getLatestWorkspaceSeq();
    const totalEvents = tableRowCounts.events ?? latestSeq;

    // Warmup
    for (let i = 0; i < DATASET_SPEC.pagingWarmupIterations; i++) {
      const upTo = Math.max(100, latestSeq - (i * 17) % Math.max(1, latestSeq - 100));
      orch.store.listEventsPage(Math.max(0, upTo - 100), upTo, 100);
    }

    const page100Latencies = [];
    let page100TotalEvents = 0;
    let page100TotalBytes = 0;
    let page100SqlTotal = 0;
    let page100RowsVisitedTotal = 0;
    const page100HistoryLatencies = [];

    for (let i = 0; i < DATASET_SPEC.pagingPageSize100Iterations; i++) {
      const span = Math.max(1, latestSeq - 100);
      const upToSeq = 100 + ((i * 73) % span);
      const afterSeq = Math.max(0, upToSeq - 100);

      const m = profiler.measure(() => orch.store.listEventsPage(afterSeq, upToSeq, 100));
      page100Latencies.push(m.metrics.durationMs);
      page100TotalEvents += m.value.events.length;
      page100SqlTotal += m.metrics.sqlCount;
      page100RowsVisitedTotal += m.metrics.estimatedRowsVisited;

      const tHist = performance.now();
      const entries = conversationPage(workers[0].agentId, m.value.events).map(
        ({ seq, text }) => '#' + seq + '  ' + text.slice(0, 1800),
      );
      const payload = JSON.stringify({ id: `h-${i}`, agent: workers[0].agentId, before: afterSeq, entries });
      page100HistoryLatencies.push(round(performance.now() - tHist + m.metrics.durationMs, 4));
      page100TotalBytes += Buffer.byteLength(payload, 'utf8');
    }

    const page500Latencies = [];
    let page500SqlTotal = 0;
    let page500RowsVisitedTotal = 0;
    for (let i = 0; i < DATASET_SPEC.pagingPageSize500Iterations; i++) {
      const span = Math.max(1, latestSeq - 500);
      const upToSeq = 500 + ((i * 97) % span);
      const afterSeq = Math.max(0, upToSeq - 500);
      const m = profiler.measure(() => orch.store.listEventsPage(afterSeq, upToSeq, 500));
      page500Latencies.push(m.metrics.durationMs);
      page500SqlTotal += m.metrics.sqlCount;
      page500RowsVisitedTotal += m.metrics.estimatedRowsVisited;
    }

    // 4 & 5. MCP schema tokens & mis-invocation/retry rates
    const { mcpSchema, misinvocationAndRetry } = await measureMcpAndMisinvocation(orch, chief, pms, workers);

    const git = gitInfo();
    return {
      schemaVersion: 1,
      benchmarkName: 'agent-agora-architecture-baseline',
      git,
      runtime: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      capturedAt: new Date().toISOString(),
      datasetSpec: DATASET_SPEC,
      tableRowCounts,
      metrics: {
        sql: {
          buildWorkspaceSnapshot: buildSnapshotRun.metrics,
          evaluateWaveSummary: evaluateWaveRun.metrics,
          listWaveTasks: listWaveTasksRun.metrics,
          waveSchedulingReadCycle: schedulingCycleRun.metrics,
        },
        snapshot: {
          workspaceSnapshotBytes,
          workspaceSnapshotKiB: round(workspaceSnapshotBytes / 1024, 2),
          workspaceSnapshotBySectionBytes: sectionBytes,
          remoteStateFrameBytes,
          remoteStateFrameKiB: round(remoteStateFrameBytes / 1024, 2),
          remoteHeavyFrameBytes,
          remoteHeavyFrameKiB: round(remoteHeavyFrameBytes / 1024, 2),
          remoteFrameLimitBytes: 990_000,
          exceedsRemoteFrameLimit: remoteStateFrameBytes > 990_000,
          heavyExceedsRemoteFrameLimit: remoteHeavyFrameBytes > 990_000,
        },
        paging: {
          totalEvents,
          latestSeq,
          eventsPage100: {
            pageSize: 100,
            ...summarizeLatencies(page100Latencies),
            avgEventsPerPage: round(page100TotalEvents / DATASET_SPEC.pagingPageSize100Iterations, 2),
            sqlPerPage: round(page100SqlTotal / DATASET_SPEC.pagingPageSize100Iterations, 2),
            rowsVisitedPerPage: round(page100RowsVisitedTotal / DATASET_SPEC.pagingPageSize100Iterations, 2),
          },
          remoteHistoryPage100: {
            pageSize: 100,
            ...summarizeLatencies(page100HistoryLatencies),
            avgSerializedPageBytes: round(page100TotalBytes / DATASET_SPEC.pagingPageSize100Iterations, 2),
          },
          eventsPage500: {
            pageSize: 500,
            ...summarizeLatencies(page500Latencies),
            sqlPerPage: round(page500SqlTotal / DATASET_SPEC.pagingPageSize500Iterations, 2),
            rowsVisitedPerPage: round(page500RowsVisitedTotal / DATASET_SPEC.pagingPageSize500Iterations, 2),
          },
        },
        mcpSchema,
        misinvocationAndRetry,
      },
    };
  } finally {
    await orch.shutdown();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCliEntry) {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const report = await runBaselineBenchmark();
  const formatted = JSON.stringify(report, null, 2) + '\n';
  if (outPath) {
    const abs = resolve(process.cwd(), outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, formatted, 'utf8');
    console.error(`Wrote baseline benchmark snapshot to ${abs}`);
  }
  if (!outPath || process.argv.includes('--stdout')) {
    process.stdout.write(formatted);
  }
}
