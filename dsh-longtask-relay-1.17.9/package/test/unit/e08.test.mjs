// E08a (M03): the budget stop keeps what the user queued for a session (DSH's cancel clears the inbox unless told
// keepInbox); once the budget is raised and the blocker cleared, the next turn has it.
// E08a (M04): a planning chain and a final review stopped at the budget get a blocker that says why; the review stops
// (its reviewers too, idle or not) as review-failed, and running it again under the same cap is refused with the reason,
// before any reviewer opens.
// E08a (M05): a chain that is done is no longer billed, and its cap no longer stops the user's chat in its session.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, settle, texts, uncaught } from './relay-world.mjs'
import { estimatedChainCostNano, isDeepSeekOffPeak, unpricedCapIssue } from '../../lib/pricing.js'
import { relayUsageProjection } from '../../lib/projection.js'

/** Wait for the trial verify run the freeze started, then run s1 until idle. */
async function ready(world) {
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  await settle(3)
  await drain(world)
}

/** Run a session's turns until it is idle. */
async function drain(world, id = 's1') {
  const drive = world.host.drive(id)
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
  assert.equal(drive.agent.status, 'idle', `${id} is idle`)
}

async function until(check, what, ms = 30000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const audit = (world, kind) => world.store.readAudit(world.chainId, 1000).filter(record => record.kind === kind)

/** The host's tokenUsage projection grows by `tokens` for `id`, and the plugin reads it as index.js does at a turn's end. */
function spend(world, id, tokens) {
  world.meter.add(id, tokens)
  world.engine.noteUsage(id, { breakdown: world.meter.usage.get(id) })
}

/** Raise the token cap, as a human does in the panel settings. */
const raise = (world, maxChainTokens) => { world.engine.config = { ...world.engine.config, maxChainTokens } }

async function passAll(world) {
  for (const id of ['F001', 'F002']) {
    const result = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' }] })
    assert.notEqual(result.ok, false, JSON.stringify(result))
  }
}

test('M03: a message the user queued for a session survives the budget stop and reaches its next turn', async (t) => {
  const world = await chainWorld({ config: { maxChainTokens: 1000, cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  await ready(world)
  world.host.say('s1', 'go on')
  world.drive.step({ text: 'working' })
  world.host.say('s1', 'also check the README links')
  assert.equal(world.drive.agent.inbox.nextTurn.length, 1, 'the message waits for the next turn')
  spend(world, 's1', 5000)
  await settle(3)
  assert.equal(world.drive.agent.status, 'idle', 'the budget stopped the turn')
  assert.equal(audit(world, 'chain.budget-stopped').length, 1)
  assert.match(texts(world.drive.agent.inbox.nextTurn), /README links/, 'the queued message is still there')
  assert.match(world.chain().blocker?.action ?? '', /maxChainTokens/)
  raise(world, 1_000_000)
  world.engine.clearBlocker({ chainId: world.chainId })
  await settle(3)
  world.host.say('s1', 'budget raised')
  const seen = world.drive.step({ text: 'checking the links' })
  assert.match(texts(seen), /README links/, 'the next turn has the message the user queued')
})

test('M04: a planning chain at its budget gets a budget blocker that says why, and stays planning', async (t) => {
  const world = await chainWorld({ config: { maxChainTokens: 1000, cooldownMs: 0 }, cluster: true, frozen: false, idle: false })
  t.after(() => world.host.dispose())
  assert.equal(world.chain().status, 'planning')
  assert.notEqual(world.drive.agent.status, 'idle')
  spend(world, 's1', 5000)
  await settle(3)
  assert.equal(world.drive.agent.status, 'idle', 'the turn is stopped')
  const blocker = world.chain().blocker
  assert.equal(blocker?.kind, 'external', 'a blocker the panel and Feishu show')
  assert.equal(blocker.budget, true)
  assert.match(blocker.action, /maxChainTokens/)
  assert.match(blocker.action, /调整预算/)
  assert.equal(world.chain().status, 'planning', 'planning leaves only by launch or delete')
})

/** A chain whose final review runs: every feature passes and the head calls relay_finish. */
async function reviewing(config) {
  const world = await chainWorld({ config: { independentReview: true, cooldownMs: 0, ...config } })
  await ready(world)
  await passAll(world)
  void world.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  await until(() => typeof world.chain().review?.sessionId === 'string' && world.host.drive(world.chain().review.sessionId) !== undefined, 'a final reviewer')
  return world
}

test('M04: a reviewer whose turn reaches the cap is stopped for the budget, not asked for its verdict again (with H13)', async (t) => {
  const world = await reviewing({ maxChainTokens: 1_000_000 })
  t.after(() => world.host.dispose())
  const reviewer = world.chain().review.sessionId
  const drive = world.host.drive(reviewer)
  raise(world, (world.chain().tokens ?? 0) + 1000)
  drive.step({ text: 'reviewer: read the plan, the verdict comes next' })
  // The step's usage is only in the host's projection; nothing wrote it to the chain yet.
  world.meter.add(reviewer, 5000)
  const ended = await drive.endTurn()
  await settle(3)
  assert.equal(ended.continued, false, 'no further round is asked for')
  assert.ok(!world.engine.audit(world.chainId, 500).some(record => record.kind === 'review.nudged'), 'no review.nudged')
  const chain = world.chain()
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError ?? '', /maxChainTokens/, 'the reason is the budget, not a missing verdict')
  assert.equal(chain.blocker?.budget, true)
})

test('M04: the final review at its budget stops (a reviewer not yet in its first round too) with a budget blocker; running it again under the cap is refused first', async (t) => {
  const world = await reviewing({ maxChainTokens: 1_000_000 })
  t.after(() => world.host.dispose())
  const reviewer = world.chain().review.sessionId
  const drive = world.host.drive(reviewer)
  // The reviewer is registered and its prompt queued; its first round has not run.
  assert.equal(drive.turnActive, false)
  assert.equal(drive.agent.inbox.nextTurn.length, 1, 'its prompt waits')
  const used = world.chain().tokens ?? 0
  raise(world, used + 1000)
  spend(world, 's1', 5000)
  await settle(3)
  const chain = world.chain()
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'review-failed', 'the review waits for the panel to run it again')
  assert.match(chain.lastError ?? '', /maxChainTokens/, 'and says why')
  assert.equal(chain.blocker?.budget, true, 'a budget blocker')
  assert.match(chain.blocker.action, /maxChainTokens/)
  assert.ok(chain.sessions.find(entry => entry.sessionId === reviewer)?.retiredAt != null, 'the idle reviewer is let go: no next round')
  assert.equal(drive.agent.inbox.nextTurn.length, 0, 'nothing waits to start its next round')
  // Running it again under the same cap: refused, with the reason, and no reviewer opened.
  const sessions = chain.sessions.length
  await assert.rejects(world.engine.restartReview({ chainId: world.chainId }), /没有重新评审[\s\S]*maxChainTokens/)
  assert.equal(world.chain().sessions.length, sessions, 'no reviewer opened to be stopped again')
  assert.equal(world.chain().status, 'paused')
  // The budget raised: it runs again, and the budget blocker goes.
  raise(world, used + 1_000_000)
  await world.engine.restartReview({ chainId: world.chainId })
  await until(() => world.chain().status === 'reviewing' && world.chain().review?.sessionId !== reviewer && typeof world.chain().review?.sessionId === 'string', 'a new reviewer')
  assert.equal(world.chain().blocker ?? null, null, 'the budget blocker is cleared')
})

test('M05: a done chain is not billed, and its cap does not stop the user chatting in the same session', async (t) => {
  const world = await chainWorld({ config: { maxChainTokens: 1_000_000, cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  await ready(world)
  await passAll(world)
  await world.host.callTool('s1', 'relay_finish', { evidence: 'every feature passes' })
  await until(() => world.chain().status === 'done', 'the chain is done')
  await drain(world)
  const tokens = world.chain().tokens ?? 0
  raise(world, tokens + 1000)
  world.host.say('s1', 'thanks; what does check.js do?')
  world.drive.step({ text: 'it checks the thing' })
  spend(world, 's1', 5000)
  await settle(3)
  assert.notEqual(world.drive.agent.status, 'idle', 'the chat goes on')
  assert.equal(world.chain().tokens ?? 0, tokens, 'the chain is not billed after it is done')
  assert.equal(audit(world, 'chain.budget-stopped').length, 0)
  assert.equal(world.chain().blocker ?? null, null)
})

// E08b (P32): billing that cannot write (a tampered chain, a disk error) runs in microtasks and timers nobody waits for;
// DSH exits on an uncaught error there, so it only warns, and the usage is not lost: the next sample after the human
// resolves the tamper charges the growth (the plugin keeps the session's cumulative high-water mark).
test('P32: features.json edited by hand while the head works, then its turn ends: no uncaught error, and the usage counts once the tamper is resolved', async (t) => {
  const world = await chainWorld({ config: { cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  await ready(world)
  const before = world.chain().tokens ?? 0
  world.host.say('s1', 'go on')
  world.meter.add('s1', 700)
  world.drive.step({ text: 'working' })
  const path = join(world.dir, 'features.json')
  const doc = JSON.parse(readFileSync(path, 'utf8'))
  doc.features[0].title = 'retitled by hand'
  writeFileSync(path, JSON.stringify(doc, null, 2))
  const seen = await uncaught(async () => {
    world.meter.add('s1', 300)
    world.drive.step({ text: 'still working' })
    await world.drive.endTurn()
    await settle(3)
    world.engine.flushPendingUsage()
  })
  assert.deepEqual(seen.map(error => error.message), [], 'the host would have exited')
  assert.deepEqual(world.engine.guard.tamperOf(world.chainId)?.files, ['features.json'], 'the panel shows the tamper')
  world.engine.resolveTamper({ chainId: world.chainId, action: 'restore' })
  world.meter.add('s1', 10)
  world.engine.noteUsage('s1', { breakdown: world.meter.usage.get('s1') })
  assert.equal((world.chain().tokens ?? 0) - before, 1010, 'what the session used while the chain was locked is charged after')
})

// E08b (M09): a CNY cap with every rate at 0 never stops anything (every estimate is ¥0); saving it is refused with why.
test('M09: saving a CNY cap while all three rates are 0 is refused with the reason; a priced cap saves', async (t) => {
  let edited = null
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (entry, build) => { edited = build(entry) } }
  const world = await chainWorld({ services: { configEditor } })
  t.after(() => world.host.dispose())
  await assert.rejects(world.host.remote.saveConfig({ maxChainCostCny: 2 }), /maxChainCostCny[\s\S]*单价都是 0/)
  assert.equal(edited, null, 'nothing was written to the profile')
  const saved = await world.host.remote.saveConfig({ maxChainCostCny: 2, outputCnyPerMillion: 8 })
  assert.equal(saved.config.maxChainCostCny, 2)
  assert.equal(edited.maxChainCostCny, 2)
  assert.equal(unpricedCapIssue({ maxChainCostCny: 0 }), undefined, 'no cap, nothing to say')
})

test('M09: a profile edited by hand to an unpriced CNY cap warns when the plugin starts', async (t) => {
  const world = await chainWorld({ config: { maxChainCostCny: 2 } })
  t.after(() => world.host.dispose())
  assert.ok(world.host.warnings.some(line => /maxChainCostCny[\s\S]*单价都是 0/.test(line)), JSON.stringify(world.host.warnings))
})

// E08b (M10): a native subagent a chain session opens (DSH writes origin 'subagent' and parentSession into its header)
// is billed to that chain, and stops with it at the cap.
test('M10: a subagent the head opened is billed to the chain, and is cancelled with the head at the cap', async (t) => {
  const world = await chainWorld({ config: { maxChainTokens: 1_000_000, cooldownMs: 0 } })
  t.after(() => world.host.dispose())
  await ready(world)
  const before = world.chain().tokens ?? 0
  const sub = world.host.open({ id: 'sub1', cwd: world.cwd, origin: 'subagent', parentSession: 's1' })
  const grand = world.host.open({ id: 'sub2', cwd: world.cwd, origin: 'subagent', parentSession: 'sub1' })
  world.host.say('sub1', 'read the docs')
  sub.step({ text: 'reading' })
  world.meter.add('sub1', 4000)
  await sub.endTurn()
  await settle(3)
  assert.equal((world.chain().tokens ?? 0) - before, 4000, 'the subagent turn is on the chain')
  assert.equal(world.chain().tokenMarks?.sub1?.tokens, 4000)
  // At the cap: the head, its subagent and the subagent's own subagent all stop.
  raise(world, (world.chain().tokens ?? 0) + 1000)
  world.host.say('s1', 'go on')
  world.drive.step({ text: 'working' })
  world.host.say('sub1', 'more')
  sub.step({ text: 'more' })
  world.host.say('sub2', 'deeper')
  grand.step({ text: 'deeper' })
  world.meter.add('sub2', 5000)
  world.engine.noteUsage('sub2', { breakdown: world.meter.usage.get('sub2'), session: grand.agent.session })
  await settle(3)
  assert.deepEqual([world.drive, sub, grand].map(drive => drive.agent.status), ['idle', 'idle', 'idle'])
  assert.deepEqual(audit(world, 'chain.budget-stopped').at(-1)?.detail.sessions.toSorted(), ['s1', 'sub1', 'sub2'])
  assert.equal(world.chain().blocker?.budget, true)
})

test('M10: a subagent of a session outside every chain is not billed', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  await ready(world)
  const before = world.chain().tokens ?? 0
  world.host.open({ id: 'loose', cwd: world.cwd })
  const sub = world.host.open({ id: 'sub9', cwd: world.cwd, origin: 'subagent', parentSession: 'loose' })
  world.meter.add('sub9', 4000)
  world.engine.noteUsage('sub9', { breakdown: world.meter.usage.get('sub9'), session: sub.agent.session })
  assert.equal(world.chain().tokens ?? 0, before)
})

/** Beijing wall-clock time as epoch ms. */
const beijing = text => Date.parse(`${text}+08:00`)

/** Fold events through the plugin's relayUsage projection and return its wire view. */
function relayUsageView(events) {
  const projection = relayUsageProjection()
  let state = projection.init()
  for (const event of events) state = projection.apply(state, event)
  return projection.wire.view(state)
}

test('E08b: relayUsage projection state stays lossless JSON on every step and retry branch', () => {
  const projection = relayUsageProjection()
  const usage = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const events = [
    { type: 'step/start', time: beijing('2026-12-28T10:00:00'), data: { turn: 1, step: 1 } },
    { type: 'llm/retry', time: beijing('2026-12-28T10:00:01'), data: { turn: 1, step: 1, provider: 'deepseek-account' } },
    { type: 'llm/retry-started', time: beijing('2026-12-28T10:00:02'), data: { turn: 1, step: 1 } },
    { type: 'llm/retry-started', time: beijing('2026-12-28T10:00:03'), data: { turn: 1, step: 2 } },
    { type: 'assistant/message', time: beijing('2026-12-28T10:00:04'), data: { turn: 1, step: 2, usage: usage(10, 2), message: { source: { provider: 'deepseek-official' } } } },
    { type: 'assistant/attempt', time: beijing('2026-12-28T10:00:05'), data: { turn: 1, step: 2, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: usage(20, 3) } }] } },
    { type: 'step/start', time: beijing('2026-12-28T10:00:06'), data: { turn: 2, step: 1 } },
    { type: 'llm/retry-started', time: beijing('2026-12-28T10:00:07'), data: { turn: 2, step: 1 } },
  ]
  const assertLosslessJson = (value, path) => {
    if (value === undefined) assert.fail(`${path} is undefined; DSH snapshotJsonValue rejects it`)
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value), `${path} must be a finite number`)
      return
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return
    assert.equal(typeof value, 'object', `${path} must be plain JSON data`)
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertLosslessJson(item, `${path}[${index}]`))
      return
    }
    assert.equal(Object.getPrototypeOf(value), Object.prototype, `${path} must be a plain object`)
    for (const [key, item] of Object.entries(value)) assertLosslessJson(item, `${path}.${key}`)
  }
  let state = projection.init()
  assertLosslessJson(state, 'init')
  for (const event of events) {
    state = projection.apply(state, event)
    assertLosslessJson(state, `after ${event.type} ${event.data.turn}.${event.data.step}`)
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, `JSON round-trip after ${event.type}`)
  }
})

// E08b (L15): the summary request of a context compaction (DSH logs its usage on compaction/summary; tokenUsage
// folds only assistant settlements) is counted in tokens and cost.
test('L15: a compaction summary request is counted in the chain tokens and priced at its time and route', async (t) => {
  const usage = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const view = relayUsageView([
    { type: 'step/start', time: beijing('2026-12-28T10:00:00'), data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: beijing('2026-12-28T10:00:05'), data: { turn: 1, step: 1, usage: usage(1000, 100), message: { source: { provider: 'deepseek-official' } } } },
    { type: 'compaction/summary', time: beijing('2026-12-28T03:00:00'), data: { compactionId: 'c1', provider: 'deepseek-official', model: 'm', summary: [], usage: usage(20000, 2000) } },
  ])
  assert.deepEqual(view.full, { uncached: 1000, cached: 0, cacheWrite: 0, output: 100 })
  assert.deepEqual(view.offPeak, { uncached: 20000, cached: 0, cacheWrite: 0, output: 2000 }, 'a night compaction on the official route is off-peak')
  assert.deepEqual(view.compacted, { uncached: 20000, cached: 0, cacheWrite: 0, output: 2000 })
  // The session's tokenUsage (DSH) has only the assistant settlement; the chain gets both.
  const world = await chainWorld({ config: { cooldownMs: 0, outputCnyPerMillion: 1000, maxChainCostCny: 1000 } })
  t.after(() => world.host.dispose())
  await ready(world)
  const before = world.chain().tokens ?? 0
  const mark = world.chain().tokenMarks?.s1 ?? {}
  const breakdown = { uncachedInputTokens: (mark.uncached ?? 0) + 1000, outputTokens: (mark.output ?? 0) + 100, cacheReadTokens: mark.cached ?? 0, cacheWriteTokens: mark.cacheWrite ?? 0 }
  world.engine.noteUsage('s1', { breakdown, billing: view })
  assert.equal((world.chain().tokens ?? 0) - before, 1100 + 22000, 'the compaction tokens are on the chain')
  // ¥1000 per million output tokens: 100 at full rate (¥0.10) and 2000 off-peak at half (¥1.00).
  assert.equal(estimatedChainCostNano(world.chain(), world.engine.config), 1.1e9)
})

// E08b (L14): a year without a holiday table still follows the weekend and the working hours.
test('L14: without a holiday table (2028) a weekday night is off-peak, its working hours peak, its weekend off-peak', () => {
  assert.equal(isDeepSeekOffPeak(beijing('2028-03-01T03:00:00')), true, 'Wednesday 03:00')
  assert.equal(isDeepSeekOffPeak(beijing('2028-03-01T12:30:00')), true, 'Wednesday lunch')
  assert.equal(isDeepSeekOffPeak(beijing('2028-03-01T10:00:00')), false, 'Wednesday 10:00')
  assert.equal(isDeepSeekOffPeak(beijing('2028-03-04T10:00:00')), true, 'Saturday 10:00')
  assert.equal(isDeepSeekOffPeak(beijing('2026-10-01T10:00:00')), true, 'a listed holiday (2026) is off-peak all day')
  assert.equal(isDeepSeekOffPeak(beijing('2026-12-28T10:00:00')), false, 'a 2026 working day at 10:00')
})

// E08c (P38): at the cap of a planning chain or a final review the panel lists one to-do, the budget item with its raise
// button (not the budget blocker beside it); raising the cap from it clears the budget blocker and the chain goes on.
const configEditor = () => ({ entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (entry, build) => { build(entry) } })
const itemsOf = world => world.host.remote.listChains().inbox.filter(item => item.chainId === world.chainId && (item.kind === 'budget' || item.kind === 'blocker' || item.kind === 'review'))

test('P38: a planning chain at its budget lists one to-do (raise the cap); raising it clears the budget blocker and the head goes on', async (t) => {
  const world = await chainWorld({ config: { maxChainTokens: 1000, cooldownMs: 0 }, services: { configEditor: configEditor() }, cluster: true, frozen: false, idle: false })
  t.after(() => world.host.dispose())
  spend(world, 's1', 5000)
  await settle(3)
  assert.equal(world.chain().blocker?.budget, true, 'the budget blocker is set')
  const items = itemsOf(world)
  assert.deepEqual(items.map(item => item.kind), ['budget'], `one to-do, the budget item: ${JSON.stringify(items.map(item => item.key))}`)
  assert.equal(items[0].action?.type, 'raise-budget')
  assert.equal(world.drive.agent.status, 'idle')
  await world.host.remote.inboxAct(items[0].key, 'raise-budget')
  await settle(3)
  assert.equal(world.chain().blocker ?? null, null, 'the budget blocker is cleared by the raise, no second press')
  assert.equal(world.chain().status, 'planning')
  assert.ok(world.engine.config.maxChainTokens > 5000, 'the cap is raised')
  assert.deepEqual(itemsOf(world), [], 'nothing left to press')
  assert.equal(world.drive.agent.status, 'running', 'the planning head is told and goes on')
})

test('P38: a final review stopped at its budget lists one to-do; raising the cap from it runs the review again', async (t) => {
  const world = await reviewing({ maxChainTokens: 1_000_000 })
  t.after(() => world.host.dispose())
  world.host.services.configEditor = configEditor()
  const reviewer = world.chain().review.sessionId
  raise(world, (world.chain().tokens ?? 0) + 1000)
  spend(world, 's1', 5000)
  await settle(3)
  assert.equal(world.chain().pausedBy, 'review-failed')
  assert.equal(world.chain().blocker?.budget, true)
  const items = itemsOf(world)
  assert.deepEqual(items.map(item => item.kind), ['budget'], `one to-do, the budget item: ${JSON.stringify(items.map(item => item.key))}`)
  await world.host.remote.inboxAct(items[0].key, 'raise-budget')
  await until(() => world.chain().status === 'reviewing' && typeof world.chain().review?.sessionId === 'string' && world.chain().review.sessionId !== reviewer, 'a new reviewer')
  assert.equal(world.chain().blocker ?? null, null, 'the budget blocker is cleared')
})
