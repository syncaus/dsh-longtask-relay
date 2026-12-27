// F15: contract fixes around push-state (unknown, never cached as a fact) and the Feishu connection / receipts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { askPush, createPushStates, pushLine } from '../../lib/push-state.js'
import { CONNECTION_STALE_MS, createFeishu, snapshotOf } from '../../lib/feishu.js'

const UNKNOWN = { branch: null, upstream: null, ahead: null, behind: null, unknown: true }

function raw(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)) }
async function waitFor(predicate, what = 'condition') {
  for (let i = 0; i < 400; i += 1) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function repositoryWithUpstream(base) {
  const remote = join(base, 'remote.git').replaceAll('\\', '/')
  raw(base, 'init', '--bare', '-q', remote)
  const work = join(base, 'work')
  raw(base, 'init', '-q', '-b', 'main', work)
  raw(work, 'config', 'user.name', 't')
  raw(work, 'config', 'user.email', 't@t')
  raw(work, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(work, 'a.txt'), 'one\n')
  raw(work, 'add', 'a.txt')
  raw(work, 'commit', '-q', '-m', 'one')
  raw(work, 'remote', 'add', 'origin', remote)
  raw(work, 'push', '-q', '-u', 'origin', 'main')
  return { remote, work }
}

test('F15 push-state 有 upstream 时 ahead/behind 正确；无 upstream、detached 与仓库外仍是确定状态', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-push-'))
  const { remote, work } = repositoryWithUpstream(base)

  const clean = await askPush(work)
  assert.deepEqual(clean, { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 })
  assert.equal(clean.unknown, undefined)
  assert.match(pushLine(clean), /^branch main: nothing left to push to origin\/main \(as of the last fetch\)$/)

  writeFileSync(join(work, 'a.txt'), 'two\n')
  raw(work, 'add', 'a.txt')
  raw(work, 'commit', '-q', '-m', 'two')
  const ahead = await askPush(work)
  assert.deepEqual(ahead, { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0 })
  assert.match(pushLine(ahead), /^branch main: 1 commit\(s\) not pushed to origin\/main \(as of the last fetch\)$/)

  // Another clone pushes a commit; after a fetch the workspace is one ahead and one behind.
  const other = join(base, 'other')
  raw(base, 'clone', '-q', '-b', 'main', remote, other)
  raw(other, 'config', 'user.name', 't')
  raw(other, 'config', 'user.email', 't@t')
  raw(other, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(other, 'b.txt'), 'remote\n')
  raw(other, 'add', 'b.txt')
  raw(other, 'commit', '-q', '-m', 'remote work')
  raw(other, 'push', '-q', 'origin', 'main')
  raw(work, 'fetch', '-q', 'origin')
  const both = await askPush(work)
  assert.deepEqual(both, { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 1 })
  assert.match(pushLine(both), /^branch main: 1 commit\(s\) not pushed to origin\/main, 1 behind \(as of the last fetch\)$/)

  // A branch that genuinely has no upstream still reports that fact.
  raw(work, 'checkout', '-q', '-b', 'solo')
  const solo = await askPush(work)
  assert.deepEqual(solo, { branch: 'solo', upstream: null, ahead: 0, behind: 0 })
  assert.equal(pushLine(solo), 'branch solo has no upstream: none of its commits are pushed')

  raw(work, 'checkout', '-q', '--detach', 'HEAD')
  const detached = await askPush(work)
  assert.deepEqual(detached, { branch: null, upstream: null, ahead: 0, behind: 0 })
  assert.equal(pushLine(detached), 'detached HEAD: these commits are on no branch and cannot be pushed as they are')

  const outside = mkdtempSync(join(tmpdir(), 'relay-f15-outside-'))
  assert.equal(await askPush(outside), null, 'outside a repository there is nothing to report')
  assert.equal(pushLine(null), null)
})

test('F15 push-state 查询失败/超时返回 unknown：不当成 0，不输出 nothing left/has no upstream，残留 stdout 也不误判', async () => {
  // A repository git cannot parse: the query fails for real, and it is not "outside a repository".
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-fail-'))
  const broken = join(base, 'broken')
  raw(base, 'init', '-q', '-b', 'main', broken)
  writeFileSync(join(broken, '.git', 'config'), '[broken\n')
  const failed = await askPush(broken)
  assert.deepEqual(failed, UNKNOWN)
  assert.equal(pushLine(failed), null)
  assert.doesNotMatch(String(pushLine(failed)), /nothing left to push|has no upstream/)

  // A missing / failing working directory is unknown, not "outside a repository".
  assert.deepEqual(await askPush(join(base, 'no-such-directory')), UNKNOWN)

  // Timeout: git never answers; the query is abandoned, the child is killed, and the state is unknown.
  const killed = []
  const timedOut = await askPush(broken, { timeoutMs: 40, start: () => ({ kill: () => killed.push(true) }) })
  assert.deepEqual(timedOut, UNKNOWN)
  assert.deepEqual(killed, [true], 'the timed out git process is killed')
  assert.equal(pushLine(timedOut), null)

  // Per-query failures: the upstream lookup fails with an unrelated error, or rev-list fails / prints garbage.
  const call = (steps) => {
    let index = 0
    return (_args, _options, callback) => {
      const step = steps[index]
      index += 1
      step(callback)
    }
  }
  const gitError = (code, stderr) => Object.assign(new Error(`git exited ${code}`), { code })
  const upstreamFails = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(gitError(128, 'fatal: unable to read something\n'), '', 'fatal: unable to read something\n'),
    ]),
  })
  assert.deepEqual(upstreamFails, UNKNOWN)
  const countsFail = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(null, 'origin/main\n', ''),
      cb => cb(gitError(1, 'fatal: bad object\n'), '', 'fatal: bad object\n'),
    ]),
  })
  assert.deepEqual(countsFail, UNKNOWN)
  const countsGarbage = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(null, 'origin/main\n', ''),
      cb => cb(null, 'not-a-count\n', ''),
    ]),
  })
  assert.deepEqual(countsGarbage, UNKNOWN)
  // A timed out query that still printed something before dying is unknown as well.
  const partial = await askPush(broken, {
    start: call([cb => cb(Object.assign(new Error('timed out'), { code: null, killed: true }), 'main', '')]),
  })
  assert.deepEqual(partial, UNKNOWN)
})

test('F15 push-state createPushStates 不缓存失败或 unknown：下次 of() 立即重试，成功后按 60 秒缓存', async () => {
  const answers = []
  const ask = () => new Promise((resolve, reject) => answers.push({ resolve, reject }))
  let clock = 10_000
  const states = createPushStates({ ask, now: () => clock })
  const cwd = '/virtual/workspace'

  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 1)
  // While the first query is pending a second look does not start another one.
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 1)
  // An explicit unknown answer is a failed query: not kept for a minute.
  answers[0].resolve({ ...UNKNOWN })
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 2, 'unknown must not be cached for KEEP_MS')
  // A rejected query is just as unknown and retried immediately too.
  answers[1].reject(new Error('git failed'))
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 3)

  // A real answer is kept: for 60 seconds the cached value is served without asking git again.
  const good = { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 }
  answers[2].resolve(good)
  await flush()
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 3)
  clock += 59_000
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 3)

  // After the minute it asks again, serving the old answer while the new query is pending.
  clock += 2_000
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 4)
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 4, 'one query in flight at a time')
  answers[3].resolve({ branch: 'main', upstream: 'origin/main', ahead: 3, behind: 1 })
  await flush()
  assert.equal(states.of(cwd).ahead, 3)
  assert.equal(answers.length, 4)

  // A failed refresh drops the stale answer instead of presenting it as current, and the next look retries.
  clock += 61_000
  states.of(cwd)
  assert.equal(answers.length, 5)
  answers[4].resolve({ ...UNKNOWN })
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 6)
  answers[5].resolve(good)
  await flush()
  assert.deepEqual(states.of(cwd), good)
})

test('F15 push-state createPushStates 接真实 git：损坏仓库查询失败不留缓存，修好后下次 of() 立即重试成功', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-live-'))
  const { work } = repositoryWithUpstream(base)
  const configFile = join(work, '.git', 'config')
  const goodConfig = readFileSync(configFile, 'utf8')
  writeFileSync(configFile, `${goodConfig}\n[broken\n`)
  let calls = 0
  let settled = 0
  const states = createPushStates({
    ask: (cwd) => {
      calls += 1
      return askPush(cwd).finally(() => { settled += 1 })
    },
  })
  assert.equal(states.of(work), null)
  await waitFor(() => settled === 1, 'the first (failing) query')
  assert.equal(calls, 1)
  writeFileSync(configFile, goodConfig)
  assert.equal(states.of(work), null, 'the failed query has no state to return yet; it starts a retry')
  assert.equal(calls, 2, 'the failed query was not cached for the minute')
  await waitFor(() => states.of(work) !== null, 'the retried query to answer')
  assert.equal(calls, 2)
  assert.equal(states.of(work).branch, 'main')
  assert.equal(states.of(work).upstream, 'origin/main')
  assert.equal(states.of(work).ahead, 0)
  assert.equal(states.of(work).behind, 0)
  assert.equal(calls, 2, 'the good answer is cached')
})

// ---- Feishu connection contract (real @larksuiteoapi/node-sdk 1.78 WSClient behaviour modelled by the fake) ----

const FEISHU_CONFIG = { feishuEnabled: true, feishuAppId: 'cli_0123456789abcdef', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }

function withClock(t, start = 1_000_000) {
  const realNow = Date.now
  const clock = { now: start }
  Date.now = () => clock.now
  t.after(() => { Date.now = realNow })
  return clock
}

/**
 * A stand-in for the real SDK: start() resolves while the socket is still connecting, and resolves without connecting
 * at all when appId does not match its regex; only connect() opens the socket and fires onReady.
 */
function realisticSdk() {
  const world = { started: 0, wsList: [], cards: [], patches: [], triggers: [], startState: undefined, patchError: null }
  const sdk = {
    Client: class {
      constructor(options) {
        this.options = options
        this.im = {
          message: {
            create: async ({ data }) => { world.cards.push(JSON.parse(data.content)); return { data: { message_id: `om_${world.cards.length}` } } },
            patch: async ({ path, data }) => {
              world.patches.push({ messageId: path.message_id, card: JSON.parse(data.content), appId: options.appId })
              if (typeof world.patchError === 'function') {
                const refusal = world.patchError(world.patches.length)
                if (refusal) throw refusal
              }
              return { data: {} }
            },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class { register(handlers) { world.triggers.push(handlers['card.action.trigger']); return this } },
    WSClient: class {
      constructor(options) { this.options = options; this.state = 'idle'; this.closed = false; world.wsList.push(this) }
      start() {
        world.started += 1
        if (!/^cli_[0-9a-fA-F]{16}$/.test(this.options.appId)) return Promise.resolve()
        this.state = world.startState ?? 'connecting'
        return Promise.resolve()
      }
      close() { this.closed = true; this.state = 'closed' }
      getConnectionStatus() { return { state: this.state } }
      connect() { this.state = 'connected'; this.options.onReady?.() }
      fail(message = 'WebSocket reconnect exhausted') { this.state = 'failed'; this.options.onError?.(new Error(message)) }
    },
  }
  return { sdk, world }
}

function feishuBridge(sdk, overrides = {}) {
  const notes = { infos: [], warns: [], audits: [] }
  const state = { config: { ...FEISHU_CONFIG } }
  const bridge = createFeishu({
    config: () => state.config,
    host: 'host-test',
    current: () => undefined,
    scanned: () => true,
    act: async () => '已处理',
    audit: event => notes.audits.push(event),
    warn: message => notes.warns.push(message),
    info: message => notes.infos.push(message),
    loadSdk: async () => sdk,
    ...overrides,
  })
  return { bridge, notes, state }
}

test('F15 feishu connection syncNow 不只凭 ws.start() resolve 记就绪：connecting 期间未就绪且不记 started，connected/onReady 后才就绪', async (t) => {
  withClock(t)
  const { sdk, world } = realisticSdk()
  const { bridge, notes } = feishuBridge(sdk)
  try {
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    const ws = world.wsList[0]
    assert.equal(ws.state, 'connecting')
    assert.equal(bridge.ready(), false, 'start() resolved but the socket is not open yet')
    assert.equal(bridge.state().connected, false)
    assert.equal(bridge.state().connection, 'connecting')
    assert.equal(notes.infos.some(line => /long connection started/.test(line)), false, 'started must not be logged when ws.start() merely resolves')

    // Still connecting on the next tick: no started log, no rebuild before the stale threshold, and sendTest reports connecting.
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    assert.equal(bridge.ready(), false)
    assert.equal(notes.infos.some(line => /long connection started/.test(line)), false)
    const pendingTest = await bridge.sendTest()
    assert.equal(pendingTest.ok, false)
    assert.equal(pendingTest.state.connected, false)
    assert.equal(pendingTest.state.connection, 'connecting')
    assert.match(pendingTest.message, /连接状态/)

    // Real SDK: the socket opens, onReady fires and the status turns connected.
    ws.connect()
    assert.equal(bridge.ready(), true)
    assert.equal(bridge.state().connected, true)
    assert.equal(bridge.state().connection, 'connected')
    assert.equal(notes.infos.filter(line => /long connection started/.test(line)).length, 1, 'started is logged once when the connection is really ready')
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1, 'a ready connection is kept')
    assert.equal(notes.infos.filter(line => /long connection started/.test(line)).length, 1)

    const sent = await bridge.sendTest()
    assert.equal(sent.ok, true, sent.message)
    assert.equal(sent.state.connected, true)
    assert.equal(sent.state.connection, 'connected')
    assert.equal(world.cards.length, 1, 'the test card went out over the ready connection')
  } finally {
    bridge.close()
  }
})

test('F15 feishu connection 既有假 SDK（start resolve、getConnectionStatus connected、appId 非真实格式）仍视为就绪', async () => {
  const legacy = {
    Client: class { constructor() { this.im = { message: {}, chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) } } } },
    EventDispatcher: class { register() { return this } },
    WSClient: class { start() { return Promise.resolve() } close() {} getConnectionStatus() { return { state: 'connected' } } },
  }
  const { bridge, notes, state } = feishuBridge(legacy)
  state.config = { ...FEISHU_CONFIG, feishuAppId: 'cli_test' }
  try {
    await bridge.sync()
    await flush()
    assert.equal(bridge.ready(), true)
    assert.equal(bridge.state().connected, true)
    assert.equal(bridge.state().connection, 'connected')
    assert.equal(notes.infos.filter(line => /long connection started/.test(line)).length, 1)
  } finally {
    bridge.close()
  }
  // An SDK without getConnectionStatus at all keeps the old "start() resolving is ready" contract.
  const older = { ...legacy, WSClient: class { start() { return Promise.resolve() } close() {} } }
  const second = feishuBridge(older)
  try {
    await second.bridge.sync()
    await flush()
    assert.equal(second.bridge.ready(), true)
    assert.equal(second.bridge.state().connected, true)
    assert.equal(second.bridge.state().connection, 'connected')
  } finally {
    second.bridge.close()
  }
})

test('F15 feishu connection running 非空但连接 idle/failed 超过阈值：记录失败原因、安全 close 并重建', async (t) => {
  const clock = withClock(t)
  const { sdk, world } = realisticSdk()
  world.startState = 'idle' // the first socket never opens and never fails: running stays occupied
  const { bridge, notes } = feishuBridge(sdk)
  try {
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    const ws1 = world.wsList[0]
    assert.equal(ws1.state, 'idle')
    assert.equal(bridge.ready(), false)
    assert.equal(bridge.state().error, null, 'no failure recorded yet')

    // Before the threshold a sync neither warns nor rebuilds.
    clock.now += CONNECTION_STALE_MS - 1
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    assert.equal(ws1.closed, false)
    assert.equal(notes.warns.length, 0)

    // At the threshold: the reason is recorded, the stale connection is closed safely and a fresh one is opened.
    clock.now += 1
    world.startState = undefined
    await bridge.sync()
    await flush()
    assert.equal(ws1.closed, true, 'the stale idle connection is closed')
    assert.equal(world.started, 2, 'a fresh connection is built')
    assert.equal(world.wsList.length, 2)
    assert.match(notes.warns[0], /long connection is not ready/)
    assert.match(notes.warns[0], /idle/)
    assert.match(notes.warns[0], /rebuilding/)
    assert.equal(bridge.state().connected, false)
    assert.equal(bridge.state().connection, 'connecting')
    assert.match(bridge.state().error, /idle/)
    assert.equal(notes.infos.some(line => /long connection started/.test(line)), false, 'neither the idle connection nor the connecting one is logged as started')
    const ws2 = world.wsList[1]
    assert.equal(ws2.state, 'connecting')
    ws2.connect()
    assert.equal(bridge.ready(), true)
    assert.equal(bridge.state().connected, true)
    assert.equal(notes.infos.filter(line => /long connection started/.test(line)).length, 1)

    // A ready connection that drops to reconnecting is not judged by its age: the threshold counts from the drop.
    ws2.state = 'reconnecting'
    await bridge.sync()
    await flush()
    assert.equal(ws2.closed, false)
    assert.equal(world.started, 2, 'a just-dropped connection gets the threshold to reconnect')
    assert.equal(bridge.ready(), false)
    assert.equal(bridge.state().connection, 'reconnecting')
    clock.now += CONNECTION_STALE_MS - 1
    await bridge.sync()
    await flush()
    assert.equal(ws2.closed, false)
    assert.equal(world.started, 2)

    // A connection stuck in failed is recorded with that state and rebuilt as well.
    ws2.state = 'failed'
    clock.now += 1
    await bridge.sync()
    await flush()
    assert.equal(ws2.closed, true, 'the stale failed connection is closed')
    assert.equal(world.started, 3)
    assert.match(notes.warns.at(-1), /failed/)
    assert.match(notes.warns.at(-1), /rebuilding/)
    assert.match(bridge.state().error, /failed/)
    const ws3 = world.wsList[2]
    ws3.connect()
    assert.equal(bridge.ready(), true)
    assert.equal(bridge.state().connected, true)
  } finally {
    bridge.close()
  }
})

test('F15 feishu connection 非法 appId 格式：状态与错误可见、旧连接关闭、sendTest 带出连接状态', async (t) => {
  withClock(t)
  const { sdk, world } = realisticSdk()
  const { bridge, notes, state } = feishuBridge(sdk)
  state.config = { ...FEISHU_CONFIG, feishuAppId: 'cli_not-a-valid-app-id' }
  try {
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    const ws = world.wsList[0]
    assert.equal(ws.closed, true, 'the connection the real SDK leaves idle is closed')
    assert.equal(bridge.ready(), false)
    const status = bridge.state()
    assert.equal(status.connected, false)
    assert.equal(status.connection, 'disconnected')
    assert.ok(status.error !== null, 'the error is visible in state()')
    assert.match(status.error, /invalid feishuAppId format/)
    assert.equal(notes.infos.some(line => /long connection started/.test(line)), false)
    assert.ok(notes.warns.some(line => /invalid feishuAppId format/.test(line)))

    const testResult = await bridge.sendTest()
    await flush()
    assert.equal(testResult.ok, false)
    assert.ok(testResult.state !== undefined, 'sendTest carries the connection state')
    assert.equal(testResult.state.connected, false)
    assert.match(testResult.state.error ?? '', /invalid feishuAppId format/)
    assert.ok(['idle', 'disconnected'].includes(testResult.state.connection), `connection state carried: ${testResult.state.connection}`)
    assert.match(testResult.message, /invalid feishuAppId format/)
    assert.match(testResult.message, /连接状态/)
  } finally {
    bridge.close()
  }
})

// ---- Feishu failed receipts: patch never fails silently, timeout failures use finishCard retries ----

function waitingItem() {
  return { key: 'commands:chain-1:hash', chainId: 'chain-1', title: 'demo', text: '1 条验证命令等你批准：\nnpm test', action: { type: 'approve-commands', commands: ['npm test'] } }
}

test('F15 feishu receipt 超时后动作失败的回执走 finishCard：写卡失败记 not updated/tried again，退避到期后重试成功', async (t) => {
  const clock = withClock(t)
  const { sdk, world } = realisticSdk()
  world.patchError = count => (count === 1 ? new Error('temporary card failure') : null)
  const item = waitingItem()
  let rejectAction
  const { bridge, notes } = feishuBridge(sdk, {
    current: () => item,
    act: () => new Promise((_resolve, reject) => { rejectAction = reject }),
    answerMs: 30,
  })
  try {
    await bridge.sync()
    await flush()
    world.wsList[0].connect()
    assert.equal(bridge.ready(), true)
    const handler = world.triggers.at(-1)
    assert.equal(typeof handler, 'function')
    const value = { v: 1, host: 'host-test', key: item.key, act: 'approve-commands', snap: snapshotOf(item) }
    const answer = await handler({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_receipt' }, action: { value, form_value: {} } })
    assert.equal(answer.toast.type, 'info')
    assert.match(answer.toast.content, /正在处理/)
    assert.equal(typeof rejectAction, 'function', 'the action is running when the answer times out')
    rejectAction(new Error('action exploded'))
    await flush()
    await flush()
    assert.equal(world.patches.length, 1, 'the failure receipt is written through finishCard')
    assert.match(JSON.stringify(world.patches[0].card), /上次操作没有做成：action exploded/)
    assert.ok(world.patches[0].card.body.elements.some(element => element.tag === 'button'), 'the still waiting item keeps its buttons')
    assert.match(notes.warns[0], /om_receipt not updated/)
    assert.match(notes.warns[0], /temporary card failure/)
    assert.match(notes.warns[0], /tried again/)

    // Before the backoff is due nothing is rewritten.
    await bridge.sync()
    await flush()
    assert.equal(world.patches.length, 1)

    // Due: the same receipt is tried again (15 s later) without acting again, and succeeds.
    clock.now += 15_000
    await bridge.sync()
    await flush()
    assert.equal(world.patches.length, 2)
    assert.equal(world.patches[1].messageId, 'om_receipt')
    assert.match(JSON.stringify(world.patches[1].card), /上次操作没有做成：action exploded/)
    assert.ok(notes.infos.some(line => /om_receipt updated at try 2/.test(line)))
  } finally {
    bridge.close()
  }
})

test('F15 feishu receipt 断线时 patch 抛错不静默：失败回执记 not updated/tried again，重连后重试成功', async (t) => {
  const clock = withClock(t)
  const { sdk, world } = realisticSdk()
  const item = waitingItem()
  let rejectAction
  const { bridge, notes } = feishuBridge(sdk, {
    current: () => item,
    act: () => new Promise((_resolve, reject) => { rejectAction = reject }),
    answerMs: 30,
  })
  try {
    await bridge.sync()
    await flush()
    const ws1 = world.wsList[0]
    ws1.connect()
    assert.equal(bridge.ready(), true)
    const handler = world.triggers.at(-1)
    const value = { v: 1, host: 'host-test', key: item.key, act: 'approve-commands', snap: snapshotOf(item) }
    const answer = await handler({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_drop' }, action: { value, form_value: {} } })
    assert.equal(answer.toast.type, 'info')

    // The long connection drops (the SDK gave up): running is null when the action fails afterwards.
    ws1.fail('exhausted')
    assert.equal(bridge.state().connected, false)
    rejectAction(new Error('boom after disconnect'))
    await flush()
    await flush()
    assert.equal(world.patches.length, 0)
    assert.ok(notes.warns.some(line => /om_drop not updated: not connected \(tried again later\)/.test(line)), `patch must throw when disconnected and finishCard must record the retry: ${JSON.stringify(notes.warns)}`)

    // Still disconnected before the reconnect backoff: nothing to retry with.
    await bridge.sync()
    await flush()
    assert.equal(world.started, 1)
    assert.equal(world.patches.length, 0)

    // After the 15 s backoff the connection is rebuilt and the due receipt is written on it.
    clock.now += 15_000
    await bridge.sync()
    await flush()
    assert.equal(world.started, 2, 'the connection is rebuilt')
    assert.equal(world.wsList.length, 2)
    assert.equal(world.patches.length, 1, 'the failed receipt is retried on the rebuilt connection')
    assert.equal(world.patches[0].messageId, 'om_drop')
    assert.match(JSON.stringify(world.patches[0].card), /上次操作没有做成：boom after disconnect/)
    assert.ok(notes.infos.some(line => /om_drop updated at try 2/.test(line)))
    assert.equal(world.started, 2, 'retrying the receipt never reruns the action')

    // The rebuilt connection becomes ready and the bridge works again.
    world.wsList[1].connect()
    assert.equal(bridge.ready(), true)
  } finally {
    bridge.close()
  }
})
