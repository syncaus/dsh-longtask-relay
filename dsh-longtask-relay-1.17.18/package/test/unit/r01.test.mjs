// R01: reviewers asked for their verdict at the host's turn boundary, never let go while opening, opened on the standard
// preset and with the read-only policy from their first request. Each case is named after the review item it covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { relayMessage } from '../../lib/engine.js'

const texts = messages => messages.map(item => item.content.map(part => part.text).join('')).join('\n')
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r01-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}

/** A host with the plugin and a chain started by s1. */
async function chainHost(config = {}) {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, ...config } })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { store } = host.engine.findChain(started.chainId)
  return { host, drive, cwd, chainId: started.chainId, store }
}

const kinds = (host, chainId) => {
  const got = host.engine.audit(chainId, 500)
  return (Array.isArray(got) ? got : got.records ?? []).map(record => record.kind)
}
const entryOf = (store, chainId, id) => store.readChain(chainId).sessions.find(session => session.sessionId === id)

/** Add reviewer `id` to the chain (after `edit` shapes the record), then open it working on its prompt. */
function openReviewer(world, id, entry, edit = () => {}, preset) {
  const { host, store, chainId, cwd } = world
  store.update(chainId, (record) => {
    edit(record)
    record.sessions.push({ sessionId: id, role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null, ...entry })
  })
  host.engine.statusCache = null
  // Opened after it joined the chain, as the plugin opens its reviewers.
  const reviewer = host.open({ id, cwd, preset })
  reviewer.agent.followup(relayMessage('<relay_review>review it</relay_review>'))
  reviewer.step({ text: 'reading' })
  return reviewer
}

const finalReviewer = world => openReviewer(world, 'r1', {}, (record) => {
  record.status = 'reviewing'
  record.review = { sessionId: 'r1', round: 1, startedAt: new Date().toISOString() }
})

// ---- H13: the final reviewer ------------------------------------------------------------------------------------

test('H13: a final reviewer ending its turn without a verdict is asked once and takes another step of the same turn', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = finalReviewer(world)
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
  assert.match(texts(reviewer.step({ text: 'still reading' })), /relay_review_due/)
  assert.ok(kinds(world.host, world.chainId).includes('review.nudged'))
  assert.equal(world.store.readChain(world.chainId).status, 'reviewing', 'asking does not fail the review')
})

test('H13: asked and still silent, the final review fails at once (no 20-minute wait)', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = finalReviewer(world)
  await reviewer.endTurn()
  reviewer.step({ text: 'still nothing' })
  assert.deepEqual(await reviewer.endTurn(), { continued: false })
  const chain = world.store.readChain(world.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError, /asked once for its verdict/)
  assert.equal(kinds(world.host, world.chainId).filter(kind => kind === 'review.nudged').length, 1)
})

test('H13: review.nudged is recorded only when the host took the reminder', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = finalReviewer(world)
  reviewer.agent.steer = () => { throw new Error('the host refused the message') }
  await reviewer.endTurn()
  assert.equal(kinds(world.host, world.chainId).includes('review.nudged'), false, 'no review.nudged for a reminder that never went')
  assert.equal(entryOf(world.store, world.chainId, 'r1').verdictAskedAt, undefined)
  // The review is not left `reviewing` on nobody: it stops as one that did not run.
  assert.equal(world.store.readChain(world.chainId).pausedBy, 'review-failed')
})

test('H13: a reviewer that answered is not asked again', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = finalReviewer(world)
  world.store.update(world.chainId, (record) => { record.review.outcome = 'passed' })
  world.host.engine.statusCache = null
  assert.equal(world.host.engine.reviewerTurnStopping(reviewer.agent), false)
})

// ---- M13: feature and mapping reviewers -------------------------------------------------------------------------

test('M13: a feature reviewer ending without a verdict is asked once, then let go at once with its lane freed', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = openReviewer(world, 'fr1', { featureReview: 'F001' })
  let released = 0
  world.host.engine.featureReviewWaits.set('fr1', () => { released += 1 })
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
  assert.match(texts(reviewer.step({ text: 'more' })), /relay_review_due[\s\S]*F001/)
  assert.equal(released, 0)
  await reviewer.endTurn()
  assert.equal(released, 1, 'the wait for its verdict ends now, not after 20 minutes')
  assert.equal(typeof entryOf(world.store, world.chainId, 'fr1').retiredAt, 'string')
  assert.ok(kinds(world.host, world.chainId).includes('feature-review.no-verdict'))
})

test('M13: a mapping reviewer ending without a verdict is asked once; still silent, the round counts as not run (the list is not frozen unjudged)', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = openReviewer(world, 'm1', { mappingReview: 1 }, (record) => {
    record.mappingReview = { status: 'running', round: 1, sessionId: 'm1', at: new Date().toISOString() }
  })
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
  assert.match(texts(reviewer.step({ text: 'more' })), /relay_review_due/)
  await reviewer.endTurn()
  const chain = world.store.readChain(world.chainId)
  assert.equal(chain.mappingReview.status, 'unopened')
  assert.equal(typeof entryOf(world.store, world.chainId, 'm1').retiredAt, 'string')
  assert.notEqual(chain.frozen, true)
})

// ---- H12: the reviewer's preset and tools -----------------------------------------------------------------------

/** Open a reviewer through the plugin's own opener, as a separate session (the fake host has no subagents service). */
async function openThroughPlugin(world, asked = {}) {
  const { host, store, chainId, cwd } = world
  const chain = store.readChain(chainId)
  const opened = await host.engine.startReviewerSession({
    chain, store, head: host.ctx.agents.get('s1'), cwd, prompt: '<relay_review>review it</relay_review>', requestId: 'r01', label: 'review',
    register: (sessionId) => {
      store.update(chainId, (record) => {
        record.status = 'reviewing'
        record.review = { sessionId, round: 1, startedAt: new Date().toISOString() }
        record.sessions.push({ sessionId, role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
      })
      host.engine.remember(store.readChain(chainId), store)
      host.engine.members.set(sessionId, { chainId, truthDir: store.truthDir })
      host.engine.statusCache = null
    },
    unregister: () => {},
    ...asked,
  })
  return { opened }
}

test('H12: a reviewer opens on the standard preset even when the head runs on ptc', async (t) => {
  const world = await chainHost({ agentPreset: 'ptc' })
  t.after(() => world.host.dispose())
  const { opened } = await openThroughPlugin(world, { preset: 'ptc' })
  assert.equal(world.host.stored.get(opened.sessionId).header.preset, 'standard')
})

test('H12: on a reviewer the relay review tools work and file writes are refused; run_code is refused even under ptc', async (t) => {
  const world = await chainHost({ agentPreset: 'ptc' })
  t.after(() => world.host.dispose())
  const { opened } = await openThroughPlugin(world)
  const id = opened.sessionId
  world.host.drive(id).step({ text: 'reading' })
  assert.equal((await world.host.callTool(id, 'relay_status', {})).denied, undefined)
  assert.match((await world.host.callTool(id, 'write', { file_path: join(world.cwd, 'src', 'a.js'), content: 'x' })).denied ?? '', /not offered|reviewer_read_only/)
  // A reviewer session on ptc (one opened by an older version): run_code is never let through.
  openReviewer(world, 'p1', {}, () => {}, 'ptc')
  assert.match((await world.host.callTool('p1', 'run_code', { code: 'import("node:fs")' })).denied ?? '', /reviewer_read_only/)
})

test('H12: the read-only allowlist is read from the Set the host gives for restrictable tools', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  const reviewer = openReviewer(world, 'r2', {}, () => {})
  const tools = reviewer.tools
  // getAll lists nothing the reviewer may keep; only names(agent).restrictable (a Set) has relay_review.
  const getAll = tools.getAll
  tools.getAll = () => getAll().filter(tool => !tool.name.startsWith('relay_'))
  world.host.engine.applyWorkerPolicy(reviewer.agent)
  assert.equal(tools.admitted('relay_review'), true)
  assert.equal(tools.admitted('write'), false)
})

// ---- M12: a feature reviewer still opening --------------------------------------------------------------------

test('M12: a feature reviewer still opening is not let go as an orphan when the head reports progress', async (t) => {
  const world = await chainHost({ independentReview: true, featureReview: true })
  t.after(() => world.host.dispose())
  const { host, store, chainId, cwd } = world
  const truth = join(store.truthDir, chainId, 'features.json')
  const doc = store.readFeatures(chainId)
  writeFileSync(truth, JSON.stringify({ ...doc, features: [{ id: 'F001', title: 'one', priority: 1, passes: true, evidence: 'ran it', verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' }] }, null, 2))
  store.update(chainId, (record) => { record.status = 'active' })
  let swept
  host.engine.startReviewerSession = async ({ register }) => {
    await register('fr2')
    // The head checkpoints while the reviewer opens: the sweep for orphaned feature reviews runs.
    host.engine.syncWorkerGoals(store.readChain(chainId), store)
    swept = entryOf(store, chainId, 'fr2')
    host.open({ id: 'fr2', cwd })
    return { sessionId: 'fr2', native: false }
  }
  const running = host.engine.runFeatureReview(chainId, 'F001')
  for (let at = Date.now(); swept === undefined && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(swept, 'the reviewer registered before the sweep')
  assert.equal(swept?.retiredAt ?? null, null, 'the opening reviewer was let go as an orphan')
  assert.equal(kinds(host, chainId).includes('feature-review.orphaned'), false)
  host.engine.featureReviewWaits.get('fr2')?.()
  await running
})

// ---- L03: the first request of a separate-session reviewer ----------------------------------------------------

test('L03: a reviewer opened as a separate session has only the read-only and review tools from its first request', async (t) => {
  const world = await chainHost()
  t.after(() => world.host.dispose())
  let before
  const { opened } = await openThroughPlugin(world, {
    shouldPrompt: () => {
      const id = [...world.host.stored.keys()].at(-1)
      const tools = world.host.drive(id)?.tools
      before = { write: tools?.admitted('write'), bash: tools?.admitted('bash'), review: tools?.admitted('relay_review') }
      return true
    },
  })
  assert.ok(opened.sessionId)
  assert.deepEqual(before, { write: false, bash: false, review: true })
})

test('P63: a feature review queued before the head asked to finish, run once the chain is no longer active, is recorded as skipped, not dropped silently', async (t) => {
  const world = await chainHost({ featureReview: true, independentReview: true })
  t.after(() => world.host.dispose())
  const skipped = () => world.host.engine.audit(world.chainId, 500)
  const skips = () => (Array.isArray(skipped()) ? skipped() : skipped().records ?? []).filter(record => record.kind === 'feature-review.skipped')
  // Active: no skip is recorded (F404 is not in the list, so nothing opens either).
  world.store.update(world.chainId, (record) => { record.status = 'active' })
  await world.host.engine.runFeatureReview(world.chainId, 'F404')
  assert.equal(skips().length, 0)
  world.store.update(world.chainId, (record) => { record.status = 'reviewing' })
  await world.host.engine.runFeatureReview(world.chainId, 'F002')
  const [skip] = skips()
  assert.equal(skip?.detail?.id, 'F002', 'the audit names the feature whose review did not open')
  assert.match(skip.detail.reason, /chain-status reviewing/)
})
