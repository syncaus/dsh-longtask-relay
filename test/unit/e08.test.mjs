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
