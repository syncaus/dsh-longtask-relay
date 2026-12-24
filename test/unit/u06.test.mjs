// U06: panel actions. Each case is named after the source item it proves (M42, M43, X02, P52 of
// .relay/sets/review-1.15.0.md; U06b adds M44, L22, X07).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { loadClient } from './client-kit.mjs'

/** Every element of a rendered tree (client-kit's createElement gives { type, props, children }). */
function nodesOf(tree) {
  const out = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node === null || typeof node !== 'object') return
    out.push(node)
    walk(node.children)
  }
  walk(tree)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' ? textOf(node.children) : '')
/** Values made in client.js's realm, as plain data. */
const plain = value => JSON.parse(JSON.stringify(value))
const buttons = tree => nodesOf(tree).filter(node => node.type === 'button')

const chainOf = (id, more = {}) => ({ chainId: id, title: `chain ${id}`, status: 'active', cwd: `D:/${id}`, sessionsDetail: [], waitingOn: [], ...more })

// ---- M42 ------------------------------------------------------------------------------------------------------------

test('M42 两条以上链时，处理完的待办不靠旧详情留在页面上', () => {
  const { rpKeepDetails, rpBuildItems, rpNeedsDetail } = loadClient(['rpKeepDetails', 'rpBuildItems', 'rpNeedsDetail'])
  // Chain B's group was merged from the inbox while chain A was open: B no longer needs its detail, and the detail the
  // panel fetched before the merge still shows the group waiting for its merge.
  const a = chainOf('A', { blocker: { kind: 'decision', action: 'which queue?' } })
  const b = chainOf('B')
  const staleB = {
    chainId: 'B', sessions: [], commands: [],
    features: [{ id: 'F1', passes: true, coverage: 'full' }],
    launchPlan: { groups: [{ id: 'G1', features: ['F1'] }], results: [{ id: 'G1', launched: true, worktree: 'D:/B-G1', merge: { status: 'pending' } }] },
  }
  const previous = { A: { chainId: 'A', sessions: [], features: [] }, B: staleB }
  assert.equal(rpNeedsDetail(b), false, 'B has nothing left that needs its detail')
  assert.ok(rpBuildItems([a, b], previous, [], []).some(item => item.chainId === 'B'), 'the stale detail alone would show the handled to-do')
  const kept = rpKeepDetails(previous, new Set(['A']))
  assert.deepEqual(Object.keys(kept), ['A'])
  assert.deepEqual(plain(rpBuildItems([a, b], kept, [], []).filter(item => item.chainId === 'B')), [], 'the handled to-do leaves the page at the next refresh')
})

test('M42 拿新详情失败的链仍保留上次的详情', () => {
  const { rpKeepDetails } = loadClient(['rpKeepDetails'])
  const previous = { A: { chainId: 'A', v: 1 } }
  assert.deepEqual(plain(rpKeepDetails(previous, new Set(['A', 'C']))), { A: { chainId: 'A', v: 1 } })
})

// ---- M43 ------------------------------------------------------------------------------------------------------------

function commandsItem(chainId) {
  return { id: `commands:${chainId}`, tier: 'act', kind: 'commands', chainId, chainTitle: chainId, repo: chainId, commands: [{ command: 'node check.js', ref: `ref-${chainId}`, features: ['F1'] }], all: [], missing: [] }
}
/** The ctx the page hands rpCommandsCard after the person ticked 「信任」 on chain A only. */
function trustCtx() {
  const calls = { act: [], setTrust: [] }
  const ctx = {
    trust: { A: true },
    setTrust: (...args) => { calls.setTrust.push(args) },
    act: async (endpoint, args) => { calls.act.push([endpoint, args]); return { ok: true } },
    busy: false, details: {}, openChain: () => undefined,
  }
  return { ctx, calls }
}
const approveButton = card => buttons(card).find(node => /rp-btn-primary/.test(node.props.className ?? ''))

test('M43 在一条链上勾的「信任」不带到别的链的批准上', () => {
  const { rpCommandsCard } = loadClient(['rpCommandsCard'])
  const { ctx, calls } = trustCtx()
  const card = rpCommandsCard(commandsItem('B'), ctx)
  const box = nodesOf(card).find(node => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(box.props.checked, false, 'chain B shows its own box unticked')
  approveButton(card).props.onClick()
  assert.deepEqual(plain(calls.act), [['relay/approveCommands', { chainId: 'B', commands: ['node check.js'], refs: ['ref-B'] }]], 'no trust goes with chain B\'s approval')
  box.props.onChange({ target: { checked: true } })
  assert.deepEqual(plain(calls.setTrust.at(-1)), ['B', true], 'ticking the box sets it for chain B only')
})

test('M43 「信任」批准一次后清掉，勾着时按钮上写明', () => {
  const { rpCommandsCard } = loadClient(['rpCommandsCard'])
  const { ctx, calls } = trustCtx()
  const card = rpCommandsCard(commandsItem('A'), ctx)
  const button = approveButton(card)
  assert.match(textOf(button), /rpApproveTrustedN/, 'the button says the commands are approved as trusted')
  button.props.onClick()
  assert.deepEqual(plain(calls.act), [['relay/approveCommands', { chainId: 'A', commands: ['node check.js'], refs: ['ref-A'], trust: true }]])
  assert.deepEqual(plain(calls.setTrust), [['A', false]], 'the tick is cleared by the approval it went with')
})

// ---- X02 ------------------------------------------------------------------------------------------------------------

test('X02 人在面板按的暂停（pausedBy manual）显示「你暂停的」', () => {
  const { rpChainStatus } = loadClient(['rpChainStatus'])
  const state = rpChainStatus(chainOf('A', { status: 'paused', pausedBy: 'manual', blocker: null }), null, [])
  assert.equal(state.pausedByUser, true)
  assert.equal(state.sentence, 'rpPausedByUser')
  const session = rpChainStatus(chainOf('A', { status: 'paused', pausedBy: 'session', pauseReason: 'waits for the deploy', blocker: null }), null, [])
  assert.equal(session.pausedByUser, false)
  assert.equal(session.sentence, 'waits for the deploy')
})

// ---- P52 (panel) ----------------------------------------------------------------------------------------------------

function pageCtx(chain, rpChainStatus) {
  const calls = { act: [], modal: [] }
  const ctx = {
    chains: [chain], details: {}, deleted: [], inbox: [], decisions: [], chainsById: new Map([[chain.chainId, chain]]),
    busy: false, tab: 'overview', drawer: null, modal: null, recordsSub: 'audit', featureFilter: 'all', featureSearch: '',
    trust: {}, finishEvidence: '', balance: null, update: null,
    act: async (endpoint, args) => { calls.act.push([endpoint, args]); return { ok: true } },
    setModal: (value) => { calls.modal.push(value) },
    say: () => undefined, openChain: () => undefined, openSession: () => undefined, openTab: () => undefined, openRecords: () => undefined,
    setDrawer: () => undefined, setFilter: () => undefined, setSearch: () => undefined, setTrust: () => undefined,
    setFinishEvidence: () => undefined, setActionError: () => undefined, setRecordsSub: () => undefined,
    itemsOfChain: () => [], setView: () => undefined,
    statusOf: item => rpChainStatus(item, null, []),
  }
  return { ctx, calls }
}

test('P52 评审中按暂停先说明会取消评审、恢复后重开，确认后才暂停', async () => {
  const { rpChainPage, rpModal, rpChainStatus } = loadClient(['rpChainPage', 'rpModal', 'rpChainStatus'])
  const chain = chainOf('A', { status: 'reviewing', review: { round: 1 }, currentSessionId: null, featuresTotal: 1, featuresDone: 1 })
  const { ctx, calls } = pageCtx(chain, rpChainStatus)
  const page = rpChainPage(ctx, chain, { chainId: 'A', sessions: [], features: [] })
  const pause = buttons(page).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.ok(pause, 'the page has the pause button')
  pause.props.onClick()
  assert.deepEqual(plain(calls.act), [], 'the first press does not pause')
  assert.equal(calls.modal.at(-1)?.type, 'pause-review', 'it opens the explanation first')
  const modal = rpModal({ ...ctx, modal: calls.modal.at(-1) })
  const said = textOf(modal)
  assert.match(said, /rpPauseReviewCancels/, 'it says the running review is cancelled')
  assert.match(said, /rpPauseReviewReopens/, 'it says the review opens again on resume')
  const confirm = buttons(modal).find(node => textOf(node) === 'rpPauseCancelReview')
  await confirm.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(calls.act), [['relay/setPaused', { chainId: 'A', paused: true }]])
})

test('P52 不在评审中的链按暂停直接暂停', () => {
  const { rpChainPage, rpChainStatus } = loadClient(['rpChainPage', 'rpChainStatus'])
  const chain = chainOf('A', { status: 'active', currentSessionId: null, featuresTotal: 1, featuresDone: 0 })
  const { ctx, calls } = pageCtx(chain, rpChainStatus)
  const page = rpChainPage(ctx, chain, { chainId: 'A', sessions: [], features: [] })
  buttons(page).find(node => node.key === 'pause' || node.props.key === 'pause').props.onClick()
  assert.deepEqual(plain(calls.act), [['relay/setPaused', { chainId: 'A', paused: true }]])
})

// ---- U06a: the browser the live scenario drives ------------------------------------------------------------------

test('U06a 真浏览器场景找不到 Edge/Chrome 时 run.mjs 退 75 并说明', () => {
  const runner = join(import.meta.dirname, '..', 'live', 'run.mjs')
  const result = spawnSync(process.execPath, [runner, 'panel-actions'], { env: { ...process.env, LIVE_BROWSER: join(tmpdir(), 'no-such-browser.exe') }, encoding: 'utf8' })
  assert.equal(result.status, 75, result.stdout + result.stderr)
  assert.match(result.stdout, /panel-actions cannot run: it drives a browser and no Edge or Chrome was found \(set LIVE_BROWSER\)/)
})

test('U06a CDP 客户端不依赖 npx 缓存或外部包', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'live', 'browser.mjs'), 'utf8')
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1])
  assert.ok(imports.length > 0)
  assert.deepEqual(imports.filter(name => !name.startsWith('node:')), [], 'only Node built-ins')
  assert.doesNotMatch(source, /require\(|import\(|puppeteer|playwright|chrome-remote-interface/, 'no package loaded another way')
})

// ---- P52 (host) -----------------------------------------------------------------------------------------------------

const REVIEW = { pluginVerify: false, independentReview: true, featureReview: false, requireHumanFinish: false, requireAcceptance: false, requireCommandApproval: false }

/** A chain headed by s1 with one passing feature, moved into its final review by the head's relay_finish. */
async function reviewingChain(t) {
  const { host, chainId, store } = await frozenChain(t)
  const passed = await host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran node -e 0: exit 0', coverage: 'full' }] })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const finished = await host.callTool('s1', 'relay_finish', { evidence: 'F001 passes' })
  assert.equal(finished.status, 'reviewing', JSON.stringify(finished))
  return { host, chainId, store }
}

/** A chain headed by s1 whose one-feature list is frozen (sealed). */
async function frozenChain(t) {
  const host = createHost({ plugin, config: REVIEW })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u06-ws-'))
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
  return { host, chainId, store, dir }
}
const kindsOf = (host, chainId) => {
  const got = host.engine.audit(chainId, 200)
  return (Array.isArray(got) ? got : got.records ?? [])
}

test('P52 评审中人按暂停：审计记下评审被取消', async (t) => {
  const { host, chainId, store } = await reviewingChain(t)
  host.remote.setPaused(chainId, true)
  const chain = store.readChain(chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.review.outcome, 'cancelled')
  const cancelled = kindsOf(host, chainId).filter(record => record.kind === 'review.cancelled')
  assert.equal(cancelled.length, 1, JSON.stringify(kindsOf(host, chainId).map(record => record.kind)))
  assert.equal(cancelled[0].detail.round, 1)
})

test('P52 被暂停取消的评审在恢复后重开', async (t) => {
  const { host, chainId, store } = await reviewingChain(t)
  host.remote.setPaused(chainId, true)
  const resumed = host.remote.setPaused(chainId, false)
  assert.equal(resumed.status, 'reviewing', JSON.stringify(resumed))
  const chain = store.readChain(chainId)
  assert.equal(chain.status, 'reviewing')
  assert.equal(chain.review.outcome, null, 'a new review round is open')
  assert.equal(chain.review.failedRounds ?? 0, 0, 'the cancelled round does not count as failed')
  assert.ok(kindsOf(host, chainId).some(record => record.kind === 'review.restarted' && record.detail?.after === 'resume'))
  // A later pause of the same chain for another reason does not reopen anything on its resume.
  host.remote.setPaused(chainId, true)
  host.remote.setPaused(chainId, false)
  assert.equal(store.readChain(chainId).status, 'reviewing')
})

// ---- M44 (host) -----------------------------------------------------------------------------------------------------

/** features.json on disk with the one feature's notes set, read once so the guard sees the change. */
function editNotes(dir, store, chainId, notes) {
  const file = join(dir, 'features.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  doc.features[0].notes = notes
  writeFileSync(file, JSON.stringify(doc, null, 2))
  try { store.readFeatures(chainId) } catch { /* the guard refuses the read and records the tamper */ }
}
const tamperSeenOf = (host, chainId) => Object.fromEntries(host.remote.chainDetail(chainId).tamperDetail.files.map(file => [file.file, file.diskSha256]))

test('M44 采纳被改动的文件：看过之后文件又被改了一次，宿主端拒绝，看过现在的版本再采纳才生效', async (t) => {
  const { host, chainId, store, dir } = await frozenChain(t)
  editNotes(dir, store, chainId, 'first change')
  assert.deepEqual(host.engine.guard.tamperOf(chainId)?.files, ['features.json'])
  const seen = tamperSeenOf(host, chainId)
  assert.match(seen['features.json'], /^[0-9a-f]{64}$/, 'the pane gets the version of the file it shows')
  editNotes(dir, store, chainId, 'second change')
  assert.throws(() => host.remote.resolveTamper(chainId, 'adopt', 'the owner clarified the note', seen), /features\.json 在你看过之后又被改过/)
  assert.notEqual(host.engine.guard.tamperOf(chainId), null, 'nothing was adopted')
  host.remote.resolveTamper(chainId, 'adopt', 'the owner clarified the note', tamperSeenOf(host, chainId))
  assert.equal(host.engine.guard.tamperOf(chainId), null)
  assert.equal(store.readFeatures(chainId).features[0].notes, 'second change')
})

test('M44 采纳时看到的文件集合少了一个（又多改了一个文件），宿主端拒绝', async (t) => {
  const { host, chainId, store, dir } = await frozenChain(t)
  editNotes(dir, store, chainId, 'first change')
  const seen = tamperSeenOf(host, chainId)
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nRewritten.\n')
  try { store.readChain(chainId) } catch { /* the guard records the second file */ }
  assert.deepEqual(host.engine.guard.tamperOf(chainId).files, ['features.json', 'PLAN.md'])
  assert.throws(() => host.remote.resolveTamper(chainId, 'adopt', 'why', seen), /^RelayError: PLAN\.md 在你看过之后又被改过/)
  assert.notEqual(host.engine.guard.tamperOf(chainId), null, 'nothing was adopted')
})

test('M44 确认裁定：同一编号的裁定在人看过之后被改写，宿主端拒绝，看过新文字再确认才生效', async (t) => {
  const { host, chainId, store } = await frozenChain(t)
  const made = await host.callTool('s1', 'relay_checkpoint', { rulings: [{ summary: 'refunds notify on request', userVisible: true }] })
  const [id] = made.rulingsRecorded
  const shown = host.remote.chainDetail(chainId).rulings.find(ruling => ruling.id === id)
  assert.match(shown.seen, /^[0-9a-f]{16}$/, 'the pane gets the version of the ruling it shows')
  const rewritten = await host.callTool('s1', 'relay_checkpoint', { rulings: [{ id, summary: 'refunds notify after the money arrives', userVisible: true }] })
  assert.deepEqual(rewritten.rulingsRecorded, [id])
  assert.throws(() => host.remote.decideRulings(chainId, [id], true, undefined, undefined, { [id]: shown.seen }), new RegExp(`裁定 ${id} 在你看过之后被改写了，这次没有确认`))
  assert.throws(() => host.remote.decideRulings(chainId, [id], false, 'do it later', undefined, { [id]: shown.seen }), /这次没有推翻/)
  assert.equal(store.readChain(chainId).rulings[id].status, 'pending', 'the confirmation did not land on the new text')
  const now = host.remote.chainDetail(chainId).rulings.find(ruling => ruling.id === id)
  host.remote.decideRulings(chainId, [id], true, undefined, undefined, { [id]: now.seen })
  assert.equal(store.readChain(chainId).rulings[id].status, 'confirmed')
})

// ---- M44 (panel) ----------------------------------------------------------------------------------------------------

test('M44 面板确认、全部确认、推翻裁定都带上看到的版本', () => {
  const { rpRulingsCard, rpModal } = loadClient(['rpRulingsCard', 'rpModal'])
  const calls = []
  const ctx = { busy: false, act: async (endpoint, args) => { calls.push([endpoint, args]); return { ok: true } }, setModal: (value) => { calls.push(['modal', value]) } }
  const item = { id: 'rulings:A', tier: 'act', kind: 'rulings', chainId: 'A', chainTitle: 'A', repo: 'A', rulings: [{ id: 'R1', summary: 'one', seen: 'aaaa' }, { id: 'R2', summary: 'two', seen: 'bbbb' }] }
  const card = rpRulingsCard(item, ctx)
  const byText = text => buttons(card).filter(node => textOf(node) === text)
  byText('rulingsConfirm')[0].props.onClick()
  byText('rulingsConfirmAll')[0].props.onClick()
  byText('rpOverturn')[1].props.onClick()
  assert.deepEqual(plain(calls.slice(0, 2)), [
    ['relay/decideRulings', { chainId: 'A', ids: ['R1'], confirm: true, seen: { R1: 'aaaa' } }],
    ['relay/decideRulings', { chainId: 'A', ids: ['R1', 'R2'], confirm: true, seen: { R1: 'aaaa', R2: 'bbbb' } }],
  ])
  const modal = calls[2][1]
  assert.equal(modal.rulingSeen, 'bbbb', 'the overturn dialog keeps the version of the ruling it was opened on')
  const sent = []
  const dialog = rpModal({ ...ctx, modal: { ...modal, text: 'later' }, actRaw: async (endpoint, args) => { sent.push([endpoint, args]); return { ok: true } }, act: async (endpoint, args) => { sent.push([endpoint, args]); return { ok: true } } })
  buttons(dialog).find(node => textOf(node) === 'rpOverturnButton').props.onClick()
  assert.deepEqual(plain(sent), [['relay/decideRulings', { chainId: 'A', ids: ['R2'], confirm: false, note: 'later', seen: { R2: 'bbbb' } }]])
})

// ---- L22 ------------------------------------------------------------------------------------------------------------

/** The service as the Gateway hands it to a method: a view whose ctx carries the call. */
const viewFor = (remote, principal) => Object.assign(Object.create(remote), { ctx: { invocation: { peer: { principal } } } })
const auditOf = (host, chainId) => { const got = host.engine.audit(chainId, 200); return Array.isArray(got) ? got : got.records ?? [] }

test('L22 只有人能做的动作：不是本机主人的调用者被拒绝，审计记下真实调用者', async (t) => {
  const { host, chainId, store } = await frozenChain(t)
  const viewer = { kind: 'share-viewer', shareId: 'share-1', actor: { providerId: 'p', tenantId: 't', subjectId: 'u' } }
  assert.throws(() => viewFor(host.remote, viewer).setPaused(chainId, true), /relay\/setPaused 只有这台主机的主人能做；这次调用来自 share-viewer/)
  assert.notEqual(store.readChain(chainId).status, 'paused', 'the refused pause did nothing')
  const refused = auditOf(host, chainId).filter(record => record.kind === 'remote.refused')
  assert.equal(refused.length, 1)
  assert.equal(refused[0].actor, 'principal:share-viewer')
  assert.deepEqual(refused[0].detail, { method: 'setPaused', principal: viewer })
  // Reads stay open (the Host's remote-access policy decides who may read).
  assert.deepEqual(plain(viewFor(host.remote, viewer).chainDetail(chainId).features.map(feature => feature.id)), ['F001'])
  // The owner's own call goes through and is audited as the person.
  viewFor(host.remote, { kind: 'owner' }).setPaused(chainId, true)
  assert.equal(store.readChain(chainId).status, 'paused')
})

test('L22 每个动作都过调用者检查，只有读取的方法例外；包装后网关仍读得到原参数名', async () => {
  const { METHODS, READ_METHODS, RelayRemote } = await import('../../lib/remote.js')
  const names = fn => { const source = Function.prototype.toString.call(fn); return source.slice(source.indexOf('(') + 1, source.indexOf(')')).split(',').map(part => part.trim()).filter(Boolean) }
  const viewer = { kind: 'share-viewer' }
  const engine = { findChain: () => { throw new Error('no chain') }, record: () => undefined }
  const home = mkdtempSync(join(tmpdir(), 'relay-u06-home-'))
  for (const method of METHODS) {
    const fn = RelayRemote.prototype[method]
    for (const name of names(fn)) assert.match(name, /^[$A-Z_a-z][$\w]*$/, `${method}: the Gateway reads plain parameter names`)
    if (READ_METHODS.has(method)) continue
    const view = Object.assign(Object.create(new RelayRemote(engine, { home })), { ctx: { invocation: { peer: { principal: viewer } } } })
    assert.throws(() => view[method]('c1', 'x'), /只有这台主机的主人能做/, `${method} refuses a caller that is not the owner`)
  }
  assert.deepEqual(names(RelayRemote.prototype.resolveTamper), ['chainId', 'action', 'reason', 'seen'])
  assert.deepEqual(names(RelayRemote.prototype.decideRulings), ['chainId', 'ids', 'confirm', 'note', 'by', 'seen'])
  const hostAudit = readFileSync(join(home, 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(hostAudit.some(record => record.kind === 'remote.refused' && record.actor === 'principal:share-viewer' && record.detail.method === 'saveConfig'), 'a refused action with no chain goes to the host audit')
})

test('L22 真 Cordis：网关按调用建的 Context 取到的服务读得到调用者', async (t) => {
  const cordis = join(import.meta.dirname, '..', 'live', '.host', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
  if (!existsSync(cordis)) { t.skip('test/live/.host has no Cordis (the real host is not linked here)'); return }
  const { Context } = await import(pathToFileURL(cordis).href)
  const { RelayRemote, provideRelay } = await import('../../lib/remote.js')
  const ctx = new Context()
  const paused = []
  const remote = new RelayRemote({ findChain: () => { throw new Error('no chain') }, setPaused: (input) => { paused.push(input); return input } }, { home: mkdtempSync(join(tmpdir(), 'relay-u06-home-')) })
  provideRelay(ctx, remote)
  // The Gateway does receiverContext.extend({ invocation }).get(service) and calls the method on what it gets.
  const asViewer = ctx.extend({ invocation: { peer: { principal: { kind: 'share-viewer' } } } }).get('relay')
  assert.throws(() => asViewer.setPaused('c1', true), /来自 share-viewer/)
  ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get('relay').setPaused('c1', true)
  ctx.get('relay').setPaused('c2', false)
  assert.deepEqual(paused.map(input => input.chainId), ['c1', 'c2'], 'the owner and in-process code go through')
})

// ---- X07 ------------------------------------------------------------------------------------------------------------

test('X07 README 的通知、飞书开关说明与代码一致', async () => {
  const { DEFAULT_CONFIG } = await import('../../lib/config.js')
  const readme = readFileSync(join(import.meta.dirname, '..', '..', 'README.md'), 'utf8')
  const row = key => readme.split(/\r?\n/).find(line => line.startsWith(`| \`${key}\``))
  const notify = row('notifyEnabled')
  assert.ok(notify.startsWith(`| \`notifyEnabled\` | \`${DEFAULT_CONFIG.notifyEnabled}\` |`))
  assert.doesNotMatch(notify.replace(/飞书不看它[^|]*/, ''), /飞书/, 'notifyEnabled does not claim to switch Feishu')
  assert.match(notify, /飞书不看它/)
  const feishu = row('feishuEnabled')
  assert.ok(feishu.includes(`| \`${DEFAULT_CONFIG.feishuEnabled}\` /`), 'feishuEnabled default as in lib/config.js')
  // The code side of the same sentence: Feishu never reads notifyEnabled.
  for (const file of ['lib/feishu.js', 'lib/feishu-service.js', 'feishu/index.js']) {
    assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', '..', file), 'utf8'), /notifyEnabled/, file)
  }
})
