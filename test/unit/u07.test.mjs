// U07: the panel's update, language and polling. Each case is named after the source item it proves (M45, L21 of
// .relay/sets/review-1.15.0.md; U07b: M47; U07c adds L19, L20).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { applyPluginUpdate, checkPluginUpdate } from '../../lib/update.js'
import { loadClient } from './client-kit.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', windowsHide: true, encoding: 'utf8' })
const head = cwd => git(cwd, 'rev-parse', 'HEAD').trim()
const manifest = version => JSON.stringify({ name: 'dsh-longtask-relay', version })

/**
 * A working tree with an upstream one commit ahead.
 * @param {{ pkgRel?: string, bump?: boolean }} [options] - pkgRel: where the package sits in the tree ('' = its root);
 *   bump: the upstream commit raises the version.
 */
function fixture({ pkgRel = '', bump = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'u07-update-'))
  const origin = join(base, 'origin.git')
  const work = join(base, 'work')
  const peer = join(base, 'peer')
  const pkgDir = pkgRel === '' ? work : join(work, pkgRel)
  mkdirSync(origin, { recursive: true })
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), manifest('1.0.0'))
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(work, 'init', '-q', '-b', 'main')
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'v1.0.0')
  git(work, 'remote', 'add', 'origin', origin)
  git(work, 'push', '-q', '-u', 'origin', 'main')
  git(base, 'clone', '-q', origin, peer)
  const peerPkg = pkgRel === '' ? peer : join(peer, pkgRel)
  writeFileSync(join(peerPkg, 'package.json'), manifest(bump ? '1.1.0' : '1.0.0'))
  writeFileSync(join(peerPkg, 'code.js'), 'export const v = 2\n')
  git(peer, 'add', '-A')
  git(peer, 'commit', '-q', '-m', 'upstream')
  git(peer, 'push', '-q')
  return { work, pkgDir, upstream: head(peer) }
}

/**
 * rpApplyUpdate over a Host whose `/api` answers from `answers` (endpoint → value; an Error is a refusal), with the
 * panel's own Chinese strings.
 */
function panelWith(answers) {
  const calls = []
  const rpc = async (endpoint, args) => {
    calls.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    const value = answers[endpoint]
    if (value === undefined) return { ok: false, error: { code: 'gateway/unknown-method', message: `no ${endpoint}` } }
    return value instanceof Error ? { ok: false, error: { code: 'gateway/invalid-arguments', message: value.message } } : { ok: true, value }
  }
  const { rpApplyUpdate } = loadClient(['rpApplyUpdate'], { rpc, lookup: () => undefined })
  return { calls, run: async () => JSON.parse(JSON.stringify(await rpApplyUpdate())) }
}
const toggles = calls => calls.filter(entry => entry.endpoint === 'pluginManager/setPluginEnabled').map(entry => entry.args)

const pulled = { ok: true, upToDate: false, previousCommit: 'a1b2c3d4e5f6a7b8c9d0', commit: 'ffff', repoRoot: 'D:/plugins/relay', entryId: 'entry-7', reloadRequired: true }

// ---- M45 ------------------------------------------------------------------------------------------------------------

test('M45 「更新」用参数 id 只调一次 setPluginEnabled(id, true)，应用后重载页面', async () => {
  const { calls, run } = panelWith({ 'relay/applyUpdate': pulled, 'pluginManager/setPluginEnabled': { application: 'applied', changed: false } })
  const outcome = await run()
  assert.deepEqual(toggles(calls), [{ id: 'entry-7', enabled: true }], 'one call, the argument named as the Host names it')
  assert.equal(outcome.reload, true)
})

test('M45 拉取后没有新提交时不重载', async () => {
  const { calls, run } = panelWith({ 'relay/applyUpdate': { ...pulled, upToDate: true, commit: pulled.previousCommit, reloadRequired: false } })
  const outcome = await run()
  assert.deepEqual(toggles(calls), [])
  assert.equal(outcome.reload, false)
  assert.match(outcome.note, /已是最新/)
})

test('M45 重载失败时说明原因，并给出旧提交和回退命令', async () => {
  const failed = await panelWith({ 'relay/applyUpdate': pulled, 'pluginManager/setPluginEnabled': { application: 'failed', changed: false, error: { code: 'operation-error', diagnostic: 'boom' } } }).run()
  assert.equal(failed.reload, false)
  assert.match(failed.note, /operation-error \(boom\)/)
  assert.match(failed.note, /旧提交是 a1b2c3d4e5f6/)
  assert.ok(failed.note.includes('git -C "D:/plugins/relay" reset --hard a1b2c3d4e5f6'), failed.note)
  const refused = await panelWith({ 'relay/applyUpdate': pulled, 'pluginManager/setPluginEnabled': new Error('missing "id"; unexpected "entryId"') }).run()
  assert.equal(refused.reload, false)
  assert.match(refused.note, /missing "id"/)
  assert.match(refused.note, /a1b2c3d4e5f6/)
  const restart = await panelWith({ 'relay/applyUpdate': pulled, 'pluginManager/setPluginEnabled': { application: 'restart-required', changed: false, restartReason: 'no-hmr' } }).run()
  assert.equal(restart.reload, false)
  assert.match(restart.note, /重启 DSH/)
  assert.match(restart.note, /a1b2c3d4e5f6/)
})

test('M45 拉取失败时说明原因', async () => {
  const outcome = await panelWith({ 'relay/applyUpdate': { ok: false, reason: 'pull-failed', message: 'fatal: Not possible to fast-forward' } }).run()
  assert.equal(outcome.reload, false)
  assert.match(outcome.note, /Not possible to fast-forward/)
})

test('M45 宿主端更新记下旧提交；上游改了代码没升版号也要重载', async () => {
  const { pkgDir, upstream } = fixture({ bump: false })
  const before = head(pkgDir)
  const applied = await applyPluginUpdate(pkgDir)
  assert.equal(applied.ok, true)
  assert.equal(applied.previousCommit, before)
  assert.equal(applied.commit, upstream)
  assert.equal(applied.upToDate, false)
  assert.equal(applied.reloadRequired, true)
  const again = await applyPluginUpdate(pkgDir)
  assert.equal(again.upToDate, true)
  assert.equal(again.reloadRequired, false)
})

// ---- L21 ------------------------------------------------------------------------------------------------------------

test('L21 插件装在别的 git 项目里时，「更新」不拉那个项目，面板说明原因和更新办法', async () => {
  const { work, pkgDir } = fixture({ pkgRel: 'vendor/dsh-longtask-relay' })
  const before = head(work)
  const check = await checkPluginUpdate(pkgDir, { wait: true })
  assert.equal(check.available, false)
  assert.equal(check.reason, 'foreign-repo')
  assert.equal(check.repoRoot, work)
  const applied = await applyPluginUpdate(pkgDir)
  assert.equal(applied.ok, false)
  assert.equal(applied.reason, 'foreign-repo')
  assert.equal(head(work), before, 'the other project was not pulled')
  const { calls, run } = panelWith({ 'relay/applyUpdate': applied })
  const outcome = await run()
  assert.deepEqual(toggles(calls), [])
  assert.ok(outcome.note.includes(work), outcome.note)
  assert.match(outcome.note, /重新安装/)
})

test('L21 插件就在自己仓库根目录时读得到上游的版本号', async () => {
  const { pkgDir } = fixture()
  const check = await checkPluginUpdate(pkgDir, { wait: true })
  assert.equal(check.reason, 'ok')
  assert.equal(check.available, true)
  assert.equal(check.latestVersion, '1.1.0')
})

// ---- M47 ------------------------------------------------------------------------------------------------------------

/** A page whose visibility the test sets, and timers the test fires by hand. */
function fakePage() {
  const intervals = new Map()
  let ids = 0
  const listeners = []
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, listener) => { if (type === 'visibilitychange') listeners.push(listener) },
  }
  return {
    document,
    intervals,
    globals: {
      document,
      setInterval: (fn) => { ids += 1; intervals.set(ids, fn); return ids },
      clearInterval: (id) => { intervals.delete(id) },
    },
    tick: () => { for (const fn of [...intervals.values()]) fn() },
    show: (state) => { document.visibilityState = state; for (const listener of listeners) listener() },
  }
}

test('M47 面板全文只有一个轮询定时器', () => {
  const source = readFileSync(join(import.meta.dirname, '..', '..', 'client.js'), 'utf8')
  assert.equal(source.split('setInterval(').length - 1, 1, 'every periodic read goes through rpSubscribe')
})

test('M47 多个视图共用一个轮询器；页面隐藏时停，回到前台立即各取一次', () => {
  const page = fakePage()
  const { rpSubscribe } = loadClient(['rpSubscribe'], { globals: page.globals })
  const runs = { a: 0, b: 0 }
  const stopA = rpSubscribe(() => { runs.a += 1 })
  const stopB = rpSubscribe(() => { runs.b += 1 })
  assert.deepEqual(runs, { a: 1, b: 1 }, 'each runs once when it subscribes')
  assert.equal(page.intervals.size, 1, 'one timer for both')
  page.tick()
  assert.deepEqual(runs, { a: 2, b: 2 })
  page.show('hidden')
  assert.equal(page.intervals.size, 0, 'a hidden page has no timer')
  page.tick()
  assert.deepEqual(runs, { a: 2, b: 2 }, 'nothing is read while hidden')
  page.show('visible')
  assert.deepEqual(runs, { a: 3, b: 3 }, 'shown again: every view reads at once')
  assert.equal(page.intervals.size, 1)
  stopA()
  stopB()
  assert.equal(page.intervals.size, 0, 'no subscriber, no timer')
})

test('M47 定时器在页面隐藏后的下一拍自己停下', () => {
  const page = fakePage()
  const { rpSubscribe } = loadClient(['rpSubscribe'], { globals: page.globals })
  let runs = 0
  rpSubscribe(() => { runs += 1 })
  page.document.visibilityState = 'hidden'
  page.tick()
  assert.equal(runs, 1)
  assert.equal(page.intervals.size, 0)
})

test('M47 面板带回上次的修订号；没变时拿回原来那个对象，同一读取并发只发一次', async () => {
  const sent = []
  let content = { chains: [{ chainId: 'A' }], inbox: [] }
  const rpc = async (endpoint, args) => {
    sent.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    const revision = JSON.stringify(content)
    return { ok: true, value: args?.since === revision ? { unchanged: true, revision } : { ...content, revision } }
  }
  const { rpRead } = loadClient(['rpRead'], { rpc })
  const [first, shared] = await Promise.all([rpRead('relay/listChains'), rpRead('relay/listChains')])
  assert.equal(sent.length, 1, 'two views asking at once share one request')
  assert.equal(first, shared)
  const second = await rpRead('relay/listChains')
  assert.equal(sent[1].args.since, first.revision, 'the revision goes back')
  assert.equal(second, first, 'unchanged: the very object the panel had')
  content = { chains: [{ chainId: 'A' }, { chainId: 'B' }], inbox: [] }
  const third = await rpRead('relay/listChains')
  assert.equal(third.chains.length, 2)
  await rpRead('relay/listChains', {}, { share: false })
  assert.equal(sent.at(-1).args.since, third.revision)
})

test('M47 listChains、chainDetail 带修订号；没变时不回内容、不读审计，变了再回', async (t) => {
  const { host, chainId, store } = await frozenChain(t)
  const listed = host.remote.listChains()
  assert.equal(typeof listed.revision, 'string')
  assert.ok(Array.isArray(listed.chains))
  assert.deepEqual(host.remote.listChains(listed.revision), { unchanged: true, revision: listed.revision })
  const detail = host.remote.chainDetail(chainId)
  assert.equal(typeof detail.revision, 'string')
  assert.ok(Array.isArray(detail.features))
  let reads = 0
  const readAudit = store.readAudit
  store.readAudit = function counted(...args) { reads += 1; return readAudit.apply(this, args) }
  t.after(() => { store.readAudit = readAudit })
  const same = host.remote.chainDetail(chainId, detail.revision)
  assert.deepEqual(same, { unchanged: true, revision: detail.revision }, 'no detail content when nothing changed')
  assert.equal(reads, 0, 'the audit is not read again while it did not grow')
  host.remote.setPaused(chainId, true)
  const changed = host.remote.chainDetail(chainId, detail.revision)
  assert.notEqual(changed.unchanged, true)
  assert.notEqual(changed.revision, detail.revision)
  assert.ok(Array.isArray(changed.features))
  assert.ok(reads > 0, 'a grown audit is read again')
})

/** A chain headed by s1 whose one-feature list is frozen (sealed). */
async function frozenChain(t) {
  const host = createHost({ plugin, config: { pluginVerify: false, featureReview: false, requireCommandApproval: false } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u07-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const dir = join(cwd, '.relay', chainId)
  const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
  writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, features: [{ id: 'F001', title: 'feature F001', priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: ['node -e 0 exits 0'], notes: '' }] }, null, 2))
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nOne feature.\n')
  const frozen = await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.equal(frozen.ok, true, JSON.stringify(frozen))
  const { store } = host.engine.findChain(chainId)
  return { host, chainId, store }
}
