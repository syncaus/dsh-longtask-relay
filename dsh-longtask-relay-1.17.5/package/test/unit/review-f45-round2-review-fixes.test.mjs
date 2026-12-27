// F45 (round-2 review P39-P42): shared-group multi-batch openings recover too; a claimed goal on reload may still be
// re-armed once; the launch dock ignores an older preview response after a newer refusal refresh; shared verify parts
// use the complete fingerprint including ignored inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, feature, file, repository, until, world } from './group-world.mjs'
import { loadClient } from './client-kit.mjs'
import { GOAL_KEEP_RULE } from '../../lib/prompts.js'

test('F45 a shared (non-worktree) multi-batch opening stopped after its brief resumes the same worker and reattaches later batches', async () => {
  const features = ['F1', 'F2', 'F3', 'F4', 'F5'].map(id => feature(id, file(`${id}.js`)))
  const w = cluster({ cwd: repository(), features, groups: [{ title: 'shared group', features: features.map(item => item.id), isolation: 'shared', reason: 'own files' }] })
  try {
    const real = Object.getPrototypeOf(w.engine).spawnWorker
    w.engine.spawnWorker = async function (...args) {
      await real.apply(this, args)
      return new Promise(() => {})
    }
    const launch = w.launch()
    launch.catch(() => {})
    assert.equal(await until(() => w.audit('delegation.created').length > 0), true, 'the shared-group worker got its brief')
    const firstSession = w.audit('delegation.created')[0].detail.childSessionId
    const opening = w.chain().launchPlan.partial.find(item => item.id === 'G1').opening
    assert.equal(opening.sessionId, firstSession, 'a shared-group opening records its session too')
    assert.deepEqual(opening.first, ['F1', 'F2', 'F3'])
    assert.deepEqual(opening.batches, [['F4', 'F5']])
    assert.equal(opening.path, undefined)
    delete w.engine.spawnWorker
    w.engine.busyChains.delete(w.chainId)
    const launched = await w.engine.launchCluster({ chainId: w.chainId })
    assert.equal(launched.status, 'active')
    const result = w.chain().launchPlan.results.find(item => item.id === 'G1')
    assert.equal(result.launched, true)
    assert.equal(result.sessionId, firstSession, 'the briefed shared-group worker is kept, not refused as a delegated feature')
    assert.equal(result.worktree, undefined)
    assert.equal(w.audit('delegation.created').filter(entry => entry.detail.childSessionId === firstSession).length, 1, 'no second worker was created')
    assert.equal(w.audit('cluster.group-resumed').some(entry => entry.detail.took === 'session'), true)
    const queued = (w.chain().delegationQueue ?? []).flatMap(entry => entry.features)
    assert.ok(queued.includes('F4') || typeof w.feature('F4').assignedSessionId === 'string')
    assert.ok(w.audit('cluster.batches-queued').some(entry => (entry.detail.batches ?? []).flat().includes('F4') && (entry.detail.batches ?? []).flat().includes('F5')))
  } finally {
    w.engine.dispose()
  }
})

test('F45 a goal claimed during reload backfill is still re-armed once by syncWorkerGoal', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))], config: { rearmGoalOnReload: true } })
  try {
    const sessionId = 'worker-rearm'
    w.host.seen({ id: sessionId, cwd: w.cwd })
    const pluginObjective = `${w.store.readChain(w.chainId).objective} — delegated work: features F1. ${GOAL_KEEP_RULE}`
    w.store.update(w.chainId, record => {
      record.status = 'active'
      record.sessions.push({ sessionId, role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: 'head', goalClaiming: true, goalClaimHash: createHash('sha256').update(pluginObjective).digest('hex') })
    })
    w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: sessionId }])
    const view = { id: 'goal-existing', revision: 1, phase: 'active', activation: 'disarmed', roundsStarted: 0, maxGoalRounds: 5, objective: pluginObjective }
    let resumed = 0
    const goalsApi = {
      get: agent => (agent.id === sessionId ? view : undefined),
      create: () => { throw new Error('must claim the existing goal, not create one') },
      resume: () => { resumed += 1; view.activation = 'armed' },
    }
    const originalGet = w.engine.ctx.get
    w.engine.ctx.get = name => (name === 'goals' ? goalsApi : name === 'workingDirectory' ? {} : originalGet(name))
    const entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    w.engine.syncWorkerGoal(w.store.readChain(w.chainId), w.store, entry)
    assert.equal(resumed, 1, 'the Host-disarmed goal was re-armed after being claimed on reload')
    assert.equal(view.activation, 'armed')
    assert.equal(w.audit('goal.rearmed').length, 1)
    assert.equal(w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId).goalSeeded, true)
  } finally {
    w.engine.dispose()
  }
})

test('F52/D a stale goalClaiming marker never claims a user goal with a different objective', async () => {
  const w = world({ features: [feature('F1', file('F1.js'))] })
  try {
    const sessionId = 'worker-user-goal'
    w.host.seen({ id: sessionId, cwd: w.cwd })
    const chain = w.store.readChain(w.chainId)
    const expected = `${chain.objective} — delegated work: features F1. ${GOAL_KEEP_RULE}`
    w.store.update(w.chainId, record => {
      record.sessions.push({ sessionId, role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: 'head', goalClaiming: true, goalClaimHash: createHash('sha256').update(expected).digest('hex') })
    })
    w.store.patchFeatures(w.chainId, [{ id: 'F1', assignedSessionId: sessionId }])
    const userGoal = { id: 'goal-user', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 5, objective: 'my own user goal' }
    const originalGet = w.engine.ctx.get
    w.engine.ctx.get = name => (name === 'goals' ? { get: agent => (agent.id === sessionId ? userGoal : undefined), create: () => { throw new Error('must not create or overwrite the user goal') } } : originalGet(name))
    w.engine.seedClusterWorkerGoal(w.store.readChain(w.chainId), w.store, sessionId, undefined)
    const entry = w.store.readChain(w.chainId).sessions.find(item => item.sessionId === sessionId)
    assert.equal(entry.goalId, undefined, 'the user goal is not recorded as the plugin goal')
    assert.equal(entry.goalSeeded, undefined)
    assert.equal(entry.goalClaiming, undefined, 'the stale marker is cleared')
    assert.equal(entry.goalClaimHash, undefined)
    assert.equal(userGoal.objective, 'my own user goal')
    assert.equal(userGoal.activation, 'armed')
  } finally {
    w.engine.dispose()
  }
})

test('F45 verifyFeatures and baselineVerify shared-part fingerprints include ignored inputs', async () => {
  const w = world({
    features: [feature('F1', { verify: 'node -e "process.exit(0)" F45A', files: ['a/x.js'] }), feature('F2', { verify: 'node -e "process.exit(0)" F45B', files: ['a/x.js'] })],
    config: { requireCommandApproval: false },
  })
  try {
    writeFileSync(join(w.cwd, '.gitignore'), '.relay/\nruns.log\n.env\n')
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=one\n')
    const realRun = w.engine.runCommands
    let captured = null
    w.engine.runCommands = async (chain, commands, cwd, progress, reuse) => {
      captured = reuse
      return new Map(commands.map(command => [command, { command, exitCode: 0, timedOut: false, durationMs: 1, outputTail: 'ok', head: null, at: new Date().toISOString(), by: 'plugin' }]))
    }
    const verified = await w.engine.verifyFeatures({ agent: w.agent, chainId: w.chainId, ids: ['F1', 'F2'] })
    assert.equal(verified.ok, true, JSON.stringify(verified))
    assert.ok(captured !== null && typeof captured.fingerprint === 'function')
    const before = await captured.fingerprint()
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=two-and-longer\n')
    const after = await captured.fingerprint()
    assert.notEqual(after, before, 'verifyFeatures shared parts move when an ignored input changes')
    // baselineVerify's own reuse map uses the same complete fingerprint.
    captured = null
    const command = 'node -e "process.exit(0)" F45A'
    await w.engine.baselineVerify(w.chainId, [command], { trial: true })
    assert.ok(captured !== null && typeof captured.fingerprint === 'function')
    const baseBefore = await captured.fingerprint()
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=three-and-much-longer\n')
    const baseAfter = await captured.fingerprint()
    assert.notEqual(baseAfter, baseBefore, 'baselineVerify reuse map moves when an ignored input changes')
    w.engine.runCommands = realRun
  } finally {
    w.engine.dispose()
  }
})

function hookReact() {
  const stores = new Map()
  let current = null
  let cursor = 0
  let queued = []
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
  const storeFor = component => {
    if (!stores.has(component)) stores.set(component, { cells: [], cleanups: new Map(), dirty: false })
    return stores.get(component)
  }
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[at].value, next => {
        const previous = own.cells[at].value
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(previous, value)) return
        own.cells[at].value = value
        own.dirty = true
      }]
    },
    useRef(initial) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: { current: initial } }
      return own.cells[at].value
    },
    useMemo(make, deps) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined || !sameDeps(own.cells[at].deps, deps)) own.cells[at] = { value: make(), deps }
      return own.cells[at].value
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const own = current
      const at = cursor++
      const cell = own.cells[at]
      const next = Array.isArray(deps) ? deps : null
      const changed = cell === undefined || cell.deps === null || next === null || !sameDeps(cell.deps, next)
      if (!changed) return
      own.cells[at] = { deps: next }
      queued.push({ at, fn })
    },
  }
  react.settle = async (component, props) => {
    const render = () => {
      const store = storeFor(component)
      current = store
      cursor = 0
      queued = []
      store.dirty = false
      const tree = component(props)
      for (const item of queued) {
        const previous = store.cleanups.get(item.at)
        if (typeof previous === 'function') { store.cleanups.delete(item.at); previous() }
        const cleanup = item.fn()
        if (typeof cleanup === 'function') store.cleanups.set(item.at, cleanup)
      }
      current = null
      return tree
    }
    let tree = render()
    for (let idle = 0, round = 0; idle < 4 && round < 80; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (storeFor(component).dirty) { tree = render(); idle = 0 } else idle += 1
    }
    return tree
  }
  return react
}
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
const buttonWith = (tree, text) => nodesOf(tree).find(node => node.type === 'button' && textOf(node).includes(text))
const flush = async (rounds = 10) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }

test('F45 ClusterLaunchDock ignores an older previewCluster poll response that arrives after the refusal refresh', async () => {
  const react = hookReact()
  let detailVersion = 1
  let launchCalls = 0
  let previewCalls = 0
  let resolveOldPreview
  const oldPreview = new Promise(resolve => { resolveOldPreview = resolve })
  const chainView = { chainId: 'A', status: 'planning', title: 'cluster task', launchPending: true, currentSessionId: 's1', mode: 'cluster', featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, sessions: 1 }
  const groupsV1 = [{ id: 'G1', title: 'old group', features: ['F1', 'F2'], isolation: 'shared' }]
  const groupsV2 = [{ id: 'G1', title: 'new group', features: ['F1', 'F2', 'F3'], isolation: 'shared' }]
  const rpc = (endpoint) => {
    if (endpoint === 'relay/sessionView') return Promise.resolve({ ok: true, value: { chain: chainView, head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false }, self: null, parent: null, children: [], assignedFeatures: [] } })
    if (endpoint === 'relay/chainDetail') return Promise.resolve({ ok: true, value: { chain: { ...chainView, launchPlan: { groups: detailVersion === 1 ? groupsV1 : groupsV2 } }, launchPlan: { groups: detailVersion === 1 ? groupsV1 : groupsV2 }, features: [], sessions: [], commands: [], handoff: null } })
    if (endpoint === 'relay/previewCluster') {
      previewCalls += 1
      if (previewCalls === 1) return Promise.resolve({ ok: true, value: { issues: [], conflicts: [], waiting: [] } })
      if (previewCalls === 2) return oldPreview.then(value => ({ ok: true, value }))
      return Promise.resolve({ ok: true, value: { issues: [], conflicts: [{ features: ['FNEW'] }], waiting: [] } })
    }
    if (endpoint === 'relay/launchCluster') {
      launchCalls += 1
      if (launchCalls === 1) { detailVersion = 2; return Promise.resolve({ ok: false, error: { code: 'invalid', message: 'the launch plan of A changed since it was shown; look again before deciding', details: { source: 'longtask-relay' } } }) }
      return Promise.resolve({ ok: true, value: { chainId: 'A', status: 'launched', results: [] } })
    }
    return Promise.resolve({ ok: true, value: {} })
  }
  let visibility = null
  const document = { visibilityState: 'visible', addEventListener: (name, fn) => { if (name === 'visibilitychange') visibility = fn }, removeEventListener: () => {} }
  const { ClusterLaunchDock } = loadClient(['ClusterLaunchDock'], { rpc, react, lookup: key => key, globals: { document, setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout } })
  const props = { sessionId: 's1', session: { sessionId: 's1' } }
  let tree = await react.settle(ClusterLaunchDock, props)
  assert.ok(textOf(tree).includes('old group'))
  assert.ok(buttonWith(tree, 'launchGo'), 'the launch button is drawn')
  // A poll starts before the launch press; its preview answer will be held until after the refusal refresh.
  assert.equal(typeof visibility, 'function')
  visibility()
  await flush(3)
  assert.equal(previewCalls, 2, 'the poll preview request is in flight')
  buttonWith(tree, 'launchGo').props.onClick()
  tree = await react.settle(ClusterLaunchDock, props)
  buttonWith(tree, 'launchConfirm').props.onClick()
  await flush(12)
  tree = await react.settle(ClusterLaunchDock, props)
  assert.ok(textOf(tree).includes('FNEW'), `the refusal refresh showed the new preview: ${textOf(tree)}`)
  // Now the older poll's previewCluster response arrives late with the pre-refusal plan.
  resolveOldPreview({ issues: [], conflicts: [{ features: ['FOLD'] }], waiting: [] })
  await flush(12)
  tree = await react.settle(ClusterLaunchDock, props)
  assert.ok(textOf(tree).includes('FNEW'), 'the newer preview is kept')
  assert.equal(textOf(tree).includes('FOLD'), false, 'the older poll response did not overwrite the refreshed preview')
})
