// DSH #6 M9 / M10 / M11 / L4 / L13 / L16: a Feishu connection that cannot be made is rebuilt later and later and said once;
// a leftover folder is deleted beside the chain's work; a split part's dependency on another group gets that group
// merged; an old memory reading does not stand for now; remembered texts follow the language; a late answer to one
// dialog says nothing in the next.
import { cluster, commit, feature, file, group, until, world } from './group-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { createFeishu } from '../../lib/feishu.js'
import { RelayLocks } from '../../lib/locks.js'
import { freeMemorySampler } from '../../lib/machine.js'
import { loadClient } from './client-kit.mjs'

const flush = async (rounds = 8) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }

test('#6 M9 飞书一直连不上：重建间隔越来越长，两种错误轮流出现也各只报一次；连上后重新计', async (t) => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  t.after(() => { Date.now = realNow })
  const sockets = []
  const sdk = {
    Client: class { im = { chat: { list: async () => { throw new Error('getaddrinfo ENOTFOUND') } }, message: {} } },
    EventDispatcher: class { register() { return this } },
    WSClient: class {
      constructor(options) { this.options = options; this.state = 'connecting'; sockets.push(this) }
      start() { return Promise.resolve() }
      close() { this.state = 'closed' }
      getConnectionStatus() { return { state: this.state } }
    },
  }
  const warns = []
  // No feishuChatId: the group list is asked for each time, and fails as well.
  const bridge = createFeishu({
    config: () => ({ feishuEnabled: true, feishuAppId: 'cli_0123456789abcdef', feishuAppSecret: 'secret_test', feishuChatId: '', feishuApprovers: '' }),
    host: 'host-test', current: () => undefined, scanned: () => true, act: async () => '', audit: () => {}, info: () => {},
    warn: message => warns.push(message), loadSdk: async () => sdk,
  })
  t.after(() => bridge.close())
  const pass = async (ms) => { for (let gone = 0; gone < ms; gone += 15_000) { now += 15_000; await bridge.sync(); await flush(2) } }
  await bridge.sync()
  await pass(6 * 3_600_000)
  assert.ok(sockets.length > 5 && sockets.length < 90, `${sockets.length} connections in six hours`)
  assert.equal(warns.filter(text => /not ready/.test(text)).length, 1, warns.join('\n'))
  assert.equal(warns.filter(text => /cannot list/.test(text)).length, 1, warns.join('\n'))

  // Back online: the next connection opens within half an hour, and the next drop is told and mended at once again.
  const before = sockets.length
  for (let tries = 0; sockets.length === before && tries < 31 * 4; tries += 1) await pass(15_000)
  assert.ok(sockets.length > before)
  const last = sockets.at(-1)
  last.state = 'connected'
  last.options.onReady()
  await pass(15_000)
  last.state = 'reconnecting'
  await pass(60_000)
  assert.equal(sockets.at(-1) === last, false, 'rebuilt at once')
  assert.equal(warns.filter(text => /not ready/.test(text)).length, 2)
})

test('#6 M10 上次没删掉的目录在后台删：删除期间不占住整条链', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const folder = join(tmpdir(), 'relay-6-leftover')
    w.store.update(w.chainId, (record) => {
      record.mode = 'cluster'
      record.launchPlan = { groups: [], results: [{ id: 'G1', launched: true, worktree: { path: folder, branch: 'relay/G1', base: 'x' }, merge: { status: 'merged', cleaned: true, leftover: folder } }] }
    })
    let over
    w.engine.removeFolder = () => new Promise((resolve) => { over = resolve })
    const looked = w.engine.lookAfterGroups(w.chain(), w.store).then(() => 'over')
    assert.equal(await Promise.race([looked, new Promise(resolve => setTimeout(resolve, 5000, 'still held'))]), 'over')
    assert.equal(w.engine.busyChains.has(w.chainId), false)
    const dropping = w.engine.droppingFolders.get(folder)
    over(true)
    await dropping
    assert.equal(w.chain().launchPlan.results[0].merge.leftover, undefined)
  } finally {
    w.engine.dispose()
  }
})

test('#6 M11 拆分出来的功能依赖另一个组：那个组全部通过后自动合并，排队的委托随后开工并得知代码在哪', async () => {
  const w = cluster({ features: [feature('F1', file('a/x.js')), feature('F2', file('b/x.js'))], groups: [group('one', 'F1'), group('two', 'F2')] })
  try {
    await w.launch()
    const tree = id => w.results().find(result => result.id === id).worktree
    w.store.update(w.chainId, () => {})
    const document = w.store.readFeatures(w.chainId)
    w.store.writeFeatures(w.chainId, { ...document, features: [...document.features, feature('F1a', { files: ['a/y.js'], dependsOn: ['F2'], splitFrom: 'F1' })] })
    w.freeze()
    w.engine.joinSplitGroups(w.store, w.chainId, [{ id: 'F1a', splitFrom: 'F1' }])
    commit(tree('G2').path, 'b/x.js', 'two\n')
    w.pass('F2')
    await w.engine.mergeForDependents(w.chainId)
    assert.equal(w.results().find(result => result.id === 'G2').merge?.status, 'merged')
    assert.notEqual(w.results().find(result => result.id === 'G1').merge?.status, 'merged', 'its own group is not merged under it')
    const told = w.told.find(text => text.includes('<relay_groups_merged>'))
    assert.match(told ?? '', /F1a[^\n]*relay_spawn/)
    assert.equal(w.engine.delegationWait(w.chain(), w.store.readFeatures(w.chainId), { features: ['F1a'] })?.kind === 'merge', false)
    const { renderDelegationPrompt } = await import('../../lib/prompts.js')
    const prompt = renderDelegationPrompt({ chain: w.chain(), truthDir: w.store.truthDir, parentSessionId: w.headId, note: '', features: [w.feature('F1a')], worktree: tree('G1') })
    assert.match(prompt, /F2, which your features depend on, came from another group/)
    // The host brings that code into the worktree itself: the sandbox keeps a worker from git merge.
    let n = 0
    const prompts = []
    w.host.controller.create = async request => ({ sessionId: w.host.seen({ id: `part-${n += 1}`, cwd: request.cwd }) })
    w.host.controller.prompt = async (request) => { prompts.push(request.content[0].text) }
    const open = () => w.engine.spawnWorker(w.chain(), w.store, w.agent, [w.feature('F1a')], { actor: 'host', cluster: true, group: 'G1', cwd: tree('G1').path, worktree: tree('G1') })
    const theirs = () => readFileSync(join(tree('G1').path, 'b/x.js'), 'utf8').replace('\r', '')
    assert.equal(theirs(), 'b\n')
    await open()
    assert.equal(theirs(), 'two\n')
    assert.match(prompts.at(-1), /The host merged it into your branch/)
    // One that conflicts is left as it was, and the worker is told why.
    commit(tree('G1').path, 'b/x.js', 'mine\n')
    commit(w.cwd, 'b/x.js', 'theirs\n')
    await open()
    assert.equal(theirs(), 'mine\n')
    assert.match(prompts.at(-1), /the host could not merge it into your branch \(/)
    assert.doesNotMatch(renderDelegationPrompt({ chain: w.chain(), truthDir: w.store.truthDir, parentSessionId: w.headId, note: '', features: [w.feature('F1')], worktree: tree('G1') }), /came from another group/)
  } finally {
    w.engine.dispose()
  }
})

test('#6 L4 macOS 空闲内存：隔很久再读时不用旧值，查询失败也不留旧值', () => {
  const clock = { at: 1_000_000 }
  const answers = []
  const sample = freeMemorySampler({ platform: 'darwin', fallback: () => 1, now: () => clock.at, ttlMs: 1000, execFileImpl: (_file, _options, done) => { answers.push(done) } })
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages inactive: 65536.\nPages speculative: 65536.\n'
  sample()
  answers[0](null, vm)
  assert.equal(sample(), 3)
  clock.at += 3_600_000
  assert.equal(sample(), 1, 'an hour old: the figure of now stands until the new one is in')
  answers[1](null, vm)
  assert.equal(sample(), 3)
  clock.at += 2000
  assert.equal(sample(), 3, 'a moment old: it stands meanwhile')
  answers[2](new Error('timed out'))
  assert.equal(sample(), 1)
})

test('#6 L13 只切换界面语言：记住的状态文字和待办跟着换', () => {
  let language = 'zh'
  const { rpCachedStatus, rpBuildItems } = loadClient(['rpCachedStatus', 'rpBuildItems'], { lookup: key => `${language}:${key}` })
  const chain = { chainId: 'A', title: 'A', status: 'paused', pausedBy: 'human', sessionsDetail: [] }
  const items = []
  const chains = [chain]
  const decisions = [{ kind: 'approval', key: 'k1', sessionId: null, toolName: 'bash' }]
  const inbox = []
  const details = {}
  const first = rpCachedStatus(chain, null, items)
  assert.equal(rpCachedStatus(chain, null, items), first, 'remembered')
  assert.match(JSON.stringify(first), /zh:/)
  assert.match(JSON.stringify(rpBuildItems(chains, details, decisions, inbox)), /zh:/)
  language = 'en'
  assert.doesNotMatch(JSON.stringify(rpCachedStatus(chain, null, items)), /zh:/)
  assert.doesNotMatch(JSON.stringify(rpBuildItems(chains, details, decisions, inbox)), /zh:/)
})

test('#6 L16 删除被拒的原因不写进后来打开的另一个弹窗，删除成功也不关掉它', async () => {
  const { rpModal } = loadClient(['rpModal'])
  const nodesOf = (node, out = []) => {
    if (Array.isArray(node)) node.forEach(child => nodesOf(child, out))
    else if (node !== null && typeof node === 'object') { out.push(node); nodesOf(node.children, out); nodesOf(node.props?.children, out) }
    return out
  }
  for (const outcome of [{ ok: false, failure: 'refused' }, { ok: true, value: {} }]) {
    let modal = { type: 'delete', chainId: 'A' }
    const ctx = {
      chainsById: new Map([['A', { chainId: 'A', status: 'paused', title: 'demo', tamper: null, sessionsDetail: [] }]]), details: {}, busy: false,
      act: async () => outcome, setModal: (value) => { modal = typeof value === 'function' ? value(modal) : value }, afterDelete: () => {}, say: () => {},
    }
    nodesOf(rpModal({ ...ctx, modal })).filter(node => typeof node.props?.onClick === 'function' && JSON.stringify(node.children)?.includes('confirmDelete')).at(-1).props.onClick()
    modal = { type: 'purge', chainId: 'B' }
    await flush()
    assert.deepEqual(modal, { type: 'purge', chainId: 'B' })
  }
})

test('DSH 1.17.10 macOS 上申请锁先等到现在的内存读数：不因为读数没到而误拒，真不够时照样拒', async () => {
  const clock = { at: 1_000_000 }
  let pages = 65536 * 8
  let asks = 0
  const vm = () => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${pages}.\nPages inactive: 0.\nPages speculative: 0.\n`
  const read = freeMemorySampler({ platform: 'darwin', fallback: () => 1, now: () => clock.at, ttlMs: 1000, execFileImpl: (_file, _options, done) => { asks += 1; setImmediate(() => done(null, vm())) } })
  const locks = new RelayLocks({ now: () => clock.at, freeBytes: () => read() * 2 ** 30, memoryRead: read.fresh })
  const ask = name => locks.acquire({ sessionId: 's', chainId: null, name, scope: 'machine', minFreeMemoryGb: 4 })
  assert.equal((await ask('one')).held, true, 'the first one ever')
  clock.at += 3_600_000
  assert.equal((await ask('two')).held, true, 'after a quiet hour')
  assert.equal(asks, 2)
  clock.at += 3_600_000
  pages = 65536
  assert.deepEqual((({ held, reason, freeGb }) => ({ held, reason, freeGb }))(await ask('three')), { held: false, reason: 'memory', freeGb: 1 })
  // One that never answers is not waited for beyond vm_stat's own limit: its error settles it.
  const broken = freeMemorySampler({ platform: 'darwin', fallback: () => 1, now: () => clock.at, execFileImpl: () => { throw new Error('ENOENT') } })
  await broken.fresh()
  assert.equal(broken(), 1)
  locks.releaseAll('s')
})
