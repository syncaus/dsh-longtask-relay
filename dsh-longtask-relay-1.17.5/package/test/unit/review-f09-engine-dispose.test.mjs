// F09 real reload path: engine.dispose() must not let releaseAll delete the aftercare duty while an in-flight create
// is settling. The old engine keeps the claim, records the created session under it, then releases; the next relayd
// claims afterwards and sends the idempotent follow-up to that same session, never creating a second one.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AftercareTrigger } from '../../lib/aftercare.js'
import { ChainClaims } from '../../lib/owner.js'
import { feature, file, world } from './group-world.mjs'

async function until(predicate, what, ms = 6000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('F09 real engine.dispose keeps the aftercare duty for an in-flight create; the next relayd sends the full prompt to the same session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-f09-dispose-'))
  const promptFile = join(home, 'prompt.md')
  const marker = 'F09_ENGINE_DISPOSE_FULL_PROMPT_MARKER'
  writeFileSync(promptFile, `完整提示词 ${marker}\n`)
  const first = world({ features: [feature('F1', file('F1.js'))] })
  let trigger1
  let trigger2
  let claims2
  let releaseCreate
  try {
    first.engine.config.aftercarePromptFile = promptFile
    first.engine.config.aftercareCwd = ''
    first.engine.config.aftercareAgentPreset = ''
    trigger1 = new AftercareTrigger(first.engine, { home, retryMs: 60000, claimMs: 60000 })
    first.engine.aftercare = trigger1
    const gate = new Promise(resolve => { releaseCreate = resolve })
    let createStarted = false
    const firstPrompts = []
    first.host.controller.create = async () => { createStarted = true; await gate; return { sessionId: 'aftercare-first' } }
    first.host.controller.prompt = async request => { firstPrompts.push(request); return { accepted: true } }
    first.store.update(first.chainId, record => { record.status = 'done' })
    assert.equal(trigger1.enqueue(first.store.readChain(first.chainId), first.store, 'reload evidence'), true)
    await until(() => createStarted, 'the first engine create is in flight')
    assert.equal(trigger1.onDuty, true)
    first.engine.dispose() // real plugin cleanup: aftercare.dispose then claims.releaseAll and the rest
    assert.equal(first.engine.claims.holds(trigger1.duty), true, 'the duty file still names the old engine while its create is unsettled')
    assert.equal(trigger1.onDuty, true)

    claims2 = new ChainClaims(first.engine.claims.dir)
    const secondCreates = []
    const secondPrompts = []
    const controller2 = {
      create: async () => { secondCreates.push(1); return { sessionId: 'aftercare-second' } },
      prompt: async request => { secondPrompts.push(request); return { accepted: true } },
    }
    const engine2 = {
      claims: claims2,
      config: { aftercarePromptFile: promptFile, aftercareCwd: '', aftercareAgentPreset: '' },
      ctx: { get: name => (name === 'sessionController' ? controller2 : undefined) },
      warn: () => {},
      noteAftercare: () => {},
      placeSession: async () => {},
      chainIndex: { entries: () => [] },
      storeFor: () => { throw new Error('no store') },
    }
    trigger2 = new AftercareTrigger(engine2, { home, retryMs: 60000, claimMs: 60000 })
    await trigger2.resume()
    assert.equal(trigger2.onDuty, false, 'the next relayd cannot claim the duty while the old create is settling')
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(secondCreates.length, 0, 'the next relayd creates no concurrent session')
    assert.equal(secondPrompts.length, 0)

    releaseCreate()
    await until(() => trigger1.pumping === false && trigger1.onDuty === false && !first.engine.claims.holds(trigger1.duty), 'the old engine merged the created session and released its duty')
    const saved = JSON.parse(readFileSync(join(home, 'trigger.json'), 'utf8'))
    assert.equal(saved.pending[0].sessionId, 'aftercare-first', 'the created session was persisted under the old claim before release')
    assert.equal(firstPrompts.length, 0, 'the unloading engine sent no prompt')

    await trigger2.resume()
    await until(() => secondPrompts.length === 1 && JSON.parse(readFileSync(join(home, 'trigger.json'), 'utf8')).active !== null, 'the next relayd continues the recorded session')
    assert.equal(secondCreates.length, 0, 'no second session is created on the reload path')
    assert.equal(secondPrompts[0].sessionId, 'aftercare-first')
    assert.equal(secondPrompts[0].content[0].text.includes(marker), true, 'a session that never received the prompt gets the full task text')
    assert.ok(secondPrompts[0].content[0].text.includes('reload evidence'), 'the full prompt carries the completion evidence')
    const after = JSON.parse(readFileSync(join(home, 'trigger.json'), 'utf8'))
    assert.equal(after.active.sessionId, 'aftercare-first')
    assert.deepEqual(after.pending, [])
    assert.equal(after.triggered[first.chainId].sessionId, 'aftercare-first')
  } finally {
    releaseCreate?.()
    try { trigger1?.dispose() } catch { /* already settled */ }
    try { trigger2?.dispose() } catch { /* already settled */ }
    try { first.engine.claims.releaseAll() } catch { /* already released */ }
    try { claims2?.releaseAll() } catch { /* already released */ }
  }
})
