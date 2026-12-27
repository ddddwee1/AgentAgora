// 从项目根目录运行 node --import tsx --test --test-reporter=spec --test-timeout=15000 tests/phase1-third-review-cases.mjs
// 仅启动内存替身。模拟进程退出与录制报文均不调用外部引擎或工具。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'
import { AgyAcpAdapter, CodexAppServerAdapter } from '../packages/adapters/src/index.ts'
import { createFakeSpawn, threadReply } from '../packages/adapters/src/__tests__/fake-stdio-process.ts'

const host = 'round-three'
const cwd = process.cwd()
const input = {
  hostSessionId: host, cwd, permissionMode: 'yolo',
  principal: {
    workspaceId: 'review', projectId: 'p', agentId: 'w', role: 'worker',
    allowedScopes: ['project:p'], generation: 1,
    fileScope: { projectRoots: [cwd], writableRoots: [cwd], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] }
  },
  systemPrompt: 'offline', mcpServers: []
}
const run = (adapter, turnId) => Array.fromAsync(adapter.startTurn(host, { turnId, prompt: 'offline' }))
const reply = (c, m, result) => c.send({ id: m.id, result })
const loadSample = file => JSON.parse(readFileSync(new URL('../packages/adapters/fixtures/' + file, import.meta.url)))
const inbound = group => group.filter(r => r.direction === 'inbound').map(r => r.envelope)
const codexTrace = loadSample('codex-0.171.0-scenarios-sample.json')
const agyTrace = loadSample('agy-1.5.30-scenarios-sample.json')

async function checkReopen(Provider, delayed) {
  const isAgy = Provider === AgyAcpAdapter
  const init = inbound((isAgy ? agyTrace : codexTrace).resumeAndApproval)[0].result
  const fake = createFakeSpawn((c,m) => {
    if (m.method === 'initialize') reply(c,m,init)
    if (m.method === 'thread/start') reply(c,m,threadReply(m, 'thread'))
    if (m.method === 'turn/start') reply(c,m,{ turn: { id: 'n1', status: 'inProgress' } })
    if (m.method === 'session/new') reply(c,m,{ modes:{ currentModeId:'auto' },sessionId: 'session' })
    if (m.method === 'session/close') reply(c,m,{})
  })
  let exited = false
  let overlap = false
  let cancelledTooEarly = false
  let cleanupTimer
  const a = new Provider({ spawnFn: (...args) => {
    if (fake.connections.length && !exited) overlap = true
    const child = fake.spawnFn(...args)
    if (fake.connections.length === 1) {
      child.on('exit', () => { exited = true })
      if (delayed) {
        // 模拟终止请求已发出，但 2.3 秒后才能观测到退出。仅替换 FakeChildProcess。
        child.kill = () => {
          cleanupTimer ??= setTimeout(() => fake.connections[0].exit(0), 2300)
          return true
        }
      }
    }
    return child
  } })
  try {
    await a.openSession(input)
    const stream = run(a,'active')
    await flush()
    const observed = stream.then(events => {
      if (!exited && events.some(e => e.type === 'turn.cancelled')) cancelledTooEarly = true
      return events
    })
    const outcomes = await Promise.allSettled([a.closeSession(host), a.openSession(input)])
    if (!delayed) assert.deepEqual(outcomes.map(o => o.status), ['fulfilled', 'fulfilled'])
    if (!exited) fake.connections[0].exit(0)
    const events = await observed
    assert.equal(events.filter(e => ['turn.completed','turn.cancelled','turn.failed'].includes(e.type)).length, 1)
    assert.deepEqual({cancelledTooEarly, overlap}, {cancelledTooEarly:false, overlap:false})
  } finally {
    clearTimeout(cleanupTimer)
    for (const c of fake.connections) c.exit(0)
    await a.closeSession(host).catch(() => {})
  }
}

for (const [base, Provider] of [[23,CodexAppServerAdapter],[25,AgyAcpAdapter]]) {
  test(base+' '+Provider.name+' 普通退出与紧接的同 ID 重开', () => checkReopen(Provider,false))
  test((base+1)+' '+Provider.name+' 延迟退出时不得提前确认取消或重建第二个进程',
    () => checkReopen(Provider,true))
}

// 从现有样本取用量与生命周期字段，保留轮次顺序。没有执行录制的工具。
// 对照与变体唯一的差别是是否省略指定的中间通知。
async function replayCodex(t, gap) {
  const rows = inbound(codexTrace.resumeAndApproval)
  const resumed = rows.find(e => e.result?.thread).result
  const batches = []
  for (const row of [...rows,...inbound(codexTrace.cancel)]) {
    if (row.result?.turn) batches.push({start:row.result, events:[]})
    if (batches.length && ['thread/tokenUsage/updated','turn/completed'].includes(row.method))
      batches.at(-1).events.push(row)
  }
  let i=0
  const {spawnFn} = createFakeSpawn((c,m) => {
    if (m.method === 'initialize') reply(c,m,rows[0].result)
    if (m.method === 'thread/resume') reply(c,m, {...resumed, ...threadReply(m,resumed.thread.id)})
    if (m.method === 'turn/start') {
      const index = i++
      const batch = batches[index]
      reply(c,m,batch.start)
      for (const entry of batch.events) {
        if (gap && index===1 && entry.method==='thread/tokenUsage/updated') continue
        c.send(entry)
      }
    }
  })
  const a = new CodexAppServerAdapter({spawnFn})
  await a.openSession({...input,resumeNativeSessionId:resumed.thread.id})
  t.after(() => a.closeSession(host))
  const ends=[]
  for (const key of ['resumed','multiple','interrupted']) ends.push((await run(a,key)).at(-1))
  assert.deepEqual(ends.map(e => e.type), ['turn.completed','turn.completed','turn.cancelled'])
  return ends
}

test('27 Codex 连续录制快照下，多步整轮、末步与下一取消轮分别结算',async t => {
  const [,multi,cancelled] = await replayCodex(t,false)
  assert.equal(multi.usage.turnUsage.totalTokens,56767)
  assert.equal(multi.usage.lastStepUsage.totalTokens,28450)
  assert.equal(cancelled.usage.turnUsage.totalTokens,0)
})

test('28 Codex 某一轮没有快照时，不把该轮和下一轮的总增量整个算给下一轮',async t => {
  const [,multi,cancelled] = await replayCodex(t,true)
  assert.equal(multi.usage?.turnUsage?.totalTokens,undefined)
  const attributed = cancelled.usage?.turnUsage?.totalTokens
  assert.ok(attributed === undefined || attributed === 0,
    '相邻可见快照之间跨越了两轮，取消轮却被计入 '+attributed+' tokens')
})

const updates = inbound(agyTrace.resumeAndApproval).filter(e =>
  e.method==='session/update' && e.params.update.sessionUpdate==='usage_update')
const final = inbound(agyTrace.resumeAndApproval).find(e => e.result?.usage?.totalTokens===26788).result
for (const [n, omit] of [[29,false],[30,true]]) {
  test(n+' AGY '+(omit?'省略末次进度通知时':'进度通知完整时')+'按终态报文结算',async t => {
    const init = inbound(agyTrace.resumeAndApproval)[0].result
    const {spawnFn} = createFakeSpawn((c,m) => {
      if (m.method==='initialize') reply(c,m,init)
      if (m.method==='session/new') reply(c,m,{ modes:{ currentModeId:'auto' },sessionId:updates[1].params.sessionId})
      if (m.method==='session/prompt') {
        c.send(updates[1])
        if (!omit) c.send(updates[2])
        reply(c,m,final)
      }
      if (m.method==='session/close') reply(c,m,{})
    })
    const a = new AgyAcpAdapter({spawnFn})
    await a.openSession(input)
    t.after(() => a.closeSession(host))
    const end = (await run(a,'test')).at(-1)
    assert.equal(end.type,'turn.completed')
    assert.equal(end.usage.turnUsage.totalTokens, final.usage.totalTokens)
    assert.equal(end.usage.sessionCumulativeUsage.totalTokens, final.usage.totalTokens)
  })
}
