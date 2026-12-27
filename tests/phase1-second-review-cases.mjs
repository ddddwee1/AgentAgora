// Phase 1 二审。只回放本地数据，绝不启动真实引擎或执行样本中的工具。
// node --import tsx --test --test-reporter=spec --test-timeout=4000 tests/phase1-second-review-cases.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'
import { CodexAppServerAdapter, AgyAcpAdapter } from '../packages/adapters/src/index.ts'
import { createFakeSpawn, threadReply } from '../packages/adapters/src/__tests__/fake-stdio-process.ts'
import { ScriptedMockAdapter } from '../packages/adapters/src/testing/index.ts'

const cwd = process.cwd()
const host = 'phase1-recheck'
const input = {
  hostSessionId: host, cwd,
  permissionMode: 'yolo', systemPrompt: 'offline', mcpServers: [],
  principal: {
    workspaceId: 'review', projectId: 'p', agentId: 'w', generation: 1,
    role: 'worker', allowedScopes: ['project:p'],
    fileScope: { projectRoots: [cwd], writableRoots: [cwd], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] }
  }
}
const turn = (adapter, turnId) => Array.fromAsync(adapter.startTurn(host, { turnId, prompt: 'offline' }))
const fixture = filename => JSON.parse(readFileSync(new URL('../packages/adapters/fixtures/' + filename, import.meta.url), 'utf8'))
const respond = (c, msg, result) => c.send({ id: msg.id, result })
const inbound = trace => trace.filter(row => row.direction === 'inbound').map(row => row.envelope)

// 从真实录制文件中取两轮的启动、用量和完成报文，不向引擎发送任何日志内容。
async function codexUsage(t) {
  const raw = fixture('codex-0.171.0-scenarios-sample.json').resumeAndApproval
  const rows = inbound(raw)
  const starts = raw.flatMap((r, i) => r.direction === 'outbound' && r.envelope.method === 'turn/start' ? [i] : [])
  const resumed = rows.find(e => e.result?.thread)?.result
  const batches = starts.map((start, i) => {
    const messages = inbound(raw.slice(start+1, starts[i+1] ?? raw.length))
    return messages.filter(e => e.result?.turn || ['turn/started', 'thread/tokenUsage/updated', 'turn/completed'].includes(e.method))
  })
  let i = 0
  const { spawnFn } = createFakeSpawn((c, msg) => {
    if (msg.method === 'initialize') respond(c, msg, rows.find(e => e.result?.userAgent).result)
    if (msg.method === 'thread/resume') respond(c, msg, {...resumed, ...threadReply(msg,resumed.thread.id)})
    if (msg.method === 'turn/start') {
      for (const e of batches[i++]) {
        if (e.result?.turn) respond(c, msg, e.result)
        else c.send(e)
      }
    }
  })
  const a = new CodexAppServerAdapter({ spawnFn })
  await a.openSession({ ...input, resumeNativeSessionId: resumed.thread.id })
  t.after(() => a.closeSession(host))
  return [await turn(a, 't2'), await turn(a, 't3')]
}

test('14 Codex 录制样本的单步轮次与两轮累计值', async t => {
  const [t2,t3] = await codexUsage(t)
  assert.equal(t2.at(-1).usage.turnUsage.totalTokens, 24330)
  assert.deepEqual([t2,t3].map(ev => ev.at(-1).usage.sessionCumulativeUsage.totalTokens), [66531,123298])
})

test('15 Codex 同一会话连续两轮之间的累计差值应等于多步轮次总量', async t => {
  const [t2,t3] = await codexUsage(t)
  const previous = t2.at(-1).usage.sessionCumulativeUsage.totalTokens
  const current = t3.at(-1).usage
  assert.equal(current.turnUsage.totalTokens, current.sessionCumulativeUsage.totalTokens - previous)
})

test('16 关闭正在等待审批的脚本会话应结束原轮且不抛 SessionNotFoundError', async () => {
  const a = new ScriptedMockAdapter({ onTurn: async ctx => {
    await ctx.waitForApproval(1, 'offline')
  } })
  await a.openSession(input)
  const events = turn(a, 'mock-wait')
  await a.closeSession(host)
  const ended = (await events).filter(e => ['turn.completed','turn.failed','turn.cancelled'].includes(e.type))
  assert.deepEqual(ended.map(e => e.type), ['turn.cancelled'])
})

const agyReplay = inbound(fixture('agy-1.5.21-replay-sample.json'))
const agySamples = fixture('agy-1.5.30-scenarios-sample.json')
async function makeAgy(t, onPrompt) {
  const { spawnFn } = createFakeSpawn((c, msg) => {
    if (msg.method === 'initialize') respond(c, msg, agyReplay.find(e => e.result?.agentInfo).result)
    if (msg.method === 'session/new') respond(c, msg, agyReplay.find(e => e.result?.sessionId).result)
    if (msg.method === 'session/prompt') onPrompt(c, msg)
    if (['session/close','session/set_model','session/set_mode','session/set_config_option'].includes(msg.method)) {
      respond(c, msg, {})
    }
  })
  const a = new AgyAcpAdapter({ spawnFn })
  await a.openSession({ ...input, model: 'gemini-4-hydrogen-low' })
  t.after(() => a.closeSession(host))
  return a
}

// 同一份单轮样本，只改变内存替身的回包时机。
for (const [id, sync] of [['17', false], ['18', true]]) {
  test(id + ' AGY ' + (sync ? '同步' : '异步') + '回放时起始事件应在首位', async t => {
    const a = await makeAgy(t, (c, msg) => {
      const send = () => {
        for (const e of agyReplay) if (e.method === 'session/update') c.send(e)
        respond(c, msg, agyReplay.find(e => e.result?.stopReason).result)
      }
      if (sync) send()
      else setImmediate(send)
    })
    const ev = await turn(a,'sample')
    assert.equal(ev.at(-1).type, 'turn.completed')
    assert.equal(ev.filter(e => e.type === 'turn.started').length, 1)
    assert.equal(ev[0].type, 'turn.started')
  })
}

// 从样本取原生结果字段，组合成新会话的“正常、取消、正常”三轮。
test('19 AGY 新会话的累计量包含引擎已报告的取消轮用量', async t => {
  const normal = inbound(agySamples.resumeAndApproval).map(e => e.result).filter(r => r?.stopReason === 'end_turn')
  const cancelled = inbound(agySamples.cancel).find(e => e.result?.stopReason === 'cancelled').result
  const results = [normal[0], cancelled, normal[1]]
  let i = 0
  const a = await makeAgy(t, (c, msg) => setImmediate(() => respond(c, msg, results[i++])))
  const all = []
  for (const name of ['first','cancelled','last']) all.push((await turn(a, name)).at(-1))
  assert.deepEqual(all.map(x => x.type), ['turn.completed','turn.cancelled','turn.completed'])
  const total = results.reduce((n,r) => n+r.usage.totalTokens, 0)
  assert.equal(all.at(-1).usage.sessionCumulativeUsage.totalTokens, total)
})

test('20 Codex 绑定前的业务提问也应排在 turn.started 之后', async t => {
  const { spawnFn, connections } = createFakeSpawn((c, msg) => {
    if (msg.method === 'initialize') respond(c,msg,{ userAgent: 'review/0.171.0' })
    if (msg.method === 'thread/start') respond(c,msg,threadReply(msg, 'th'))
  })
  const a = new CodexAppServerAdapter({ spawnFn })
  await a.openSession(input)
  t.after(() => a.closeSession(host))
  const c = connections[0]
  const events = turn(a, 'input')
  const start = c.received.find(m => m.method === 'turn/start')
  c.send({ id: 'q', method: 'item/tool/requestUserInput', params: {
    threadId: 'th', turnId: 'n', itemId: 'i', isBlocking: true, questions: [{id:'format', question:'Format?'}]
  } })
  respond(c,start,{turn:{id:'n',status:'inProgress'}})
  await flush()
  c.send({ method:'turn/completed', params:{threadId:'th',turn:{id:'n',status:'completed'}} })
  const relevant = (await events).filter(e => ['turn.started','user_input.requested'].includes(e.type))
  assert.deepEqual(relevant.map(e => e.type), ['turn.started','user_input.requested'])
})

// 同一个宿主会话有两个并发创建者。允许串行重开、合并或拒绝第二个调用。
// 不论选择哪种方案，最后 closeSession 都应回收这一会话的所有模拟进程。
for (const [id, Provider] of [['21', CodexAppServerAdapter], ['22', AgyAcpAdapter]]) {
  test(id + ' ' + Provider.name + ' 并发打开同一宿主会话后不遗留失去引用的进程', async () => {
    const pending = new Set()
    const fake = createFakeSpawn((c, msg) => {
      if (msg.method === 'initialize') {
        respond(c, msg, Provider === AgyAcpAdapter
          ? agyReplay.find(e => e.result?.agentInfo).result
          : { userAgent: 'review/0.171.0' })
      }
      if (msg.method === 'thread/start') respond(c, msg, threadReply(msg, 'th'))
      if (msg.method === 'session/new') respond(c, msg, { modes:{ currentModeId:'auto' },sessionId: 's' })
      if (msg.method === 'session/close') respond(c, msg, {})
    })
    const a = new Provider({ spawnFn: (...args) => {
      const child = fake.spawnFn(...args)
      pending.add(child)
      child.on('exit', () => pending.delete(child))
      return child
    } })
    try {
      const results = await Promise.allSettled([a.openSession(input), a.openSession(input)])
      assert.ok(results.some(r => r.status === 'fulfilled'))
      await a.closeSession(host)
      await flush()
      assert.equal(pending.size, 0)
    } finally {
      for (const c of fake.connections) c.exit()
    }
  })
}
