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
