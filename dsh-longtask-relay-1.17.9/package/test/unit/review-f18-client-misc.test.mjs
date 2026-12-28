// F18: panel interaction fixes.
//  - rpItemCard returns keyed component elements for the handoff-limit and generic inbox cards, so a reordered
//    list keeps each card's instance (and its draft text) with its item.
//  - ClusterLaunchDock sends `seen` in the stored-plan format (as inbox.js / feishu-actions.js do); when the plan
//    changed under it, it reads detail and preview again and says the plan changed.
//  - the child-session "open" button has its label in both dictionaries instead of showing the bare key.
//  - the overview renders a single "go to acceptance" link on an active chain whose features all passed.
//  - useSessionView isolates view and error by sessionId: one component instance switching sessions never renders
//    the previous session's view or error.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

const flush = async (rounds = 8) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }

function nodesOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const child of node) nodesOf(child, out); return out }
  if (typeof node === 'object') {
    out.push(node)
    nodesOf(node.props?.children, out)
    nodesOf(node.children, out)
  }
  return out
}
function textOf(node) {
  const parts = []
  const walk = (current) => {
    if (current === null || current === undefined || typeof current === 'boolean') return
    if (typeof current === 'string' || typeof current === 'number') { parts.push(String(current)); return }
    if (Array.isArray(current)) { for (const child of current) walk(child); return }
    if (typeof current === 'object') {
      if (typeof current.type === 'function') return
      walk(current.props?.children)
      walk(current.children)
    }
  }
  walk(node)
  return parts.join(' ')
}
const buttonsOf = tree => nodesOf(tree).filter(node => node.type === 'button')
const buttonWith = (tree, needle) => buttonsOf(tree).find(node => textOf(node).includes(needle))

/* ───────── keyed item cards ───────── */

test('F18 rpItemCard: handoff-limit and generic inbox cards carry a unique stable key', () => {
  const { rpBuildItems, rpItemCard } = loadClient(['rpBuildItems', 'rpItemCard'])
  const chain = (id) => ({
    chainId: id, title: `Chain ${id}`, cwd: `D:/${id}`, status: 'paused', pausedBy: 'handoff-limit',
    handoffCount: 4, maxHandoffs: 4, currentSessionId: `head-${id}`, sessionsDetail: [], waitingOn: [],
  })
  const inbox = [
    { key: `hl:${'A'}`, kind: 'handoff-limit', chainId: 'A', text: 'raise the limit' },
    { key: 'hl:B', kind: 'handoff-limit', chainId: 'B', text: 'raise the limit' },
    { key: 'other:A', kind: 'other', chainId: 'A', text: 'something else' },
    { key: 'other:B', kind: 'other', chainId: 'B', text: 'something else' },
  ]
  const items = rpBuildItems([chain('A'), chain('B')], {}, [], inbox)
  const ctx = { busy: false, busyFor: () => false, act: async () => ({ ok: true }), openChain: () => undefined, openSession: () => undefined, chainsById: new Map() }
  const handoff = items.filter(item => item.kind === 'handoffLimit')
  const generic = items.filter(item => item.kind === 'inbox')
  assert.equal(handoff.length, 2, 'one handoff-limit card per paused chain')
  assert.equal(generic.length, 2, 'one generic inbox card per host item group')

  const cards = [
    ...handoff.map(item => ({ item, card: rpItemCard(item, ctx), type: 'RpHandoffLimitCard' })),
    ...generic.map(item => ({ item, card: rpItemCard(item, ctx), type: 'RpInboxCard' })),
  ]
  const keys = cards.map(({ item, card, type }) => {
    assert.equal(typeof card.type, 'function')
    assert.equal(card.type.name, type, `${item.kind} still renders its own card component`)
    assert.equal(typeof card.props.key, 'string', `${item.kind} card element has a key`)
    assert.ok(card.props.key.length > 0)
    assert.equal(card.props.key, item.id, 'the key is the item id, independent of its position in the list')
    return card.props.key
  })
  assert.equal(new Set(keys).size, cards.length, 'every card key is unique across handoff-limit and inbox cards')

  // The same items in the opposite order keep the same keys: reconciliation follows the item, not the slot.
  const reordered = [...generic, ...handoff].map(item => rpItemCard(item, ctx).props.key)
  assert.deepEqual(reordered, [...generic, ...handoff].map(item => item.id))

  // The rich cards keep their own root key (unchanged behaviour).
  const genericRich = rpItemCard({ id: 'generic:A', kind: 'mystery', chainId: 'A', chainTitle: 'A', summary: 'x', _ctx: ctx }, ctx)
  assert.equal(genericRich.props.key, 'generic:A')
})

/* ───────── stateful hook harness (same idea as review-f16 / review-f17) ───────── */

function hookReact() {
  const stores = new Map()
  let current = null
  let cursor = 0
  let queued = []
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
  const storeFor = (component) => {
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
      return [own.cells[at].value, (next) => {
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
  const render = (component, props) => {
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
  react.settle = async (component, props = {}) => {
    let tree = render(component, props)
    for (let idle = 0, round = 0; idle < 4 && round < 80; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (storeFor(component).dirty) { tree = render(component, props); idle = 0 } else idle += 1
    }
    return tree
  }
  react.unmount = (component) => {
    const store = stores.get(component)
    if (store === undefined) return
    for (const [at, cleanup] of store.cleanups) { store.cleanups.delete(at); try { cleanup() } catch { /* ignore */ } }
  }
  return react
}

/* ───────── ClusterLaunchDock: seen check and refresh on plan change ───────── */

test('F18 ClusterLaunchDock sends seen, refreshes detail/preview after a plan-change refusal and says so', async () => {
  const react = hookReact()
  let detailVersion = 1
  let launchCalls = 0
  const calls = []
  const chainView = {
    chainId: 'A', status: 'planning', title: 'cluster task', launchPending: true, currentSessionId: 's1',
    mode: 'cluster', featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, sessions: 1,
  }
  const groupsV1 = [
    { id: 'G1', title: 'old group', features: ['F1', 'F2'], isolation: 'shared' },
    { id: 'G2', title: 'second group', features: ['F3'], isolation: 'worktree' },
  ]
  const groupsV2 = [
    { id: 'G1', title: 'new group', features: ['F1', 'F2', 'F3'], isolation: 'shared' },
  ]
  const rpc = (endpoint, args = {}) => {
    calls.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    if (endpoint === 'relay/sessionView') {
      return Promise.resolve({ ok: true, value: { chain: chainView, head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false }, self: null, parent: null, children: [], assignedFeatures: [] } })
    }
    if (endpoint === 'relay/chainDetail') {
      return Promise.resolve({ ok: true, value: { chain: { ...chainView, launchPlan: { groups: detailVersion === 1 ? groupsV1 : groupsV2 } }, launchPlan: { groups: detailVersion === 1 ? groupsV1 : groupsV2 }, features: [], sessions: [], commands: [], handoff: null } })
    }
    if (endpoint === 'relay/previewCluster') return Promise.resolve({ ok: true, value: { issues: [], conflicts: [], waiting: [] } })
    if (endpoint === 'relay/launchCluster') {
      launchCalls += 1
      if (launchCalls === 1) {
        // The stored plan moved after the bar drew its groups; the next detail shows the new groups.
        detailVersion = 2
        return Promise.resolve({ ok: false, error: { code: 'invalid', message: 'the launch plan of A changed since it was shown; look again before deciding', details: { source: 'longtask-relay' } } })
      }
      return Promise.resolve({ ok: true, value: { chainId: 'A', status: 'launched', results: [{ id: 'G1', launched: true, sessionId: 'worker-1' }] } })
    }
    return Promise.resolve({ ok: true, value: {} })
  }
  const { ClusterLaunchDock } = loadClient(['ClusterLaunchDock'], {
    rpc, react, lookup: key => key,
    globals: { setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout },
  })
  const props = { sessionId: 's1', session: { sessionId: 's1' } }
  let tree = await react.settle(ClusterLaunchDock, props)
  assert.ok(textOf(tree).includes('old group'), 'the dock first shows the groups it drew')
  assert.equal(calls.filter(entry => entry.endpoint === 'relay/chainDetail').length, 1)
  assert.equal(calls.filter(entry => entry.endpoint === 'relay/previewCluster').length, 1)

  // Arm and confirm the launch.
  buttonWith(tree, 'launchGo').props.onClick()
  tree = await react.settle(ClusterLaunchDock, props)
  buttonWith(tree, 'launchConfirm').props.onClick()
  await flush(12)
  tree = await react.settle(ClusterLaunchDock, props)

  const launches = calls.filter(entry => entry.endpoint === 'relay/launchCluster')
  assert.equal(launches.length, 1)
  assert.deepEqual(launches[0].args, { chainId: 'A', seen: JSON.stringify([['F1', 'F2'], ['F3']]) }, 'seen lists each group\'s features exactly as inbox.js / feishu-actions.js send it')

  // The refusal refreshed both reads and the hint tells the reader the plan changed.
  assert.ok(launches[0].args.seen === JSON.stringify(groupsV1.map(group => group.features ?? [])))
  assert.equal(calls.filter(entry => entry.endpoint === 'relay/chainDetail').length, 2, 'chainDetail was read again')
  assert.equal(calls.filter(entry => entry.endpoint === 'relay/previewCluster').length, 2, 'previewCluster was checked again')
  const afterRefusal = textOf(tree)
  assert.ok(afterRefusal.includes('launchPlanChanged'), 'the dock says the launch plan changed')
  assert.ok(afterRefusal.includes('actionFailed'), 'the refusal is shown as a failure notice')
  assert.ok(afterRefusal.includes('new group'), 'the refreshed detail is rendered')
  assert.ok(!afterRefusal.includes('old group'), 'the superseded groups are gone')

  // A second attempt sends the refreshed plan and succeeds.
  buttonWith(tree, 'launchGo').props.onClick()
  tree = await react.settle(ClusterLaunchDock, props)
  buttonWith(tree, 'launchConfirm').props.onClick()
  await flush(12)
  tree = await react.settle(ClusterLaunchDock, props)
  const launchesAfter = calls.filter(entry => entry.endpoint === 'relay/launchCluster')
  assert.equal(launchesAfter.length, 2)
  assert.deepEqual(launchesAfter[1].args, { chainId: 'A', seen: JSON.stringify([['F1', 'F2', 'F3']]) }, 'the retry sends the new groups')
  assert.ok(textOf(tree).includes('launchDone'), 'the bar reports the launch outcome')
  react.unmount(ClusterLaunchDock)
})

/* ───────── missing locale key: child session "open" button ───────── */

test('F18 child session open button shows a translated label in Chinese and English, never the bare key', () => {
  let dict
  const client = loadClient(['sessionChildCard', 'ALL_STRINGS', 'ALL_STRINGS_EN'], { lookup: key => dict?.[key] })
  assert.equal(typeof client.ALL_STRINGS.openSession, 'string')
  assert.equal(typeof client.ALL_STRINGS_EN.openSession, 'string')
  assert.notEqual(client.ALL_STRINGS.openSession, 'openSession', 'the Chinese dictionary covers openSession')
  assert.notEqual(client.ALL_STRINGS_EN.openSession, 'openSession', 'the English dictionary covers openSession')
  const child = {
    sessionId: 'child-1', role: 'worker', running: false, loaded: true, retiredAt: null,
    pressureRatio: 0.2, peakRatio: 0.3, compactions: 0, planMode: false, goal: null,
    featureList: [], featuresPassed: 0,
  }
  const zhTree = client.sessionChildCard(child, null)
  const zhButton = nodesOf(zhTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('rp-session-child-open'))
  assert.ok(zhButton, 'the child card has its open button')
  assert.equal(textOf(zhButton), '打开会话', 'without a host translation the dictionary label is shown')
  assert.ok(!textOf(zhButton).includes('openSession'), 'the bare key is never displayed')

  dict = client.ALL_STRINGS_EN
  const enTree = client.sessionChildCard(child, null)
  const enButton = nodesOf(enTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('rp-session-child-open'))
  assert.equal(textOf(enButton), 'Open session', 'the English dictionary label is shown')
})

/* ───────── overview: one acceptance link ───────── */

test('F18 overview renders a single "go to acceptance" link when an active chain passed every feature', () => {
  const { rpOverviewTab } = loadClient(['rpOverviewTab'], { lookup: () => undefined })
  const feature = (id, passes) => ({ id, title: `feature ${id}`, passes, coverage: 'full', verify: 'npm test', acceptance: ['works'], evidence: passes ? 'ran' : null })
  const chainOf = (extra = {}) => ({
    chainId: 'A', title: 'Task A', status: 'active', cwd: 'D:/A', mode: 'relay',
    featuresTotal: 2, featuresDone: 2, handoffCount: 1, maxHandoffs: 32, coveragePartial: 0,
    blocker: null, currentSessionId: 's1', sessions: 1, updatedAt: '2026-12-24T00:00:00.000Z', conflicts: [], ...extra,
  })
  const opened = []
  const ctx = {
    itemsOfChain: () => [], openTab: tab => { opened.push(tab) }, openSession: () => undefined, openChain: () => undefined,
    openRecords: () => undefined, actRaw: async () => ({ ok: true }), act: async () => ({ ok: true }), machine: null, busy: false,
    setDrawer: () => undefined,
  }
  const detailOf = (chain, features) => ({
    chain, head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false }, features, commands: [],
    sessions: [{ sessionId: 's1', role: 'initializer', loaded: true, running: false, pressureRatio: 0.3, peakRatio: 0.4 }],
    handoff: null, launchPlan: null,
  })
  const acceptanceLinks = tree => buttonsOf(tree).filter(node => textOf(node).includes('去验收页'))

  const activeAllPassed = chainOf()
  const tree = rpOverviewTab(ctx, activeAllPassed, detailOf(activeAllPassed, [feature('F1', true), feature('F2', true)]))
  const links = acceptanceLinks(tree)
  assert.equal(links.length, 1, 'an active chain whose features all passed shows one acceptance link, not two')
  links[0].props.onClick()
  assert.deepEqual(opened, ['acceptance'], 'the link opens the acceptance tab')

  const awaiting = chainOf({ status: 'awaiting_acceptance' })
  assert.equal(acceptanceLinks(rpOverviewTab(ctx, awaiting, detailOf(awaiting, [feature('F1', true), feature('F2', true)]))).length, 1, 'awaiting acceptance keeps its single link')

  const open = chainOf({ featuresDone: 1 })
  assert.equal(acceptanceLinks(rpOverviewTab(ctx, open, detailOf(open, [feature('F1', true), feature('F2', false)]))).length, 0, 'an unfinished chain has no acceptance link')
})

/* ───────── useSessionView: session isolation ───────── */

test('F18 useSessionView isolates view and error by sessionId when one component instance switches sessions', async () => {
  const react = hookReact()
  const answers = new Map()
  const rpc = (endpoint, args = {}) => {
    if (endpoint !== 'relay/sessionView') return Promise.resolve({ ok: true, value: {} })
    const answer = answers.get(args.sessionId)
    if (answer && typeof answer.then === 'function') return answer
    if (answer instanceof Error) return Promise.resolve({ ok: false, error: { code: 'invalid', message: answer.message, details: { source: 'longtask-relay' } } })
    return Promise.resolve({ ok: true, value: answer })
  }
  const client = loadClient(['useSessionView'], {
    rpc, react, lookup: key => key,
    globals: { setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout },
  })
  const deferred = () => { let resolve; const promise = new Promise(res => { resolve = res }); return { promise, resolve } }
  const view = id => ({ chain: { chainId: id, status: 'active', title: `chain ${id}` }, self: { sessionId: `self-${id}` }, children: [], assignedFeatures: [] })
  const renders = []
  let last = null
  function Probe(props) {
    const result = client.useSessionView(props.sessionId)
    last = result
    renders.push({ sessionId: props.sessionId, view: result.view, error: result.error })
    return null
  }

  answers.set('A', view('A'))
  await react.settle(Probe, { sessionId: 'A' })
  assert.equal(last.view?.chain?.chainId, 'A', 'session A loads and shows its own chain')

  // Switch to B while B is still loading: not one frame may show A's data.
  const bGate = deferred()
  answers.set('B', bGate.promise)
  renders.length = 0
  await react.settle(Probe, { sessionId: 'B' })
  const duringB = renders.filter(entry => entry.sessionId === 'B')
  assert.ok(duringB.length >= 1, 'switching to B rendered')
  for (const entry of duringB) {
    assert.equal(entry.view, undefined, 'while B loads the view is the loading state, never A\'s view')
    assert.equal(entry.error, null, 'no error from the previous session leaks into B')
  }
  bGate.resolve({ ok: true, value: view('B') })
  await react.settle(Probe, { sessionId: 'B' })
  assert.equal(last.view?.chain?.chainId, 'B', 'B\'s answer replaces the loading state')

  // Errors belong to their session too: C fails, switching to still-loading D shows neither C's view nor C's error.
  answers.set('C', new Error('boom-C'))
  await react.settle(Probe, { sessionId: 'C' })
  assert.equal(last.error, 'boom-C', 'C\'s error is shown for C')
  assert.equal(last.view, undefined)
  const dGate = deferred()
  answers.set('D', dGate.promise)
  renders.length = 0
  await react.settle(Probe, { sessionId: 'D' })
  for (const entry of renders.filter(item => item.sessionId === 'D')) {
    assert.equal(entry.error, null, 'C\'s error does not leak into D')
    assert.equal(entry.view, undefined, 'D does not borrow C\'s or B\'s view')
  }
  dGate.resolve({ ok: true, value: view('D') })
  await react.settle(Probe, { sessionId: 'D' })
  assert.equal(last.view?.chain?.chainId, 'D')

  // Back to A with a pending refresh: A's own cached view is shown at once, never D's.
  const aGate = deferred()
  answers.set('A', aGate.promise)
  renders.length = 0
  await react.settle(Probe, { sessionId: 'A' })
  const backToA = renders.filter(entry => entry.sessionId === 'A')
  assert.ok(backToA.length >= 1)
  assert.equal(backToA[0].view?.chain?.chainId, 'A', 'A\'s own cache is shown on the first render after switching back')
  assert.ok(backToA.every(entry => entry.view === undefined || entry.view.chain.chainId === 'A'), 'no D data appears under session A')
  aGate.resolve({ ok: true, value: view('A') })
  await react.settle(Probe, { sessionId: 'A' })
  assert.equal(last.view?.chain?.chainId, 'A')
  react.unmount(Probe)
})
