// F17: the panel's actions say what the Host would accept, and failures are visible where the press happened.
//  - Host projections canPause/canDelete/canMergeGroups/canRelaunchGroups/coverageEditable/verifyEditable on status
//    rows and chain detail (lib/engine-views.js chainCapabilities); the client rpCaps reads the projection and falls
//    back to the very same conditions; both agree over a state matrix.
//  - A tampered active chain: pause is disabled with the reason, delete is offered and the real Host moves it to trash.
//  - Group cards only enable merge/reopen when the Host preconditions hold; verify/coverage edits lock under
//    reviewing/awaiting_acceptance/done; a failed chain can still edit verify commands.
//  - Delete confirmation and drawer actions report failures inside their own surface; reopening clears the old one.
//  - Reclaim worker and merge-now ask a second time before acting.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { chainCapabilities } from '../../lib/engine-views.js'
import { loadClient } from './client-kit.mjs'

const flush = async (rounds = 8) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }
const plain = value => JSON.parse(JSON.stringify(value))

function nodesOf(tree, out = []) {
  if (tree === null || tree === undefined || tree === false) return out
  if (Array.isArray(tree)) { for (const child of tree) nodesOf(child, out); return out }
  if (typeof tree !== 'object') return out
  out.push(tree)
  nodesOf(tree.children, out)
  if (tree.props && tree.props.children !== undefined) nodesOf(tree.props.children, out)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('')
    : node && typeof node === 'object' ? textOf(node.children ?? node.props?.children) : '')
const buttonsOf = tree => nodesOf(tree).filter(node => node.type === 'button')
const buttonWithText = (tree, text) => buttonsOf(tree).find(node => textOf(node).includes(text))
const componentNodes = (tree, name) => nodesOf(tree).filter(node => typeof node.type === 'function' && node.type.name === name)

/* ───────── capabilities: Host projection and the client fallback are one predicate ───────── */

const feature = (id, extra = {}) => ({ id, title: id, passes: false, ...extra })
const plan = {
  groups: [
    { id: 'G1', title: 'done worktree', features: ['F1', 'F2'], isolation: 'worktree' },
    { id: 'G2', title: 'open worktree', features: ['F1', 'F3'], isolation: 'worktree' },
    { id: 'G3', title: 'failed shared', features: ['F4'], isolation: 'shared' },
    { id: 'G4', title: 'taken', features: ['F1'], isolation: 'worktree' },
    { id: 'G5', title: 'merged already', features: ['F1', 'F2'], isolation: 'worktree' },
  ],
  results: [
    { id: 'G1', launched: true, worktree: { path: 'D:/w1', branch: 'b1', base: 'abc' } },
    { id: 'G2', launched: true, worktree: { path: 'D:/w2', branch: 'b2', base: 'abc' } },
    { id: 'G3', launched: false, waiting: false, reason: 'no session place' },
    { id: 'G4', launched: false, waiting: false, reason: 'failed to open' },
    { id: 'G5', launched: true, worktree: { path: 'D:/w5', branch: 'b5', base: 'abc' }, merge: { status: 'merged' } },
  ],
}
const planFeatures = [
  feature('F1', { passes: true, assignedSessionId: 's1' }),
  feature('F2', { passes: true, assignedSessionId: 's2' }),
  feature('F3', { passes: false, assignedSessionId: 's3' }),
  feature('F4', { passes: false, assignedSessionId: null }),
]

test('F17 chainCapabilities and the client rpCaps agree over statuses, tamper, finishing, busy, running and groups', () => {
  const client = loadClient(['rpCaps'])
  const statuses = ['active', 'paused', 'reviewing', 'awaiting_acceptance', 'done', 'failed', 'planning', 'initializing']
  const rows = []
  for (const status of statuses) rows.push({ status })
  rows.push(
    { status: 'active', tamper: { files: ['features.json'] } },
    { status: 'paused', tamper: { files: ['PLAN.md'] } },
    { status: 'active', finishing: true },
    { status: 'paused', busy: 'merging group G1' },
    { status: 'paused', running: true },
    { status: 'failed', running: true },
    { status: 'reviewing', tamper: { files: ['features.json'] } },
  )
  for (const status of ['active', 'paused', 'done', 'failed', 'reviewing']) {
    rows.push({ status, mode: 'cluster', plan, features: planFeatures })
    rows.push({ status, mode: 'cluster', plan, features: planFeatures, busy: 'merging group G1' })
    rows.push({ status, mode: 'cluster', plan, features: planFeatures, finishing: true })
    rows.push({ status, mode: 'cluster', plan, features: planFeatures, tamper: { files: ['features.json'] } })
  }
  rows.push({ status: 'paused', mode: 'relay', plan, features: planFeatures })
  rows.push({ status: 'paused', mode: 'cluster', plan: { groups: plan.groups, results: [{ id: 'G3', launched: false, waiting: true }] }, features: planFeatures })

  for (const row of rows) {
    const tamper = row.tamper ?? null
    const features = row.features ?? []
    const record = { chainId: 'chain-x', status: row.status, mode: row.mode, launchPlan: row.plan }
    const hostCaps = chainCapabilities(record, {
      tamper, features, finishing: row.finishing === true, busy: row.busy !== undefined, running: row.running === true,
    })
    const summary = {
      chainId: 'chain-x', status: row.status, mode: row.mode ?? 'relay', tamper,
      finishing: row.finishing === true, busy: row.busy ?? null,
      sessionsDetail: row.running === true ? [{ sessionId: 's1', running: true }] : [],
    }
    const detail = { features, launchPlan: row.plan ?? null, sessions: row.running === true ? [{ sessionId: 's1', running: true }] : [] }
    const clientCaps = client.rpCaps(summary, detail)
    assert.deepEqual(plain(clientCaps), hostCaps, `the client fallback matches the Host for ${JSON.stringify({ ...row, plan: row.plan !== undefined, features: row.features !== undefined })}`)
  }

  // Key states spelled out, so a change of either side is noticed even if both drifted together.
  const capsOf = overrides => chainCapabilities({ chainId: 'chain-x', status: 'active', mode: 'relay', ...overrides.record }, overrides.state)
  const active = capsOf({ record: {} })
  assert.deepEqual(plain(active), { canPause: true, canDelete: false, canMergeGroups: {}, canRelaunchGroups: {}, coverageEditable: true, verifyEditable: true })
  const tamperedActive = capsOf({ record: { status: 'active' }, state: { tamper: { files: ['features.json'] }, features: [] } })
  assert.equal(tamperedActive.canPause, false, 'a tampered chain cannot be paused')
  assert.equal(tamperedActive.canDelete, true, 'a tampered active chain can be deleted, as the Host allows')
  assert.equal(tamperedActive.coverageEditable, false)
  assert.equal(tamperedActive.verifyEditable, false)
  const failed = capsOf({ record: { status: 'failed' } })
  assert.equal(failed.canPause, false)
  assert.equal(failed.canDelete, true)
  assert.equal(failed.coverageEditable, true, 'failed is not a locked status for coverage')
  assert.equal(failed.verifyEditable, true, 'a failed chain may edit its verify command')
  for (const status of ['reviewing', 'awaiting_acceptance', 'done']) {
    const locked = capsOf({ record: { status } })
    assert.equal(locked.coverageEditable, false, `${status} locks coverage edits`)
    assert.equal(locked.verifyEditable, false, `${status} locks verify edits`)
  }
  assert.equal(capsOf({ record: { status: 'reviewing' } }).canPause, true, 'a reviewing chain can be paused to cancel the review')

  const clustered = chainCapabilities({ chainId: 'chain-x', status: 'paused', mode: 'cluster', launchPlan: plan }, { features: planFeatures })
  assert.deepEqual(plain(clustered.canMergeGroups), { G1: true, G2: false, G3: false, G4: false, G5: false }, 'only the finished unmerged worktree group can merge')
  assert.deepEqual(plain(clustered.canRelaunchGroups), { G1: false, G2: false, G3: true, G4: false, G5: false }, 'only the failed group nobody took over can reopen')
  const relayMode = chainCapabilities({ chainId: 'chain-x', status: 'paused', mode: 'relay', launchPlan: plan }, { features: planFeatures })
  assert.equal(Object.values(relayMode.canRelaunchGroups).some(Boolean), false, 'a relay chain never reopens a cluster group')
  const busy = chainCapabilities({ chainId: 'chain-x', status: 'active', mode: 'cluster', launchPlan: plan }, { features: planFeatures, busy: true })
  assert.equal(Object.values(busy.canMergeGroups).some(Boolean), false, 'a busy chain merges no group')
  assert.equal(Object.values(busy.canRelaunchGroups).some(Boolean), false, 'a busy chain reopens no group')
})

test('F17 rpCaps prefers the Host projection over its own fallback', () => {
  const { rpCaps } = loadClient(['rpCaps'])
  const projected = rpCaps({
    chainId: 'chain-x', status: 'active', tamper: null,
    canPause: false, canDelete: false, coverageEditable: false, verifyEditable: false,
    canMergeGroups: { G1: true }, canRelaunchGroups: { G2: true },
  }, { features: [feature('F1', { passes: false })], launchPlan: { groups: [], results: [] } })
  assert.deepEqual(plain(projected), {
    canPause: false, canDelete: false, canMergeGroups: { G1: true }, canRelaunchGroups: { G2: true }, coverageEditable: false, verifyEditable: false,
  })
})

/* ───────── Host: tampered active chain projections and the real delete ───────── */

const REVIEW = { pluginVerify: false, independentReview: true, featureReview: false, requireHumanFinish: false, requireAcceptance: false, requireCommandApproval: false }

async function frozenChain(t) {
  const host = createHost({ plugin, config: REVIEW })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-f17-ws-'))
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

test('F17 Host projects the actions on list rows and detail; a tampered active chain can be deleted into the trash', async (t) => {
  const { host, chainId, store, dir } = await frozenChain(t)
  // Let the head session's turn end so the running-session precondition is not what the delete checks here.
  host.drive('s1').agent.cancel('test idle')
  await flush()
  const rowOf = () => {
    host.engine.statusCache = null
    return host.remote.listChains().chains.find(chain => chain.chainId === chainId)
  }
  host.engine.statusCache = null
  let row = rowOf()
  assert.equal(row.status, 'active')
  assert.equal(row.canPause, true)
  assert.equal(row.canDelete, false, 'an active chain must be paused before deleting')
  assert.equal(row.coverageEditable, true)
  assert.equal(row.verifyEditable, true)
  assert.deepEqual(plain(row.canMergeGroups), {})
  assert.deepEqual(plain(row.canRelaunchGroups), {})
  let detail = host.remote.chainDetail(chainId)
  for (const key of ['canPause', 'canDelete', 'coverageEditable', 'verifyEditable']) assert.equal(detail.chain[key], row[key], `detail repeats ${key}`)
  assert.deepEqual(plain(detail.chain.canMergeGroups), {})
  assert.deepEqual(plain(detail.chain.canRelaunchGroups), {})

  for (const [status, expected] of [['reviewing', { canPause: true, canDelete: false, coverageEditable: false, verifyEditable: false }], ['awaiting_acceptance', { canPause: false, canDelete: true, coverageEditable: false, verifyEditable: false }], ['done', { canPause: false, canDelete: true, coverageEditable: false, verifyEditable: false }], ['failed', { canPause: false, canDelete: true, coverageEditable: true, verifyEditable: true }]]) {
    store.update(chainId, (record) => { record.status = status })
    row = rowOf()
    detail = host.remote.chainDetail(chainId)
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(row[key], value, `list row ${key} for ${status}`)
      assert.equal(detail.chain[key], value, `detail ${key} for ${status}`)
    }
  }
  store.update(chainId, (record) => { record.status = 'active' })

  // Tamper with a sealed document outside the plugin.
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nChanged behind the plugin.\n')
  try { store.readChain(chainId) } catch { /* the guard records the tamper */ }
  assert.notEqual(host.engine.guard.tamperOf(chainId), null)
  row = rowOf()
  detail = host.remote.chainDetail(chainId)
  assert.equal(row.status, 'active')
  assert.notEqual(row.tamper, null)
  assert.equal(row.canPause, false, 'the Host refuses to pause a tampered chain')
  assert.equal(row.canDelete, true, 'the Host lets a tampered chain be deleted even while active')
  assert.equal(detail.chain.canPause, false)
  assert.equal(detail.chain.canDelete, true)
  assert.equal(detail.chain.coverageEditable, false, 'writes to a tampered chain are refused')
  assert.equal(detail.chain.verifyEditable, false)
  assert.throws(() => host.remote.setPaused(chainId, true), /changed outside the plugin/, 'the Host refuses the pause the button now disables')

  const deleted = host.remote.deleteChain(chainId)
  assert.ok(typeof deleted.trashDir === 'string' && deleted.trashDir.length > 0, 'the tampered active chain moved to the trash')
  assert.ok(host.remote.listDeleted().chains.some(chain => chain.chainId === chainId), 'it is listed as deleted')
  host.engine.statusCache = null
  assert.ok(!host.remote.listChains().chains.some(chain => chain.chainId === chainId), 'it is no longer a live chain')
})

/* ───────── panel: pause/delete read the capabilities ───────── */

function pageCtx(client, chain, detail, overrides = {}) {
  const calls = { act: [], modal: [], drawer: [], view: [] }
  const ctx = {
    chains: [chain], details: { [chain.chainId]: detail }, deleted: [], inbox: [], decisions: [], chainsById: new Map([[chain.chainId, chain]]),
    busy: false, tab: 'overview', drawer: null, modal: null, recordsSub: 'audit', featureFilter: 'all', featureSearch: '',
    trust: {}, finishEvidence: '', balance: null, update: null,
    act: async (endpoint, args) => { calls.act.push([endpoint, args]); return { ok: true } },
    setModal: (value) => { calls.modal.push(value) }, say: () => undefined, openChain: () => undefined, openSession: () => undefined, openTab: () => undefined,
    openRecords: () => undefined, setFilter: () => undefined, setSearch: () => undefined, setTrust: () => undefined,
    setFinishEvidence: () => undefined, setActionError: () => undefined, setRecordsSub: () => undefined,
    setDrawer: (value) => { calls.drawer.push(value) }, setView: (value) => { calls.view.push(value) },
    itemsOfChain: () => [], statusOf: item => client.rpChainStatus(item, detail, []),
    ...overrides,
  }
  return { ctx, calls }
}

test('F17 chain page: a tampered active chain disables pause with its reason and offers delete', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpChainStatus', 'rpChainPage'])
  const chain = {
    chainId: 'A', status: 'active', title: 'tampered', tamper: { files: ['features.json'] }, currentSessionId: 's1',
    sessionsDetail: [{ sessionId: 's1', running: false }],
  }
  const detail = { features: [feature('F1')], sessions: [{ sessionId: 's1', running: false }] }
  const { ctx, calls } = pageCtx(client, chain, detail)
  const tree = client.rpChainPage(ctx, chain, detail)
  const pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.ok(pause, 'the pause control is still shown for a tampered active chain')
  assert.equal(pause.props.disabled, true, 'pause is disabled on a tampered chain')
  assert.equal(pause.props.title, 'rpBlockedTamper', 'and it says why')
  const remove = buttonWithText(tree, 'rpDeleteChain')
  assert.ok(remove, 'the delete entry is in the menu')
  assert.equal(remove.props.disabled, false, 'delete is available on a tampered active chain')
  assert.ok(!String(remove.props.className).includes('rp-disabled'))
  remove.props.onClick({ currentTarget: { closest: () => null } })
  assert.deepEqual(plain(calls.modal.at(-1)), { type: 'delete', chainId: 'A' })
})

test('F17 chain page: pause/delete states follow the same capabilities for ordinary chains', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpChainStatus', 'rpChainPage'])
  const detailOf = (extra = {}) => ({ features: [feature('F1')], sessions: [{ sessionId: 's1', running: false }], ...extra })

  // Plain active chain: pause is enabled, delete is locked with the Host's reason.
  let chain = { chainId: 'A', status: 'active', title: 'active', tamper: null, currentSessionId: 's1', sessionsDetail: [{ sessionId: 's1', running: false }] }
  let page = pageCtx(client, chain, detailOf())
  let tree = client.rpChainPage(page.ctx, chain, detailOf())
  let pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.equal(pause.props.disabled, false)
  let remove = buttonWithText(tree, 'rpDeleteChain')
  assert.equal(remove.props.disabled, true)
  assert.equal(remove.props.title, 'deleteBlocked')

  // Paused chain: resume and delete are both available.
  chain = { ...chain, status: 'paused', pausedBy: 'manual' }
  page = pageCtx(client, chain, detailOf())
  tree = client.rpChainPage(page.ctx, chain, detailOf())
  pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.equal(pause.props.disabled, false)
  remove = buttonWithText(tree, 'rpDeleteChain')
  assert.equal(remove.props.disabled, false, 'a paused chain can be deleted')

  // A paused chain with a running session: delete is locked by the running-session reason.
  const running = detailOf({ sessions: [{ sessionId: 's1', running: true }] })
  page = pageCtx(client, chain, running)
  tree = client.rpChainPage(page.ctx, chain, running)
  remove = buttonWithText(tree, 'rpDeleteChain')
  assert.equal(remove.props.disabled, true)
  assert.equal(remove.props.title, 'deleteRunning')

  // A finishing chain cannot be paused or deleted.
  const finishing = { ...chain, status: 'active', finishing: true }
  page = pageCtx(client, finishing, detailOf())
  tree = client.rpChainPage(page.ctx, finishing, detailOf())
  pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.equal(pause.props.disabled, true)
  assert.equal(pause.props.title, 'rpFinishing')
  remove = buttonWithText(tree, 'rpDeleteChain')
  assert.equal(remove.props.disabled, true)
  assert.equal(remove.props.title, 'deleteBusy')

  // The Host projection wins over the fallback: a paused chain the Host says cannot be deleted is locked.
  const projected = { ...chain, canDelete: false, canPause: true, canMergeGroups: {}, canRelaunchGroups: {}, coverageEditable: true, verifyEditable: true }
  page = pageCtx(client, projected, detailOf())
  tree = client.rpChainPage(page.ctx, projected, detailOf())
  remove = buttonWithText(tree, 'rpDeleteChain')
  assert.equal(remove.props.disabled, true, 'the panel disables delete because the Host projection says so')
  const projectedPause = { ...chain, status: 'active', canPause: false, canDelete: true, canMergeGroups: {}, canRelaunchGroups: {}, coverageEditable: true, verifyEditable: true }
  tree = client.rpChainPage(page.ctx, projectedPause, detailOf())
  pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.equal(pause.props.disabled, true, 'the panel disables pause because the Host projection says so')
})

test('F17 chain page: an initializing chain with Host canPause=true renders the pause control (same rpCaps source as Host)', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpChainStatus', 'rpChainPage'])
  const detail = { features: [], sessions: [] }
  const base = { chainId: 'A', status: 'initializing', title: 'init', tamper: null, currentSessionId: null, sessionsDetail: [], canDelete: false, coverageEditable: true, verifyEditable: true }
  const withProjection = { ...base, canPause: true, canMergeGroups: {}, canRelaunchGroups: {} }
  let page = pageCtx(client, withProjection, detail)
  let tree = client.rpChainPage(page.ctx, withProjection, detail)
  let pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.ok(pause, 'the initializing chain offers pause when the Host projection allows it')
  assert.equal(pause.props.disabled, false)
  const fallback = { ...base, canMergeGroups: {}, canRelaunchGroups: {} }
  page = pageCtx(client, fallback, detail)
  tree = client.rpChainPage(page.ctx, fallback, detail)
  pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.ok(pause, 'the client fallback agrees with Host chainCapabilities for initializing')
  assert.equal(pause.props.disabled, false)
  const blocked = { ...withProjection, canPause: false }
  page = pageCtx(client, blocked, detail)
  tree = client.rpChainPage(page.ctx, blocked, detail)
  pause = buttonsOf(tree).find(node => node.key === 'pause' || node.props.key === 'pause')
  assert.equal(pause.props.disabled, true, 'a Host projection saying no still disables it')
})

/* ───────── panel: group merge/reopen buttons follow the Host preconditions ───────── */

test('F17 WaitingGroupsCard: merge/reopen buttons only enable when the Host preconditions hold', () => {
  const { WaitingGroupsCard } = loadClient(['rpCaps', 'rpGroupBlockedReason', 'WaitingGroupsCard'])
  const actions = []
  const onAct = async (endpoint, args) => { actions.push([endpoint, args]) }
  const render = (chain, busy = false) => {
    actions.length = 0
    return WaitingGroupsCard({ chain, detail: { features: planFeatures, launchPlan: plan }, onAct, busy })
  }
  const base = { chainId: 'A', title: 'cluster', status: 'active', mode: 'cluster', tamper: null, currentSessionId: null, sessionsDetail: [] }

  // Active cluster chain: G1 merges, G2 waits for its features, G3 reopens, G4 was taken over (no reopen button).
  let tree = render(base)
  let merges = componentNodes(tree, 'RpConfirmButton').filter(node => node.props.label === 'mergeGroup')
  assert.equal(merges.length, 2)
  const enabledMerge = merges.find(node => node.props.disabled === false)
  const blockedMerge = merges.find(node => node.props.disabled === true)
  assert.ok(enabledMerge && blockedMerge, 'one finished group is enabled and one unfinished group is disabled')
  assert.equal(blockedMerge.props.title, 'rpGroupNeedsPass', 'the unfinished group says it waits for its features')
  enabledMerge.props.onConfirm()
  assert.deepEqual(plain(actions.at(-1)), ['relay/mergeGroup', { chainId: 'A', groupId: 'G1' }])
  let relaunch = buttonsOf(tree).find(node => textOf(node).includes('relaunchGroup'))
  assert.ok(relaunch, 'the failed group nobody took over offers a reopen button')
  assert.equal(relaunch.props.disabled, false)
  relaunch.props.onClick()
  assert.deepEqual(plain(actions.at(-1)), ['relay/relaunchGroup', { chainId: 'A', groupId: 'G3' }])

  // Done chain: neither merges nor reopens.
  tree = render({ ...base, status: 'done' })
  for (const node of componentNodes(tree, 'RpConfirmButton').filter(entry => entry.props.label === 'mergeGroup')) {
    assert.equal(node.props.disabled, true)
    assert.equal(node.props.title, 'rpGroupNeedsOpen')
  }
  relaunch = buttonsOf(tree).find(node => textOf(node).includes('relaunchGroup'))
  assert.equal(relaunch.props.disabled, true)
  assert.equal(relaunch.props.title, 'rpGroupNeedsOpen')

  // Finishing holds both; tampering holds both with the tamper reason; the busy prop holds both.
  for (const [chain, expected] of [[{ ...base, finishing: true }, 'rpGroupNeedsOpen'], [{ ...base, tamper: { files: ['features.json'] } }, 'rpBlockedTamper']]) {
    tree = render(chain)
    for (const node of componentNodes(tree, 'RpConfirmButton').filter(entry => entry.props.label === 'mergeGroup')) {
      assert.equal(node.props.disabled, true)
      assert.equal(node.props.title, expected)
    }
    relaunch = buttonsOf(tree).find(node => textOf(node).includes('relaunchGroup'))
    assert.equal(relaunch.props.disabled, true)
    assert.equal(relaunch.props.title, expected)
  }
  tree = render(base, true)
  for (const node of componentNodes(tree, 'RpConfirmButton').filter(entry => entry.props.label === 'mergeGroup')) assert.equal(node.props.disabled, true)

  // The Host projection wins over the fallback.
  tree = render({ ...base, canMergeGroups: { G1: false, G2: false }, canRelaunchGroups: { G3: false } })
  for (const node of componentNodes(tree, 'RpConfirmButton').filter(entry => entry.props.label === 'mergeGroup')) assert.equal(node.props.disabled, true, 'a group the Host projection refuses stays disabled')
  relaunch = buttonsOf(tree).find(node => textOf(node).includes('relaunchGroup'))
  assert.equal(relaunch.props.disabled, true, 'a reopen the Host projection refuses stays disabled')
})

/* ───────── panel: coverage and verify edits lock with the Host statuses ───────── */

const partialFeature = extra => ({ id: 'F1', title: 'one', passes: true, coverage: 'partial', acceptedBy: null, acceptedAt: null, verify: 'npm test', acceptance: ['works'], ...extra })

function drawerHarness(client, status, extra = {}) {
  const chain = { chainId: 'A', status, title: 'demo', tamper: null, currentSessionId: null, sessionsDetail: [], ...extra }
  const detail = { chain, features: [extra.__feature ?? partialFeature({})], commands: [], sessions: [], truthDir: 'D:/a/.relay/A' }
  let drawer = { chainId: 'A', featureId: 'F1' }
  const calls = { act: [], drawer: [] }
  const ctx = {
    chainsById: new Map([['A', chain]]), details: { A: detail }, get drawer() { return drawer },
    busy: false, act: async (endpoint, args) => { calls.act.push([endpoint, args]); return calls.answer ?? { ok: true } },
    setDrawer: (value) => { drawer = typeof value === 'function' ? value(drawer) : value; calls.drawer.push(drawer) },
    openSession: () => undefined, openChain: () => undefined, actRaw: () => undefined,
  }
  return { chain, detail, ctx, calls, drawerOf: () => drawer, setDrawerOf: value => { drawer = value } }
}

test('F17 drawer: coverage accept/revoke and the verify editor are disabled under reviewing/awaiting_acceptance/done, editable on failed', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpDrawer', 'VerifyEdit', 'RpCopyPath'])
  for (const status of ['reviewing', 'awaiting_acceptance', 'done']) {
    const harness = drawerHarness(client, status)
    const tree = client.rpDrawer(harness.ctx)
    const accept = buttonWithText(tree, 'acceptCoverage')
    assert.ok(accept, `the drawer still shows coverage acceptance for ${status}`)
    assert.equal(accept.props.disabled, true, `coverage accept is disabled for ${status}`)
    assert.equal(accept.props.title, 'rpCoverageLocked')
    const editor = componentNodes(tree, 'VerifyEdit')[0]
    assert.ok(editor, 'the drawer keeps the verify editor')
    assert.equal(editor.props.disabled, true, `verify editor disabled for ${status}`)
    assert.ok(textOf(tree).includes('rpVerifyLocked'), 'the drawer says why the verify command is locked')

    const revoking = drawerHarness(client, status, { __feature: partialFeature({ acceptedBy: 'human', acceptedAt: '2026-12-01T00:00:00.000Z' }) })
    const revoke = buttonWithText(client.rpDrawer(revoking.ctx), 'revokeCoverage')
    assert.equal(revoke.props.disabled, true, `coverage revoke is disabled for ${status}`)
    assert.equal(revoke.props.title, 'rpCoverageLocked')
  }
  for (const status of ['failed', 'active', 'paused']) {
    const harness = drawerHarness(client, status)
    const tree = client.rpDrawer(harness.ctx)
    const accept = buttonWithText(tree, 'acceptCoverage')
    assert.equal(accept.props.disabled, false, `coverage accept stays available for ${status}`)
    assert.equal(componentNodes(tree, 'VerifyEdit')[0].props.disabled, false, `verify editor stays available for ${status}`)
    assert.ok(!textOf(tree).includes('rpVerifyLocked'))
  }
  // Tampered chain: writes are refused by the Host, so both are locked with the tamper reason.
  const tampered = drawerHarness(client, 'active', { tamper: { files: ['features.json'] } })
  const tree = client.rpDrawer(tampered.ctx)
  assert.equal(buttonWithText(tree, 'acceptCoverage').props.disabled, true)
  assert.equal(buttonWithText(tree, 'acceptCoverage').props.title, 'rpBlockedTamper')
  assert.equal(componentNodes(tree, 'VerifyEdit')[0].props.disabled, true)
})

test('F17 VerifyEdit supports disabled and refuses to submit while locked', () => {
  const { VerifyEdit } = loadClient(['VerifyEdit'])
  const sent = []
  const onAct = async (endpoint, args) => { sent.push([endpoint, args]); return { ok: true } }
  const locked = VerifyEdit({ chainId: 'A', featureId: 'F1', value: 'npm test', busy: false, onAct, disabled: true })
  const form = nodesOf(locked).find(node => node.type === 'form')
  const area = nodesOf(locked).find(node => node.type === 'textarea')
  assert.equal(area.props.disabled, true)
  assert.equal(nodesOf(locked).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true)
  form.props.onSubmit({ preventDefault: () => undefined })
  assert.deepEqual(plain(sent), [], 'a locked editor never calls the Host')

  const open = VerifyEdit({ chainId: 'A', featureId: 'F1', value: ' npm test ', busy: false, onAct })
  nodesOf(open).find(node => node.type === 'form').props.onSubmit({ preventDefault: () => undefined })
  assert.deepEqual(plain(sent), [['relay/setVerify', { chainId: 'A', featureId: 'F1', command: 'npm test' }]])
})

test('F17 features tab inline accept and coverage batch card follow the same coverage predicate', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpFeaturesTab', 'rpCoverageCard'])
  const item = { id: 'coverage:A', tier: 'act', kind: 'coverage', chainId: 'A', chainTitle: 'A', repo: 'A', features: [{ id: 'F1', title: 'one', passes: true, coverage: 'partial', acceptedBy: null, acceptedAt: null }] }
  for (const status of ['reviewing', 'awaiting_acceptance', 'done']) {
    const chain = { chainId: 'A', status, title: 'demo', tamper: null, currentSessionId: null, sessionsDetail: [] }
    const detail = { chains: [chain], features: [partialFeature({})] }
    const ctx = { featureFilter: 'all', featureSearch: '', setFilter: () => undefined, setSearch: () => undefined, setDrawer: () => undefined, act: async () => ({ ok: true }), busy: false, chainsById: new Map([['A', chain]]), details: { A: detail } }
    const row = nodesOf(client.rpFeaturesTab(ctx, chain, detail)).find(node => node.type === 'button' && String(node.props.className ?? '').includes('rp-finline-accept'))
    assert.ok(row, `inline accept is rendered for ${status}`)
    assert.equal(row.props.disabled, true, `inline accept disabled for ${status}`)
    assert.equal(row.props.title, 'rpCoverageLocked')
    const batch = buttonsOf(client.rpCoverageCard(item, ctx)).find(node => textOf(node).includes('rpAcceptN'))
    assert.equal(batch.props.disabled, true, `batch coverage accept disabled for ${status}`)
    assert.equal(batch.props.title, 'rpCoverageLocked')
  }
  const failedChain = { chainId: 'A', status: 'failed', title: 'demo', tamper: null, currentSessionId: null, sessionsDetail: [] }
  const failedDetail = { chains: [failedChain], features: [partialFeature({})] }
  const failedCtx = { featureFilter: 'all', featureSearch: '', setFilter: () => undefined, setSearch: () => undefined, setDrawer: () => undefined, act: async () => ({ ok: true }), busy: false, chainsById: new Map([['A', failedChain]]), details: { A: failedDetail } }
  assert.equal(nodesOf(client.rpFeaturesTab(failedCtx, failedChain, failedDetail)).find(node => node.type === 'button' && String(node.props.className ?? '').includes('rp-finline-accept')).props.disabled, false, 'failed is not locked')
  assert.equal(buttonsOf(client.rpCoverageCard(item, failedCtx)).find(node => textOf(node).includes('rpAcceptN')).props.disabled, false)

  // The Host projection wins for inline acceptance too.
  const projected = { ...failedChain, status: 'active', coverageEditable: false }
  const projectedCtx = { ...failedCtx, chainsById: new Map([['A', projected]]), details: { A: { ...failedDetail, chains: [projected] } } }
  assert.equal(nodesOf(client.rpFeaturesTab(projectedCtx, projected, { ...failedDetail, chains: [projected] })).find(node => node.type === 'button' && String(node.props.className ?? '').includes('rp-finline-accept')).props.disabled, true)
  assert.equal(buttonsOf(client.rpCoverageCard(item, projectedCtx)).find(node => textOf(node).includes('rpAcceptN')).props.disabled, true)
})

test('F17 acceptance tab: verify settings are locked for reviewing/awaiting_acceptance/done and editable for failed', () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpAcceptanceTab', 'RpVerifySettings', 'RpVerifySettingRow'])
  const makeCtx = (chain, detail) => ({
    act: async () => ({ ok: true }), busy: false, busyFor: () => false, chainsById: new Map([['A', chain]]), details: { A: detail }, finishEvidence: '', modal: null,
    openSession: () => undefined, openTab: () => undefined, say: () => undefined, setDrawer: () => undefined, setFinishEvidence: () => undefined, setModal: () => undefined,
    statusOf: () => ({ pill: 'run', label: 'x' }),
  })
  for (const status of ['reviewing', 'awaiting_acceptance', 'done', 'failed']) {
    const chain = { chainId: 'A', status, title: 'demo', featuresTotal: 1, featuresDone: 1, pausedBy: null, tamper: null, currentSessionId: null, sessionsDetail: [], waitingOn: [] }
    const detail = { chain, features: [partialFeature({})], commands: [], sessions: [], problems: [], defects: [], truthDir: 'D:/a/.relay/A' }
    const ctx = makeCtx(chain, detail)
    const tree = client.rpAcceptanceTab(ctx, chain, detail)
    const settingsNode = componentNodes(tree, 'RpVerifySettings')[0]
    if (status === 'failed') {
      assert.ok(settingsNode, 'a failed chain shows the editable verify settings')
      const rows = componentNodes(client.RpVerifySettings({ ctx, chain, detail }), 'RpVerifySettingRow')
      assert.equal(rows.length, 4)
      assert.ok(rows.every(row => row.props.disabled === false), 'every root verify command can be edited on a failed chain')
    } else {
      assert.equal(settingsNode, undefined, `${status} hides the verify settings behind the locked hint`)
      assert.ok(textOf(tree).includes('rpVerifyLocked'))
      const rows = componentNodes(client.RpVerifySettings({ ctx, chain, detail }), 'RpVerifySettingRow')
      assert.equal(rows.length, 4)
      assert.ok(rows.every(row => row.props.disabled === true), `${status} row editors are disabled`)
    }
  }
})

/* ───────── panel: failures inside the modal and the drawer ───────── */

test('F17 delete confirmation shows a failure inside the modal and closes only on success', async () => {
  const { rpModal } = loadClient(['rpModal'])
  const chain = { chainId: 'A', status: 'paused', title: 'demo', tamper: null, sessionsDetail: [] }
  const detail = { sessions: [], truthDir: 'D:/a/.relay/A' }
  let modal = { type: 'delete', chainId: 'A' }
  let closed = false
  let afterDelete = 0
  const updates = []
  const ctx = {
    chainsById: new Map([['A', chain]]), details: { A: detail }, busy: false, act: async () => ({ ok: false, failure: 'chain A is busy; delete it once that is over' }),
    setModal: (value) => { updates.push(value); modal = typeof value === 'function' ? value(modal) : value; if (modal === null) closed = true },
    afterDelete: () => { afterDelete += 1 }, say: () => undefined,
  }
  let tree = rpModal({ ...ctx, modal })
  assert.ok(!textOf(tree).includes('actionFailed'), 'no stale error before the press')
  buttonWithText(tree, 'confirmDelete').props.onClick()
  await flush()
  assert.equal(closed, false, 'a refused delete keeps the modal open')
  assert.equal(afterDelete, 0)
  assert.equal(modal?.error, 'chain A is busy; delete it once that is over', 'the modal keeps the failure')
  tree = rpModal({ ...ctx, modal })
  const inside = nodesOf(tree).find(node => String(node.props?.className ?? '').split(/\s+/).includes('rp-modal'))
  const said = textOf(inside)
  assert.ok(said.includes('chain A is busy; delete it once that is over'), 'the failure is visible inside the modal')
  const errorRow = nodesOf(inside).find(node => String(node.props?.className ?? '').split(/\s+/).includes('rp-modal-error'))
  assert.ok(errorRow, 'it renders in the modal error row')
  assert.equal(errorRow.props?.role, 'alert', 'screen readers announce the modal failure (F52)')

  // A thrown transport failure is shown the same way.
  modal = { type: 'delete', chainId: 'A' }
  const throwing = { ...ctx, act: async () => { throw 'transport down' } }
  buttonWithText(rpModal({ ...throwing, modal }), 'confirmDelete').props.onClick()
  await flush()
  assert.equal(modal?.error, 'transport down')

  // Success closes the modal and runs afterDelete.
  modal = { type: 'delete', chainId: 'A' }
  closed = false
  const succeeding = { ...ctx, act: async () => ({ ok: true, value: { title: 'demo' } }) }
  buttonWithText(rpModal({ ...succeeding, modal }), 'confirmDelete').props.onClick()
  await flush()
  assert.equal(closed, true)
  assert.equal(afterDelete, 1)
})

test('F17 drawer: a failed action is shown in the drawer, cleared when reopened, and cleared by the next successful action', async () => {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpDrawer', 'VerifyEdit', 'RpCopyPath'])
  const harness = drawerHarness(client, 'active')
  harness.calls.answer = { ok: false, failure: 'chain_under_review: coverage is settled before the review starts' }
  let tree = client.rpDrawer(harness.ctx)
  buttonWithText(tree, 'acceptCoverage').props.onClick()
  await flush()
  assert.equal(harness.drawerOf().error, 'chain_under_review: coverage is settled before the review starts', 'the failure lands on the open drawer')
  tree = client.rpDrawer(harness.ctx)
  const aside = nodesOf(tree).find(node => String(node.props?.className ?? '').split(/\s+/).includes('rp-drawer'))
  const visible = textOf(aside)
  assert.ok(visible.includes('actionFailed') && visible.includes('chain_under_review: coverage is settled before the review starts'), 'the drawer body shows the failure')

  // Closing and reopening the feature (a fresh drawer target, as the panel sets it) starts clean.
  harness.setDrawerOf({ chainId: 'A', featureId: 'F1' })
  tree = client.rpDrawer(harness.ctx)
  assert.ok(!textOf(tree).includes('chain_under_review'), 'opening the drawer again clears the old error')
  assert.ok(!textOf(tree).includes('actionFailed'))

  // The verify editor goes through the same local error channel; a later success clears it.
  let editor = componentNodes(client.rpDrawer(harness.ctx), 'VerifyEdit')[0]
  harness.calls.answer = { ok: false, failure: 'a verify command is one line' }
  await editor.props.onAct('relay/setVerify', { chainId: 'A', featureId: 'F1', command: 'npm test' })
  assert.equal(harness.drawerOf().error, 'a verify command is one line')
  assert.ok(textOf(client.rpDrawer(harness.ctx)).includes('a verify command is one line'))
  editor = componentNodes(client.rpDrawer(harness.ctx), 'VerifyEdit')[0]
  harness.calls.answer = { ok: true }
  const applied = await editor.props.onAct('relay/setVerify', { chainId: 'A', featureId: 'F1', command: 'npm test' })
  assert.equal(applied.ok, true)
  assert.equal(harness.drawerOf().error, null, 'a successful action clears the old error')
  assert.ok(!textOf(client.rpDrawer(harness.ctx)).includes('a verify command is one line'))
  // A thrown failure is caught and shown locally as well.
  editor = componentNodes(client.rpDrawer(harness.ctx), 'VerifyEdit')[0]
  const original = harness.ctx.act
  harness.ctx.act = async () => { throw 'socket closed' }
  await editor.props.onAct('relay/setVerify', { chainId: 'A', featureId: 'F1', command: 'npm test' })
  assert.equal(harness.drawerOf().error, 'socket closed')
  harness.ctx.act = original
})

/* ───────── panel: second confirmation for reclaim worker and merge now ───────── */

function statefulReact() {
  const stores = new Map()
  let store
  let cursor = 0
  let effects = []
  const storeFor = (component) => {
    if (!stores.has(component)) stores.set(component, { cells: [], dirty: false })
    return stores.get(component)
  }
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const own = store
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[at].value, (next) => { own.cells[at].value = typeof next === 'function' ? next(own.cells[at].value) : next; own.dirty = true }]
    },
    useRef(initial) {
      const at = cursor++
      if (store.cells[at] === undefined) store.cells[at] = { value: { current: initial } }
      return store.cells[at].value
    },
    useMemo(make, deps) {
      const at = cursor++
      if (store.cells[at] === undefined || !same(store.cells[at].deps, deps)) store.cells[at] = { value: make(), deps }
      return store.cells[at].value
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const at = cursor++
      const cell = store.cells[at]
      if (cell !== undefined && Array.isArray(deps) && same(cell.deps, deps)) return
      store.cells[at] = { deps }
      effects.push(fn)
    },
  }
  react.settle = async (component, props = {}) => {
    const render = () => {
      store = storeFor(component)
      cursor = 0
      effects = []
      store.dirty = false
      const tree = component(props)
      for (const effect of effects) effect()
      return tree
    }
    let tree = render()
    for (let idle = 0, round = 0; idle < 3 && round < 30; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (storeFor(component).dirty) { tree = render(); idle = 0 } else idle += 1
    }
    return tree
  }
  return react
}

test('F17 reclaim worker asks a second time before acting', async () => {
  const react = statefulReact()
  const { rpWorkerCard, rpItemCard } = loadClient(['rpWorkerCard', 'rpItemCard'], { react, globals: { setTimeout: () => 1, clearTimeout: () => undefined } })
  const calls = []
  const ctx = { busy: false, act: async (endpoint, args) => { calls.push([endpoint, args]); return { ok: true } }, openSession: () => undefined, chainsById: new Map(), details: {}, busyFor: () => false }
  const item = { id: 'worker:A:s1', kind: 'worker', chainId: 'A', chainTitle: 'A', repo: 'A', session: { sessionId: 's1' }, blocker: { kind: 'decision', who: 'human', action: 'pick one' } }
  // Reached through rpItemCard as the inbox does.
  const card = rpItemCard(item, ctx)
  const trigger = componentNodes(card, 'RpConfirmButton').find(node => node.props.label === 'rpReclaimWorker')
  assert.ok(trigger, 'the reclaim action is a two-step button')
  let tree = await react.settle(trigger.type, trigger.props)
  let button = buttonsOf(tree).find(node => textOf(node).includes('rpReclaimWorker'))
  assert.ok(button)
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  tree = await react.settle(trigger.type, trigger.props)
  assert.deepEqual(calls, [], 'the first press only arms the confirmation')
  const confirm = buttonsOf(tree).find(node => textOf(node) === 'confirm')
  assert.ok(confirm, 'the second step offers confirm')
  assert.ok(buttonsOf(tree).some(node => textOf(node) === 'cancel'), 'and a way back')
  confirm.props.onClick()
  await flush()
  assert.deepEqual(plain(calls), [['relay/reclaimWorker', { chainId: 'A', sessionId: 's1' }]])

  // A busy chain disables the action before it can arm.
  const busyTrigger = componentNodes(rpWorkerCard(item, { ...ctx, busy: true }), 'RpConfirmButton').find(node => node.props.label === 'rpReclaimWorker')
  const busyTree = await react.settle(busyTrigger.type, busyTrigger.props)
  assert.equal(buttonsOf(busyTree)[0].props.disabled, true)
})

test('F17 merge now from the inbox asks a second time and follows the capabilities', async () => {
  const react = statefulReact()
  const { rpMergeCard } = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpMergeCard'], { react, globals: { setTimeout: () => 1, clearTimeout: () => undefined } })
  const calls = []
  const chain = { chainId: 'A', status: 'active', title: 'cluster', mode: 'cluster', tamper: null, currentSessionId: null, sessionsDetail: [] }
  const detail = { features: planFeatures, launchPlan: plan }
  const ctx = {
    chainsById: new Map([['A', chain]]), details: { A: detail }, busy: false,
    act: async (endpoint, args) => { calls.push([endpoint, args]); return { ok: true } }, openChain: () => undefined,
  }
  const item = { id: 'merge:A:G1', kind: 'merge', chainId: 'A', chainTitle: 'A', repo: 'A', result: { id: 'G1' }, group: { id: 'G1', title: 'done worktree' } }
  const card = rpMergeCard(item, ctx)
  const trigger = componentNodes(card, 'RpConfirmButton')[0]
  assert.ok(trigger, 'merge now is a two-step button')
  assert.equal(trigger.props.disabled, false)
  let tree = await react.settle(trigger.type, trigger.props)
  const first = buttonsOf(tree).find(node => textOf(node).includes('rpMergeNow'))
  assert.ok(first)
  first.props.onClick()
  tree = await react.settle(trigger.type, trigger.props)
  assert.deepEqual(calls, [], 'the first press only arms the confirmation')
  buttonsOf(tree).find(node => textOf(node) === 'confirm').props.onClick()
  await flush()
  assert.deepEqual(plain(calls), [['relay/mergeGroup', { chainId: 'A', groupId: 'G1' }]])

  // A group the Host would refuse (features not all passing) is disabled and says why.
  const blocked = rpMergeCard({ ...item, id: 'merge:A:G2', result: { id: 'G2' }, group: { id: 'G2', title: 'open worktree' } }, ctx)
  const blockedTrigger = componentNodes(blocked, 'RpConfirmButton')[0]
  assert.equal(blockedTrigger.props.disabled, true)
  assert.equal(blockedTrigger.props.title, 'rpGroupNeedsPass')
  const doneCtx = { ...ctx, chainsById: new Map([['A', { ...chain, status: 'done' }]]), details: { A: { ...detail, chain: { ...chain, status: 'done' } } } }
  const doneTrigger = componentNodes(rpMergeCard(item, doneCtx), 'RpConfirmButton')[0]
  assert.equal(doneTrigger.props.disabled, true)
  assert.equal(doneTrigger.props.title, 'rpGroupNeedsOpen')
})
