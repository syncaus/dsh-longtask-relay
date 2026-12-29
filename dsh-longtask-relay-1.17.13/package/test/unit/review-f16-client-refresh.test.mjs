// F16: the panel's refresh races and its polling cost.
//  - RelayPage.refresh carries a ticket: a slow older poll answer never overwrites a newer list/detail nor rolls back
//    the selected chain; a non-shared refresh is cancelled (AbortController) when superseded.
//  - rpRead tickets its responses: an older answer never overwrites a newer revision cache entry, and an aborted
//    non-shared read writes nothing.
//  - listDeleted is read on demand (first load / manual refresh / trash) instead of every 5 s poll; unchanged polls
//    publish nothing to the attention watcher; rpBuildItems/statusOf memoize their answers.
//  - rpSubscribe removes its visibilitychange listener on the last unsubscribe / unload; CopyButton and RpCopyPath
//    clear their reset timer on unmount.
//  - relay/checkUpdate is answered from a session cache (15 min TTL, one request in flight), so mounting the panel and
//    the settings card again does not run `git fetch` each time.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

const flush = async (rounds = 8) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/* ───────── rpRead: revision cache order and cancellation ───────── */

test('F16 rpRead: an older response never rolls back the revision cache a newer read already wrote', async () => {
  const sent = []
  const requests = []
  const rpc = (endpoint, args) => {
    sent.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    const next = deferred()
    requests.push(next)
    return next.promise
  }
  const client = loadClient(['rpRead', 'rpReads'], { rpc })
  const oldContent = { chains: [{ chainId: 'A', title: 'old' }], inbox: [] }
  const newContent = { chains: [{ chainId: 'A', title: 'new' }, { chainId: 'B', title: 'second' }], inbox: [] }

  const first = client.rpRead('relay/listChains')
  requests[0].resolve({ ok: true, value: { ...oldContent, revision: 'r1' } })
  const firstAnswer = await first
  assert.equal(firstAnswer.revision, 'r1')

  // Two reads start: slow (ticket 2) then fast (ticket 3). The fast one answers first.
  const slow = client.rpRead('relay/listChains')
  const fast = client.rpRead('relay/listChains', {}, { share: false })
  assert.equal(sent.length, 3)
  assert.equal(sent[1].args.since, 'r1')
  assert.equal(sent[2].args.since, 'r1')
  requests[2].resolve({ ok: true, value: { ...newContent, revision: 'r2' } })
  const fastAnswer = await fast
  assert.equal(fastAnswer.revision, 'r2')

  // The slow one comes back late with the stale revision r1.
  requests[1].resolve({ ok: true, value: { ...oldContent, revision: 'r1' } })
  const slowAnswer = await slow
  assert.equal(slowAnswer, fastAnswer, 'the stale caller is answered with the newer cached answer')
  assert.equal(client.rpReads.revisions.get('relay/listChains {}').revision, 'r2', 'the cache keeps the newer revision')

  // The next read sends the newer revision and gets the very object back when the Host says unchanged.
  const third = client.rpRead('relay/listChains')
  assert.equal(sent[3].args.since, 'r2', 'the stale response did not roll back the revision sent next')
  requests[3].resolve({ ok: true, value: { unchanged: true, revision: 'r2' } })
  assert.equal(await third, fastAnswer)
})

test('F16 rpRead: an unchanged answer confirms the ticket of the cache without replacing its value', async () => {
  const sent = []
  const requests = []
  const rpc = (endpoint, args) => {
    sent.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    const next = deferred()
    requests.push(next)
    return next.promise
  }
  const client = loadClient(['rpRead', 'rpReads'], { rpc })
  const first = client.rpRead('relay/listChains')
  requests[0].resolve({ ok: true, value: { chains: [{ chainId: 'A' }], inbox: [], revision: 'r1' } })
  const firstAnswer = await first

  // ticket 2 starts, then ticket 3 asks again and gets "unchanged" for r1.
  const older = client.rpRead('relay/listChains')
  const confirming = client.rpRead('relay/listChains', {}, { share: false })
  requests[2].resolve({ ok: true, value: { unchanged: true, revision: 'r1' } })
  assert.equal(await confirming, firstAnswer)
  // The older response with an even older revision must not overwrite the confirmed r1
  requests[1].resolve({ ok: true, value: { chains: [{ chainId: 'Z' }], inbox: [], revision: 'r0' } })
  const answer = await older
  assert.equal(answer, firstAnswer)
  assert.equal(client.rpReads.revisions.get('relay/listChains {}').revision, 'r1')
  assert.equal(sent.length, 3)
})

test('F16 rpRead: an older full answer that already moved the cache is not overwritten by a later stale unchanged answer', async () => {
  const requests = []
  const rpc = (endpoint, args) => {
    const next = deferred()
    requests.push({ args: JSON.parse(JSON.stringify(args ?? {})), ...next })
    return next.promise
  }
  const client = loadClient(['rpRead', 'rpReads'], { rpc })
  const initial = client.rpRead('relay/listChains')
  requests[0].resolve({ ok: true, value: { chains: [{ chainId: 'A', title: 'r0' }], inbox: [], revision: 'r0' } })
  await initial
  const older = client.rpRead('relay/listChains')
  const newer = client.rpRead('relay/listChains', {}, { share: false })
  assert.equal(requests[1].args.since, 'r0')
  assert.equal(requests[2].args.since, 'r0')
  // The older-ticket read gets a changed full answer first and moves the cache to r1.
  const fresh = { chains: [{ chainId: 'A', title: 'r1' }], inbox: [], revision: 'r1' }
  requests[1].resolve({ ok: true, value: fresh })
  assert.equal(await older, fresh)
  // The newer-ticket read answers "unchanged" for the old revision r0, computed before the change.
  requests[2].resolve({ ok: true, value: { unchanged: true, revision: 'r0' } })
  const late = await newer
  assert.equal(late, fresh, 'the stale confirmation returns the newer cached answer, not the old snapshot')
  assert.equal(client.rpReads.revisions.get('relay/listChains {}').revision, 'r1')
  assert.equal(client.rpReads.written.get('relay/listChains {}'), 2, 'the stale confirmation did not advance the written ticket')
  // A later read still starts from the newer revision.
  const next = client.rpRead('relay/listChains')
  assert.equal(requests[3].args.since, 'r1')
  requests[3].resolve({ ok: true, value: { ...fresh, revision: 'r1' } })
  assert.equal((await next).revision, 'r1')
})

test('F16 rpRead: a non-shared read aborts with AbortError, writes no cache and leaves no inflight entry', async () => {
  const sent = []
  const requests = []
  const rpc = (endpoint, args) => {
    sent.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    const next = deferred()
    requests.push(next)
    return next.promise
  }
  const client = loadClient(['rpRead', 'rpReads'], { rpc })

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(client.rpRead('relay/listChains', {}, { share: false, signal: preAborted.signal }), error => error.name === 'AbortError')
  assert.equal(sent.length, 0, 'a read cancelled before it starts sends nothing')

  const controller = new AbortController()
  const pending = client.rpRead('relay/listChains', {}, { share: false, signal: controller.signal })
  assert.equal(sent.length, 1)
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.equal(client.rpReads.inflight.has('relay/listChains {}'), false, 'the aborted read leaves the shared slot free')

  // The late answer of the aborted request is ignored.
  requests[0].resolve({ ok: true, value: { chains: [{ chainId: 'OLD' }], inbox: [], revision: 'r-old' } })
  await flush(2)
  assert.equal(client.rpReads.revisions.has('relay/listChains {}'), false, 'an aborted read never writes the revision cache')

  const fresh = client.rpRead('relay/listChains')
  assert.equal(sent.length, 2, 'a later shared read starts a new request')
  requests[1].resolve({ ok: true, value: { chains: [{ chainId: 'NEW' }], inbox: [], revision: 'r-new' } })
  assert.equal((await fresh).revision, 'r-new')
})

/* ───────── RelayPage: out-of-order refresh and poll cost ───────── */

function fakeReact() {
  const stores = new Map()
  let store
  let cursor = 0
  let effects = []
  const changes = { dirtyWrites: 0 }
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
      return [own.cells[at].value, (next) => {
        const previous = own.cells[at].value
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(previous, value)) return
        own.cells[at].value = value
        own.dirty = true
        changes.dirtyWrites += 1
      }]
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
  const render = (component, props) => {
    store = storeFor(component)
    cursor = 0
    effects = []
    store.dirty = false
    const tree = component(props)
    for (const effect of effects) effect()
    return tree
  }
  react.settle = async (component, props = {}) => {
    let tree = render(component, props)
    for (let idle = 0, round = 0; idle < 4 && round < 60; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (storeFor(component).dirty) { tree = render(component, props); idle = 0 } else idle += 1
    }
    return tree
  }
  react.changes = changes
  return react
}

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
  return nodesOf(node).flatMap(item => [...(item.children ?? []), item.props?.children].flat()).filter(part => typeof part === 'string' || typeof part === 'number').join(' ')
}
const hasClass = (node, cls) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)
const byClass = (tree, cls) => nodesOf(tree).filter(node => hasClass(node, cls))

const chainRecord = (id, title, extra = {}) => ({
  chainId: id, title, objective: 'ship it', cwd: `D:/${id}`, status: 'active', mode: 'cluster',
  featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
  currentSessionId: `head-${id}`, sessions: 1, updatedAt: '2026-12-24T00:00:00.000Z', ...extra,
})
const detailOf = (record, extra = {}) => ({
  chain: record,
  head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
  features: [
    { id: 'F1', title: 'one', passes: true, coverage: 'full', verify: 'npm test', acceptance: ['works'] },
    { id: 'F2', title: 'two', passes: false, coverage: 'full', verify: 'npm test', acceptance: ['works'], assignedSessionId: `worker-${record.chainId}` },
  ],
  commands: [],
  sessions: [{ sessionId: `head-${record.chainId}`, role: 'initializer', loaded: true, running: false, pressureRatio: 0.1, peakRatio: 0.1 }],
  handoff: null,
  ...extra,
})

function bootPanel(host) {
  const react = fakeReact()
  let tick = null
  const { RelayPage, panelCache } = loadClient(['RelayPage', 'get panelCache() { return panelCache }'], {
    rpc: (endpoint, args) => host.rpc(endpoint, args),
    react,
    lookup: () => undefined,
    globals: {
      AbortController,
      setInterval: (fn) => { tick = fn; return 1 },
      clearInterval: () => undefined,
    },
  })
  return { react, panelCache, tick: () => { assert.ok(tick, 'the panel registered its poll timer'); tick() }, tree: () => react.settle(RelayPage, {}) }
}

function makeHost({ chains, details, deleted = [] }) {
  const host = { chains, details, deleted, listDeletedCalls: 0, listChainsCalls: 0, calls: [], holdDetail: null, heldDetail: [] }
  const revisionOf = value => JSON.stringify(value)
  const answerRevisioned = (value, args) => {
    const revision = revisionOf(value)
    if (args?.since === revision) return Promise.resolve({ ok: true, value: { unchanged: true, revision } })
    return Promise.resolve({ ok: true, value: { ...value, revision } })
  }
  host.rpc = (endpoint, args = {}) => {
    host.calls.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    if (endpoint === 'relay/listChains') {
      host.listChainsCalls += 1
      return answerRevisioned({ chains: host.chains, inbox: [] }, args)
    }
    if (endpoint === 'relay/chainDetail') {
      if (host.holdDetail === args.chainId) {
        return new Promise(resolve => { host.heldDetail.push(() => resolve({ ok: true, value: { ...host.heldDetailValue, revision: revisionOf(host.heldDetailValue) } })) })
      }
      return answerRevisioned(host.details[args.chainId], args)
    }
    if (endpoint === 'relay/listDeleted') {
      host.listDeletedCalls += 1
      return Promise.resolve({ ok: true, value: { chains: host.deleted } })
    }
    if (endpoint === 'relay/checkUpdate') return Promise.resolve({ ok: true, value: { available: false, currentVersion: '1.17.5' } })
    if (endpoint === 'relay/getConfig') return Promise.resolve({ ok: true, value: { config: {} } })
    return Promise.resolve({ ok: true, value: { ok: true } })
  }
  return host
}

test('F16 RelayPage: a slow old poll answer neither rolls back the new list/detail/selection nor overwrites panelCache', async () => {
  const a1 = chainRecord('A', 'Task A')
  const b1 = chainRecord('B', 'Task B')
  const detailA1 = detailOf(a1)
  const detailA2 = detailOf(a1, { features: [{ id: 'F1', title: 'one updated', passes: true, coverage: 'full', verify: 'npm test', acceptance: ['works'] }] })
  const detailB = detailOf(b1)
  const host = makeHost({ chains: [a1], details: { A: detailA1 } })
  const app = bootPanel(host)
  let tree = await app.tree()
  assert.ok(textOf(tree).includes('Task A'), 'the first load renders chain A')
  assert.equal(host.listDeletedCalls, 1, 'the first load reads the trash once')
  assert.equal(host.details.A !== undefined, true)

  // A poll starts on the old snapshot and is held on chain A's detail request.
  host.holdDetail = 'A'
  host.heldDetailValue = detailA1
  app.tick()
  for (let index = 0; index < 12 && host.heldDetail.length === 0; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.heldDetail.length, 1, 'the poll is waiting for chain A detail')

  // Meanwhile the Host moves on: chain B appears and chain A's detail changes.
  host.chains = [a1, b1]
  host.details = { A: detailA2, B: detailB }
  host.holdDetail = null

  // The person presses the manual refresh (a non-shared refresh): it sees the new snapshot.
  tree = await app.tree()
  const refresh = byClass(tree, 'rp-rail-refresh')[0]
  assert.ok(refresh, 'the rail has a refresh button')
  refresh.props.onClick()
  await flush(12)
  tree = await app.tree()
  assert.equal(byClass(tree, 'rp-chain-item').length, 2, 'the manual refresh lists both chains')
  assert.ok(textOf(tree).includes('Task B'), 'chain B is on the page')

  // The person selects chain B; its page opens and a non-shared refresh runs for it.
  const rowB = byClass(tree, 'rp-chain-item').find(node => textOf(node).includes('Task B'))
  assert.ok(rowB, 'chain B is in the rail')
  rowB.props.onClick()
  await flush(12)
  tree = await app.tree()
  assert.equal(app.panelCache.selectedId, 'B', 'chain B is selected')
  assert.ok(byClass(tree, 'rp-chain-item').filter(node => hasClass(node, 'rp-active')).some(node => textOf(node).includes('Task B')), 'the active rail row is chain B')
  assert.ok(byClass(tree, 'rp-ws-title').some(node => textOf(node).includes('Task B')), 'the workspace shows chain B')

  // The old poll answer finally arrives with chain A only and the old detail.
  host.heldDetail.shift()()
  await flush(12)
  tree = await app.tree()
  assert.equal(app.panelCache.chains.length, 2, 'panelCache still carries the newer list')
  assert.equal(app.panelCache.selectedId, 'B', 'the selection is not rolled back')
  assert.equal(app.panelCache.details.A?.features?.[0]?.title, 'one updated', 'the stale poll does not roll chain A detail back to the older snapshot')
  assert.ok(app.panelCache.details.B, 'the selected chain detail stays in panelCache')
  assert.equal(byClass(tree, 'rp-chain-item').length, 2, 'the stale poll did not drop chain B from the rail')
  assert.ok(byClass(tree, 'rp-chain-item').filter(node => hasClass(node, 'rp-active')).some(node => textOf(node).includes('Task B')), 'chain B stays selected')
  assert.ok(byClass(tree, 'rp-ws-title').some(node => textOf(node).includes('Task B')), 'the workspace stays on chain B')
})

test('F16 RelayPage: unchanged 5 s polls do not request listDeleted again, do not replace state or re-render', async () => {
  const a = chainRecord('A', 'Task A')
  const host = makeHost({ chains: [a], details: { A: detailOf(a) } })
  const app = bootPanel(host)
  let tree = await app.tree()
  assert.ok(textOf(tree).includes('Task A'))
  assert.equal(host.listDeletedCalls, 1, 'first load reads listDeleted once')
  assert.equal(host.listChainsCalls, 1)
  const deletedArray = app.panelCache.deleted
  const chainsArray = app.panelCache.chains

  const writesBefore = app.react.changes.dirtyWrites
  for (let poll = 1; poll <= 3; poll += 1) {
    app.tick()
    await flush(8)
    assert.equal(host.listChainsCalls, 1 + poll, 'the poll still asks listChains with its revision')
    assert.equal(host.listDeletedCalls, 1, 'an ordinary poll does not request listDeleted')
  }
  assert.equal(app.react.changes.dirtyWrites, writesBefore, 'an unchanged poll writes no changed state: no full re-render every 5 s')
  assert.equal(app.panelCache.deleted, deletedArray, 'the deleted array keeps its reference')
  assert.equal(app.panelCache.chains, chainsArray, 'the chains array keeps its reference')

  // Manual refresh is on demand: it reads listDeleted again, and an equal deleted list keeps the same array.
  tree = await app.tree()
  byClass(tree, 'rp-rail-refresh')[0].props.onClick()
  await flush(12)
  assert.equal(host.listDeletedCalls, 2, 'a manual refresh reads listDeleted on demand')
  assert.equal(app.panelCache.deleted, deletedArray, 'the same deleted list keeps its array reference')
})

test('DSH #6 M4 RelayPage: answers slower than the 5 s poll still reach the page', async () => {
  const a = chainRecord('A', 'Task A')
  const host = makeHost({ chains: [a], details: { A: detailOf(a) } })
  const app = bootPanel(host)
  await app.tree()
  // Every poll starts before the one before it has its answer.
  const held = []
  const answer = host.rpc
  const late = new Set(['relay/chainDetail'])
  host.rpc = (endpoint, args) => (late.has(endpoint) ? new Promise(resolve => { held.push(() => resolve(answer(endpoint, args))) }) : answer(endpoint, args))
  host.chains = [chainRecord('A', 'Renamed')]
  host.details = { A: detailOf(host.chains[0]) }
  app.tick()
  await flush(8)
  // The next poll is still at the list when the first one's detail comes, and so on for every poll after it.
  late.add('relay/listChains')
  app.tick()
  await flush(8)
  held.shift()()
  await flush(8)
  assert.ok(textOf(await app.tree()).includes('Renamed'), 'the page moved on')

  late.delete('relay/listChains')
  // Two refreshes by hand in a row: the first is given up, and the poll that shared its read says nothing of it.
  for (const go of held.splice(0)) go()
  await flush(8)
  const button = byClass(await app.tree(), 'rp-rail-refresh')[0]
  button.props.onClick()
  await flush(8)
  app.tick()
  await flush(8)
  button.props.onClick()
  await flush(8)
  assert.doesNotMatch(textOf(await app.tree()), /cancelled/)
  for (const go of held.splice(0)) go()
  await flush(8)
})

test('DSH #6 L12 RelayPage: the trash count follows a delete whose refresh a poll overtook, and a first read that failed', async () => {
  const a = chainRecord('A', 'Task A')
  const host = makeHost({ chains: [a], details: { A: detailOf(a) } })
  const app = bootPanel(host)
  const answer = host.rpc
  let refuse = true
  let hold = false
  const held = []
  host.rpc = (endpoint, args) => {
    if (endpoint !== 'relay/listDeleted') return answer(endpoint, args)
    if (refuse) return Promise.reject(new Error('not now'))
    if (hold) { hold = false; return new Promise(resolve => { held.push(() => resolve(answer(endpoint, args))) }) }
    return answer(endpoint, args)
  }
  await app.tree()
  refuse = false
  host.deleted = [{ chainId: 'X', title: 'X', deletedAt: '2026-12-24T00:00:00.000Z' }]
  app.tick()
  await flush(12)
  assert.equal(app.panelCache.deleted?.length, 1, 'a failed first read is tried again')
  // A poll starts before the refresh that asked for the list is over.
  host.deleted = [...host.deleted, { chainId: 'Y', title: 'Y', deletedAt: '2026-12-24T00:00:01.000Z' }]
  hold = true
  byClass(await app.tree(), 'rp-rail-refresh')[0].props.onClick()
  await flush(8)
  app.tick()
  await flush(12)
  held.shift()()
  await flush(12)
  assert.equal(app.panelCache.deleted.length, 2)
  const reads = host.listDeletedCalls
  app.tick()
  await flush(12)
  assert.equal(host.listDeletedCalls, reads, 'read once, not at every poll')
})

/* ───────── attention watch, memos, poller listener ───────── */

test('F16 attention: unchanged polls publish nothing, a content change publishes once', async () => {
  const chainA = { chainId: 'A' }
  const chainB = { chainId: 'B' }
  const answer1 = { chains: [chainA], inbox: [], revision: 'r1' }
  const sent = []
  let call = 0
  const rpc = (endpoint, args) => {
    call += 1
    sent.push(JSON.parse(JSON.stringify(args ?? {})))
    if (call === 1) return Promise.resolve({ ok: true, value: answer1 })
    if (call === 2) return Promise.resolve({ ok: true, value: { unchanged: true, revision: 'r1' } })
    if (call === 3) return Promise.resolve({ ok: true, value: { chains: [chainA], inbox: [], revision: 'r2' } })
    return Promise.resolve({ ok: true, value: { chains: [chainA, chainB], inbox: [], revision: 'r3' } })
  }
  const client = loadClient(['subscribeAttentionChains', 'refreshAttentionChains', 'attentionWatch'], { rpc })
  const heard = []
  const stop = client.subscribeAttentionChains((chains, inbox) => heard.push({ chains, inbox }))
  try {
    await flush(4)
    assert.equal(heard.length, 2, 'the immediate value and the first fetched answer are published')
    assert.equal(client.attentionWatch.chains, answer1.chains)
    assert.equal(sent[0].since, undefined)

    await client.refreshAttentionChains()
    assert.deepEqual(sent[1], { since: 'r1' }, 'the revision goes back')
    assert.equal(heard.length, 2, 'an unchanged answer publishes nothing')

    // A fresh answer with shallow-equal content (new array, same items) publishes nothing either.
    await client.refreshAttentionChains()
    assert.deepEqual(sent[2], { since: 'r1' })
    assert.equal(heard.length, 2, 'shallow-equal content does not wake listeners')
    assert.equal(client.attentionWatch.chains, answer1.chains, 'the old array reference is kept')

    // New content publishes once.
    await client.refreshAttentionChains()
    assert.equal(heard.length, 3, 'changed content publishes')
    assert.equal(client.attentionWatch.chains.length, 2)
  } finally {
    stop()
  }
  await flush(2)
  assert.equal(client.attentionWatch.listeners.size, 0)
  assert.equal(client.attentionWatch.stopPoll, null)
})

test('F16 rpBuildItems and statusOf memoize over their inputs', () => {
  const client = loadClient(['rpBuildItems', 'rpChainStatus', 'rpCachedStatus', 'rpItemsOfChain'])
  const chain = { chainId: 'A', title: 'a', cwd: 'D:/a', status: 'active', featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 's1', sessionsDetail: [] }
  const chains = [chain]
  const details = {}
  const decisions = []
  const inbox = []
  const first = client.rpBuildItems(chains, details, decisions, inbox)
  assert.ok(Array.isArray(first))
  assert.equal(client.rpBuildItems(chains, details, decisions, inbox), first, 'same inputs return the same array')
  assert.notEqual(client.rpBuildItems(chains, {}, decisions, inbox), first, 'a new details object recomputes')
  assert.notEqual(client.rpBuildItems(chains, details, [], inbox), first, 'a new decisions array recomputes')

  const items = []
  const status = client.rpCachedStatus(chain, null, items)
  assert.equal(client.rpCachedStatus(chain, null, items), status, 'same inputs return the same status object')
  assert.deepEqual(status, client.rpChainStatus(chain, null, items))
  assert.notEqual(client.rpCachedStatus(chain, {}, items), status, 'a new detail recomputes')
  assert.notEqual(client.rpCachedStatus(chain, null, []), status, 'new chain items recompute')

  const listed = [{ chainId: 'A', id: 'one' }, { chainId: 'B', id: 'two' }]
  const a1 = client.rpItemsOfChain(listed, 'A')
  assert.equal(client.rpItemsOfChain(listed, 'A'), a1, 'the per-chain filter is cached per inbox array')
  assert.deepEqual(a1.map(item => item.id), ['one'])
  const a2 = client.rpItemsOfChain([...listed], 'A')
  assert.notEqual(a2, a1)
  assert.deepEqual(a2.map(item => item.id), ['one'])
})

test('F16 rpSubscribe removes its visibilitychange listener on last unsubscribe and on unload', () => {
  const listeners = []
  const intervals = new Map()
  let ids = 0
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, listener) => { if (type === 'visibilitychange') listeners.push(listener) },
    removeEventListener: (type, listener) => { if (type === 'visibilitychange') { const at = listeners.indexOf(listener); if (at >= 0) listeners.splice(at, 1) } },
  }
  const { rpSubscribe, rpPollDetach } = loadClient(['rpSubscribe', 'rpPollDetach'], {
    globals: {
      document,
      setInterval: (fn) => { ids += 1; intervals.set(ids, fn); return ids },
      clearInterval: (id) => { intervals.delete(id) },
    },
  })
  const stopA = rpSubscribe(() => {})
  const stopB = rpSubscribe(() => {})
  assert.equal(listeners.length, 1, 'one shared listener for both jobs')
  assert.equal(intervals.size, 1)
  stopA()
  assert.equal(listeners.length, 1, 'the listener stays while another job remains')
  assert.equal(intervals.size, 1)
  stopB()
  assert.equal(listeners.length, 0, 'the last unsubscribe removes the visibilitychange listener')
  assert.equal(intervals.size, 0)

  const stopC = rpSubscribe(() => {})
  const stopD = rpSubscribe(() => {})
  assert.equal(listeners.length, 1)
  rpPollDetach(true) // what the plugin's effect cleanup does on unload
  assert.equal(listeners.length, 0, 'unload removes the listener even with jobs still subscribed')
  assert.equal(intervals.size, 0)
  stopC()
  stopD()
  assert.equal(listeners.length, 0)

  const stopE = rpSubscribe(() => {})
  assert.equal(listeners.length, 1, 'subscribing after an unload attaches again')
  stopE()
  assert.equal(listeners.length, 0)
})

/* ───────── timers on copy buttons and the update check cache ───────── */

function hookReact() {
  const stores = new Map()
  let current = null
  let cursor = 0
  let queued = []
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      const own = current
      if (own.cells[index] === undefined) own.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[index].value, (next) => { own.cells[index].value = typeof next === 'function' ? next(own.cells[index].value) : next }]
    },
    useRef(initial) {
      const index = cursor++
      const own = current
      if (own.cells[index] === undefined) own.cells[index] = { value: { current: initial } }
      return own.cells[index].value
    },
    useCallback(fn) { cursor++; return fn },
    useMemo(make) { cursor++; return make() },
    useEffect(fn, deps) {
      const index = cursor++
      const own = current
      const previous = own.cells[index]
      const next = Array.isArray(deps) ? deps : null
      const changed = previous === undefined || previous.deps === null || next === null || previous.deps.length !== next.length || previous.deps.some((value, at) => value !== next[at])
      own.cells[index] = { deps: next }
      if (changed) queued.push(fn)
    },
  }
  const mount = (component, props = {}) => {
    if (!stores.has(component)) stores.set(component, { cells: [], cleanups: [] })
    current = stores.get(component)
    cursor = 0
    queued = []
    const tree = component(props)
    for (const effect of queued) {
      const cleanup = effect()
      if (typeof cleanup === 'function') current.cleanups.push(cleanup)
    }
    return tree
  }
  const unmount = (component) => {
    const store = stores.get(component)
    if (store === undefined) return
    for (const cleanup of store.cleanups.splice(0)) cleanup()
  }
  return { react, mount, unmount }
}

test('F16 CopyButton and RpCopyPath clear their reset timer when unmounted', async () => {
  let nextTimer = 0
  const timers = new Map()
  const cleared = []
  const setTimeoutFake = (fn, ms) => { nextTimer += 1; timers.set(nextTimer, { fn, ms }); return nextTimer }
  const clearTimeoutFake = (id) => { if (timers.delete(id)) cleared.push(id) }
  const hooks = hookReact()
  const { CopyButton, RpCopyPath } = loadClient(['CopyButton', 'RpCopyPath'], {
    react: hooks.react,
    lookup: () => undefined,
    globals: { setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, navigator: { clipboard: { writeText: () => Promise.resolve() } } },
  })

  const copyTree = hooks.mount(CopyButton, { text: 'D:/a', children: 'copy' })
  copyTree.props.onClick()
  await flush(2)
  assert.equal(timers.size, 1, 'CopyButton schedules its reset timer after copying')
  const copyTimer = [...timers.keys()][0]
  hooks.unmount(CopyButton)
  assert.equal(timers.size, 0, 'unmounting CopyButton clears the pending reset timer')
  assert.deepEqual(cleared, [copyTimer])

  const pathTree = hooks.mount(RpCopyPath, { text: 'D:/a/.relay' })
  pathTree.props.onClick()
  await flush(2)
  assert.equal(timers.size, 1, 'RpCopyPath schedules its reset timer after copying')
  const pathTimer = [...timers.keys()][0]
  hooks.unmount(RpCopyPath)
  assert.equal(timers.size, 0, 'unmounting RpCopyPath clears the pending reset timer')
  assert.deepEqual(cleared, [copyTimer, pathTimer])
})

test('F16 relay/checkUpdate is cached per session: one request in flight, 15 min TTL, explicit force bypasses', async () => {
  const calls = { checkUpdate: 0 }
  let resolveNext = null
  const rpc = (endpoint) => {
    if (endpoint === 'relay/checkUpdate') {
      calls.checkUpdate += 1
      return new Promise(resolve => { resolveNext = () => resolve({ ok: true, value: { available: false, currentVersion: '1.17.5' } }) })
    }
    return Promise.resolve({ ok: true, value: {} })
  }
  const hooks = hookReact()
  const { rpCheckUpdate, updateCheck } = loadClient(['rpCheckUpdate', 'get updateCheck() { return updateCheck }'], { rpc, react: hooks.react, globals: { setTimeout, clearTimeout } })

  const first = rpCheckUpdate()
  const shared = rpCheckUpdate()
  assert.equal(calls.checkUpdate, 1, 'two mounts at once share one request')
  resolveNext()
  const [answer, same] = await Promise.all([first, shared])
  assert.equal(answer, same)
  assert.equal(answer.currentVersion, '1.17.5')
  assert.equal(updateCheck.value, answer)

  const cached = rpCheckUpdate()
  resolveNext = null
  assert.equal(await cached, answer)
  assert.equal(calls.checkUpdate, 1, 'a later mount within the TTL uses the cached answer')
  assert.equal(resolveNext, null, 'no rpc was made for the cached answer')

  updateCheck.at -= 16 * 60 * 1000
  const expired = rpCheckUpdate()
  assert.equal(calls.checkUpdate, 2, 'after the TTL the answer is fetched again')
  resolveNext()
  await expired

  const forced = rpCheckUpdate({ force: true })
  assert.equal(calls.checkUpdate, 3, 'force asks the Host again')
  resolveNext()
  await forced
})

test('F16 mounting the panel hook and the settings card again reuses one checkUpdate per session', async () => {
  let mounts = 0
  const rpc = (endpoint) => {
    if (endpoint === 'relay/checkUpdate') { mounts += 1; return Promise.resolve({ ok: true, value: { available: false, currentVersion: '1.17.5' } }) }
    return Promise.resolve({ ok: true, value: {} })
  }
  const hooks = hookReact()
  const client = loadClient(['usePluginUpdate'], { rpc, react: hooks.react, globals: { setTimeout, clearTimeout } })
  const PanelMount = () => client.usePluginUpdate(true)
  const SettingsMount = () => client.usePluginUpdate(true)
  const DetailMount = () => client.usePluginUpdate(true)
  hooks.mount(PanelMount, {})
  await flush(3)
  hooks.unmount(PanelMount)
  hooks.mount(SettingsMount, {})
  hooks.unmount(SettingsMount)
  hooks.mount(DetailMount, {})
  await flush(3)
  assert.equal(mounts, 1, 'three mounts of the panel/settings hooks run one check only')
})
