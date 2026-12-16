// Run after pnpm build. Measures a wave summary and all 25 per-task worktree checks on a temporary WAL database.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { AgoraOrchestrator, ManualClock, findUnsettledWorktreeOperationForTask } from '../packages/core/dist/index.js';

const dir = mkdtempSync(join(tmpdir(), 'agora-wt-bench-'));
const org = new AgoraOrchestrator({
  workspaceId: 'bench', dbPath: join(dir, 'state.sqlite'), clock: new ManualClock(),
  vaultBaseDir: join(dir, 'vault'), providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
});
const { store } = org;
function seed(size) {
  store.transaction(() => {
    for (let i = store.listTasks().length; i < size; i++) {
      const waveId = 'w' + Math.floor(i / 25), taskId = 't' + i;
      if (i % 25 === 0) store.createWave({waveId, goal: 'measure', budget: org.config.runtime.waveBudget});
      store.createTask({taskId, waveId, projectId: 'p', title: 'task', assignee: 'p/w', acceptor: 'p/pm', acceptanceCriteria: 'ok'});
      if (i % 5 === 0) store.createWorktreeOperationIntent({
        intentId: 'i' + i, operationType: 'prepare', worktreeId: 'tree' + i, taskId, projectId: 'p',
        targetDir: dir, writeGeneration: 1, holderAgentId: 'p/w', phase: 'completed',
      });
    }
  });
}

function cycle() {
  org.budgetTracker.evaluateWaveSummary('w0');
  for (const task of store.listTasks({waveId: 'w0'})) {
    if (findUnsettledWorktreeOperationForTask(store, task)) throw new Error('Unexpected open operation');
  }
}

try {
  org.boot();
  let rows = 0;
  for (const method of ['listWorktreeOperationIntents', 'listUnsettledWorktreeOperations']) {
    if (!store[method]) continue;
    const query = store[method].bind(store);
    store[method] = (...args) => {
      const result = query(...args);
      rows += result.length;
      return result;
    };
  }
  for (const tasks of [250, 2500]) {
    seed(tasks);
    for (let i = 0; i < 5; i++) cycle();
    rows = 0;
    const times = Array.from({length: 25}, () => {
      const start = performance.now();
      cycle();
      return performance.now() - start;
    }).sort((a, b) => a - b);
    const ms = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
    console.log(JSON.stringify({tasks, samples: times.length, decodedOperationsPerCycle: rows / times.length,
      p50Ms: ms(0.5), p95Ms: ms(0.95)}));
  }
} finally {
  await org.shutdown();
  rmSync(dir, {recursive: true, force: true});
}
