// 从仓库根目录用 node --import tsx --test tests/phase1-review-cases.mjs 单独运行。
// 只使用内存里的 stdio 替身、录制样本和生产适配器，无模型请求。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { CodexAppServerAdapter, AgyAcpAdapter, selectAcpPermissionOption } from '../packages/adapters/src/index.ts'
import { createFakeSpawn, threadReply } from '../packages/adapters/src/__tests__/fake-stdio-process.ts'
import { ScriptedMockAdapter } from '../packages/adapters/src/testing/index.ts'

const cwd = process.cwd()
const host = 'review'
const input = {
  hostSessionId: host, cwd,
  permissionMode: 'yolo', systemPrompt: 'review', mcpServers: [],
  principal: {
    workspaceId: 'review-ws', projectId: 'p', agentId: 'w', generation: 1,
    role: 'worker', allowedScopes: ['project:p'],
    fileScope: { projectRoots: [cwd], writableRoots: [cwd], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] }
  }
}
const turn = turnId => ({ turnId, prompt: 'test' })
const reply = (conn, request, result) => conn.send({ id: request.id, result })
const emit = (conn, method, params) => conn.send({ method, params: { threadId: 'th', ...params } })
const ack = (conn, req, id) => reply(conn, req, { turn: { id, status: 'inProgress' } })
const done = (conn, id, status = 'completed') => emit(conn, 'turn/completed', { turn: { id, status } })
const delta = (conn, id, text) => emit(conn, 'item/agentMessage/delta', { turnId: id, itemId: 'i-' + id, delta: text })
const startReq = conn => conn.received.filter(m => m.method === 'turn/start').at(-1)
const run = (a, id, signal) => Array.fromAsync(a.startTurn(host, turn(id), signal))

async function makeCodex(t, onStart) {
  const { spawnFn, connections } = createFakeSpawn((c, msg) => {
    if (msg.method === 'initialize') reply(c, msg, { userAgent: 'agora/0.171.0' })
    if (msg.method === 'thread/start') reply(c, msg, threadReply(msg, 'th'))
    if (msg.method === 'turn/start') onStart?.(c, msg)
    if (msg.method === 'turn/interrupt' || msg.method === 'turn/steer') reply(c, msg, {})
  })
  const a = new CodexAppServerAdapter({ spawnFn, requestTimeoutMs: 1000 })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  return [a, connections[0]]
}

test('01 常规启动，异步文本和终态能按序返回', async t => {
  const [a, c] = await makeCodex(t, (c, msg) => ack(c, msg, 'n1'))
  const p = run(a, 'h1')
  await flush()
  delta(c, 'n1', 'ok')
  done(c, 'n1')
  const ev = await p
  assert.deepEqual(ev.map(e => e.type), ['turn.started', 'message.delta', 'turn.completed'])
  assert.equal(ev.at(-1).finalText, 'ok')
})

test('02 Codex 发出启动请求后立刻撤销，迟到的启动响应仍应触发中断', async t => {
  const [a, c] = await makeCodex(t)
  const ac = new AbortController()
  const p = run(a, 'h1', ac.signal)
  const req = startReq(c)
  assert.ok(req)
  ac.abort()
  await flush()
  ack(c, req, 'n1')
  await flush()
  const interrupts = c.received.filter(m => m.method === 'turn/interrupt')
  done(c, 'n1', 'interrupted')
  const ev = await p
  assert.deepEqual([interrupts.length, ev.at(-1).type], [1, 'turn.cancelled'])
})

test('03 Codex 不应把上一轮的迟到文本或结束事件算给第二轮', async t => {
  const [a, c] = await makeCodex(t)
  const first = run(a, 'h1')
  ack(c, startReq(c), 'n1')
  await flush()
  done(c, 'n1')
  await first
  const second = run(a, 'h2')
  ack(c, startReq(c), 'n2')
  await flush()
  delta(c, 'n1', 'old')
  done(c, 'n1')
  delta(c, 'n2', 'new')
  done(c, 'n2')
  assert.equal((await second).at(-1).finalText, 'new')
})

test('04 同步回放仓库 Codex 录制样本，应恰好有一个起始事件且位于第一条', async t => {
  const trace = JSON.parse(readFileSync(new URL('../packages/adapters/fixtures/codex-0.171.0-replay-sample.json', import.meta.url)))
  const incoming = trace.filter(x => x.direction === 'inbound').map(x => x.envelope)
  const { spawnFn } = createFakeSpawn((c, msg) => {
    if (!msg.id) return
    const result = incoming.find(x => x.id === (msg.method==='initialize'?1:msg.method==='thread/start'?2:3)).result
    reply(c, msg, msg.method==='thread/start' ? {...result, ...threadReply(msg,result.thread.id)} : result)
    if (msg.method === 'turn/start') for (const item of incoming) if (item.method) c.send(item)
  })
  const a = new CodexAppServerAdapter({ spawnFn })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  const ev = await run(a, 'h1')
  assert.equal(ev.at(-1).type, 'turn.completed')
  assert.deepEqual([ev[0].type, ev.filter(e => e.type === 'turn.started').length], ['turn.started', 1])
})

test('05 启动期返回 queued 的输入应在绑定原生轮次后送达一次', async t => {
  const [a, c] = await makeCodex(t)
  const p = run(a, 'h1')
  const result = await a.steerTurn(host, 'h1', 'note')
  ack(c, startReq(c), 'n1')
  await flush()
  done(c, 'n1')
  await p
  const calls = c.received.filter(m => m.method === 'turn/steer')
  if (result === 'queued' || result === 'accepted') {
    assert.deepEqual(calls.map(m => [m.params.expectedTurnId, m.params.input[0].text]), [['n1', 'note']])
  } else assert.equal(result, 'rejected')
})

test('06 中断与自然完成竞争，仍要保留引擎的完成证据', async t => {
  const [a, c] = await makeCodex(t, (c, msg) => ack(c, msg, 'n1'))
  const p = run(a, 'h1')
  await flush()
  await a.cancelTurn(host, 'h1')
  done(c, 'n1', 'completed')
  const last = (await p).at(-1)
  assert.ok(last.type === 'turn.completed' || last.nativeStatus === 'completed', JSON.stringify(last))
})

async function makeAgy(t) {
  const { spawnFn, connections } = createFakeSpawn((c, msg) => {
    if (msg.method === 'initialize') reply(c, msg, {
      protocolVersion: 1,
      agentInfo: { name: 'fixture', version: '1.5.30' },
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }
    })
    if (msg.method === 'session/new') reply(c, msg, { modes:{ currentModeId:'auto' },sessionId: 's1' })
    if (msg.method === 'session/close') reply(c, msg, {})
  })
  const a = new AgyAcpAdapter({ spawnFn })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  return [a, connections[0]]
}

test('07 AGY 标准取消应保留原 prompt 的 cancelled 终态', async t => {
  const [a, c] = await makeAgy(t)
  const p = run(a, 'h1')
  await a.cancelTurn(host, 'h1')
  assert.equal(c.received.at(-1).method, 'session/cancel')
  reply(c, c.received.find(m => m.method === 'session/prompt'), { stopReason: 'cancelled' })
  const ev = await p
  assert.deepEqual(ev.map(e => e.type), ['turn.started', 'turn.cancelled'])
})

test('08 AGY 在中断前已产生最终文本且原请求正常完成，保留最终结果供核对', async t => {
  const [a, c] = await makeAgy(t)
  const p = run(a, 'h1')
  c.send({ method: 'session/update', params: {
    sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }
  } })
  await a.cancelTurn(host, 'h1')
  reply(c, c.received.find(m => m.method === 'session/prompt'), { stopReason: 'end_turn' })
  const ev = await p
  assert.ok(ev.some(e => e.finalText === 'done' || (e.type === 'message.final' && e.text === 'done')),
    JSON.stringify(ev))
})

test('09 ACP 有完全匹配的单次选项时保持原选择', () => {
  const once = { optionId: 'this-time', kind: 'allow_once', name: 'Once' }
  const remember = { optionId: 'remember', kind: 'allow_always', name: 'Remember' }
  assert.equal(selectAcpPermissionOption([remember, once], 'allow_once').outcome.optionId, 'this-time')
})

test('10 ACP 缺少单次选项时不应把用户选择改成记住决定', () => {
  const remember = { optionId: 'remember', kind: 'allow_always', name: 'Remember' }
  const mapped = selectAcpPermissionOption([remember], 'allow_once')
  assert.notEqual(mapped.outcome.optionId, 'remember')
})

test('11 ScriptedMockAdapter 应拒绝同会话第二个并发轮次', async t => {
  let release
  const barrier = new Promise(resolve => { release = resolve })
  const a = new ScriptedMockAdapter({ onTurn: async ctx => {
    await barrier
    ctx.emit({ type: 'turn.completed', hostSessionId: host, turnId: ctx.turnId, finalText: '', timestamp: Date.now() })
  } })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  const p = run(a, 'h1')
  let next
  try {
    assert.throws(() => { next = run(a, 'h2') })
  } finally {
    release()
    await Promise.all([p, next])
  }
})

test('12 ScriptedMockAdapter 不执行启动前已经取消的任务', async t => {
  let calls = 0
  const a = new ScriptedMockAdapter({ onTurn: async () => { calls++ } })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  const ev = await run(a, 'h1', AbortSignal.abort())
  assert.deepEqual([calls, ev.at(-1)?.type], [0, 'turn.cancelled'])
})

test('13 Codex 已获得启动回执之后请求取消，原生 interrupted 正常收束', async t => {
  const [a, c] = await makeCodex(t, (c, msg) => ack(c, msg, 'n1'))
  const p = run(a, 'h1')
  await flush()
  assert.equal(await a.cancelTurn(host, 'h1'), 'cancelling')
  done(c, 'n1', 'interrupted')
  assert.equal((await p).at(-1).type, 'turn.cancelled')
})
