// #4: what a person's stop of the head leaves behind: 「立即交接」 pressed after it, and the wrap-up's deadline.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, settle, texts } from './relay-world.mjs'

const MINUTE = 60_000
const BRIEF = '# HANDOFF\n\n<!-- relay:state -->\n- Working on: F001\n- Status: half done\n- Next action: node check.js for F001\n- Exact next action: run node check.js\n- Verify: node check.js\n- Commit: none\n- Verified: node check.js exits 0\n<!-- /relay:state -->\n'

/** End the turn under way and let its look at the chain happen, the cooldown aside. */
async function endTurn(world, drive) {
  await settle(6)
  world.engine.statsFor('s1').lastEvaluatedAt = 0
  if (drive.turnActive) await drive.endTurn()
  await settle(6)
}

async function idleHead(t) {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  const drive = world.host.drive('s1')
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(2)
  }
  return { world, drive }
}

const stop = async (world, drive) => {
  drive.agent.cancel({ kind: 'user' })
  await settle(4)
  assert.equal(world.engine.isUserInterrupted(world.chain(), 's1'), true, 'the stop is recorded')
}

const until = async (check) => { for (let at = 0; at < 50 && !check(); at += 1) await new Promise(resolve => setTimeout(resolve, 100)) }

for (const stopped of [false, true]) {
  test(`#4: 「立即交接」 with a stale brief is followed by the handoff once the brief is written${stopped ? ', also after a person stopped the head' : ''}`, async (t) => {
    const { world, drive } = await idleHead(t)
    if (stopped) {
      world.host.say('s1', 'work')
      drive.step({ toolResult: 'x' })
      await stop(world, drive)
    }
    await assert.rejects(world.host.remote.handoffNow(world.chainId), /the handoff follows when it reports ready/)
    await settle(3)
    assert.match(texts(drive.step({ toolResult: 'wrote it' })), /<relay_wrapup>/)
    writeFileSync(join(world.dir, 'HANDOFF.md'), BRIEF)
    const ready = await world.host.callTool('s1', 'relay_checkpoint', { ready: true, note: 'wrapped up' })
    assert.equal(ready.ok, true, JSON.stringify(ready))
    await endTurn(world, drive)
    await until(() => world.chain().currentSessionId !== 's1')
    assert.notEqual(world.chain().currentSessionId, 's1')
  })
}

test('#4: a second stop before the person speaks keeps the time of the first', async (t) => {
  const { world, drive } = await idleHead(t)
  world.host.say('s1', 'work')
  drive.step({ toolResult: 'x' })
  await stop(world, drive)
  const at = () => world.chain().sessions.find(entry => entry.sessionId === 's1').userInterruptedAt
  const first = at()
  await new Promise(resolve => setTimeout(resolve, 20))
  world.engine.noteUserInterrupt('s1', drive.agent.session)
  assert.equal(at(), first)
})

for (const [stopped, reasons] of [[false, ['timeout']], [true, []]]) {
  test(`#4: the wrap-up deadline ${stopped ? 'stands still while a person keeps the head stopped' : 'holds for a head nobody stopped'}`, async (t) => {
    const { world, drive } = await idleHead(t)
    const { chain, store } = world.engine.locate(drive.agent.session)
    await world.engine.wrapup(chain, store, drive.agent)
    drive.step({ toolResult: 'x' })
    await settle(4)
    if (stopped) await stop(world, drive)
    // The time goes by.
    const at = Date.now() - 40 * MINUTE
    world.engine.statsFor('s1').wrapupSentAt = at
    store.update(world.chainId, (record) => {
      record.wrapupAt = new Date(at).toISOString()
      if (stopped) record.sessions.find(entry => entry.sessionId === 's1').userInterruptedAt = new Date(at + MINUTE).toISOString()
    })
    if (stopped) world.host.say('s1', 'my new words')
    drive.step({ toolResult: 'y' })
    await endTurn(world, drive)
    if (!stopped) await until(() => world.chain().currentSessionId !== 's1')
    const decided = world.engine.audit(world.chainId, 40).filter(record => record.kind === 'supervisor.decision').map(record => record.detail?.reason)
    assert.deepEqual(decided, reasons)
    if (stopped) assert.ok(Date.now() - Date.parse(world.chain().wrapupAt) < 2 * MINUTE, 'the chain keeps the clock that was given back')
  })
}
