// F24: the attention items memo is hit by the sidebar badge and the bubble (no details) without evicting the page's
// detailed entry, and its answers stay stable across alternating callers.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

test('F24 attentionStateOf without details hits the memo and does not evict the page details memo', () => {
  const client = loadClient(['attentionStateOf', 'rpBuildItems'])
  const chains = [{ chainId: 'A', title: 'a', cwd: 'D:/a', status: 'active', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 's1', sessionsDetail: [] }]
  const decisions = []
  const inbox = []
  const details = { A: { chain: chains[0], features: [], sessions: [] } }

  const pageItems = client.rpBuildItems(chains, details, decisions, inbox)
  assert.ok(Array.isArray(pageItems))

  const badge1 = client.attentionStateOf(chains, decisions, inbox)
  const badge2 = client.attentionStateOf(chains, decisions, inbox)
  assert.equal(badge2.onPage, badge1.onPage, 'two no-details calls return the same memoized array')

  const pageAgain = client.rpBuildItems(chains, details, decisions, inbox)
  assert.equal(pageAgain, pageItems, 'the page entry with real details was not evicted by the badge/bubble calls')

  const bubble = client.attentionStateOf(chains, decisions, inbox)
  assert.equal(bubble.onPage, badge1.onPage, 'the bubble and badge still share the same no-details entry')
  assert.equal(client.rpBuildItems(chains, details, decisions, inbox), pageItems, 'page entry remains cached after another no-details call')
})

test('F24 a no-details call and a detailed call produce independent memos for their own inputs', () => {
  const client = loadClient(['attentionStateOf', 'rpBuildItems'])
  const chains = [{ chainId: 'B', title: 'b', cwd: 'D:/b', status: 'active', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 's1', sessionsDetail: [] }]
  const decisions = []
  const inbox = []
  const details = { B: { chain: chains[0], features: [], sessions: [] } }
  const one = client.attentionStateOf(chains, decisions, inbox).onPage
  const detailed = client.rpBuildItems(chains, details, decisions, inbox)
  assert.notEqual(one, detailed)
  // A changed input recomputes the corresponding memo only.
  const changedInbox = [{ key: 'x' }]
  const changedNoDetails = client.attentionStateOf(chains, decisions, changedInbox).onPage
  assert.notEqual(changedNoDetails, one)
  assert.equal(client.rpBuildItems(chains, details, decisions, inbox), detailed, 'detailed memo unaffected by a no-details input change')
})

test('F24 two real usePendingDecisions hook callers receive the same canonical snapshot and hit one RP_NO_DETAILS memo', () => {
  const states = new Map()
  let current = null
  let cursor = 0
  let queued = []
  const react = {
    useState(initial) {
      const own = current
      const at = cursor++
      if (!(at in own)) own[at] = initial
      return [own[at], next => { own[at] = next }]
    },
    useEffect(fn) {
      queued.push(fn)
    },
  }
  const client = loadClient(['usePendingDecisions', 'publishDecisions', 'pendingDecisions', 'attentionStateOf', 'rpBuildItems'], { react })
  const render = (name, component) => {
    if (!states.has(name)) states.set(name, [])
    current = states.get(name)
    cursor = 0
    queued = []
    const value = component()
    for (const fn of queued) fn()
    return value
  }
  const renderDeferred = (name, component) => {
    if (!states.has(name)) states.set(name, [])
    current = states.get(name)
    cursor = 0
    queued = []
    const value = component()
    const effects = [...queued]
    queued = []
    return { value, effects }
  }
  const badge = () => ({ named: 'badge', list: client.usePendingDecisions() })
  const bubble = () => ({ named: 'bubble', list: client.usePendingDecisions() })
  const badgeFirst = render('badge', badge)
  const bubbleFirst = render('bubble', bubble)
  assert.equal(bubbleFirst.list, badgeFirst.list, 'on first mount both hooks already share one canonical array')
  // Publish a changed decision list through the real publish path; both listeners receive that same new snapshot.
  client.pendingDecisions.set('approval:1', { key: 'approval:1', kind: 'approval' })
  client.publishDecisions()
  const badgeNext = render('badge', badge)
  const bubbleNext = render('bubble', bubble)
  assert.equal(badgeNext.list, bubbleNext.list, 'after a publish both hook callers hold the same snapshot reference')
  assert.notEqual(badgeNext.list, badgeFirst.list, 'a changed decision list is a new canonical snapshot')
  client.pendingDecisions.clear()
  client.publishDecisions()
  const badgeEmpty = render('badge', badge)
  const bubbleEmpty = render('bubble', bubble)
  assert.equal(bubbleEmpty.list, badgeEmpty.list)
  const chains = [{ chainId: 'A', title: 'a', cwd: 'D:/a', status: 'active', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 's1', sessionsDetail: [] }]
  const inbox = []
  const one = client.attentionStateOf(chains, badgeEmpty.list, inbox).onPage
  const two = client.attentionStateOf(chains, bubbleEmpty.list, inbox).onPage
  assert.equal(two, one, 'badge and bubble no-details calls hit the same memo entry')
  assert.equal(client.attentionStateOf(chains, badgeEmpty.list, inbox).onPage, one, 'alternating callers do not recompute the no-details entry')
  // A publish can land between a new caller's render (it read decisionsSnapshot) and its passive effect subscribing.
  // The subscribe-time catch-up must deliver that publish without a new array identity.
  const lateMount = renderDeferred('late', bubble)
  client.pendingDecisions.set('approval:2', { key: 'approval:2', kind: 'approval' })
  client.publishDecisions()
  for (const fn of lateMount.effects) fn()
  const lateAfter = render('late', bubble)
  const bubbleAfter = render('bubble', bubble)
  assert.equal(lateAfter.list, bubbleAfter.list, 'the late subscriber catches up to the same canonical snapshot')
  assert.ok(lateAfter.list.some(decision => decision.key === 'approval:2'), 'the publish that landed before subscribe is not missed')
})
