// F09: aftercare is owned by one relayd at a time (a duty of engine.claims), state is written atomically under a
// unique temporary name and adopted only after the write succeeded, "delivering" is persisted before a prompt so a
// reload/crash/failed save asks the same session to continue instead of resending the full prompt, and a done chain
// is queued right after it is written (a throwing appendProgress does not lose the trigger; a sweep catches up).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AftercareTrigger } from '../../lib/aftercare.js'
import { ChainClaims } from '../../lib/owner.js'
import { gitWorld as baseWorld } from './verify-world.mjs'

async function until(predicate, what, ms = 4000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const MARKER = 'F09_UNIQUE_FULL_PROMPT_MARKER'
const FULL_PROMPT = `完整提示词 ${MARKER}\n只复盘这一条链。\n`

function makeHome(prompt = FULL_PROMPT) {
  const home = mkdtempSync(join(tmpdir(), 'relay-f09-home-'))
  const promptFile = join(home, 'prompt.md')
  writeFileSync(promptFile, prompt)
  return { home, promptFile }
}

/** A sessionController double, recording every create/prompt call. */
function controllerStub() {
  const calls = { creates: [], prompts: [] }
  const controller = {
    calls,
    createImpl: null,
    promptImpl: null,
    async create(request) {
      if (controller.createImpl !== null) return controller.createImpl(request)
      const sessionId = `aftercare-${calls.creates.length + 1}`
      calls.creates.push({ request, sessionId })
      return { sessionId }
    },
    async prompt(request, signal) {
      questions.push({ request, sessionId: request.sessionId, text: request.content[0].text, requestId: request.requestId })
      if (controller.promptImpl !== null) return controller.promptImpl(request, signal)
      return { accepted: true }
    },
  }
  const questions = []
  calls.prompts = questions
  return controller
}

/** The engine surface AftercareTrigger uses, with real claims and an isolated aftercare home. */
function fakeEngine({ home, promptFile, controller, claimsDir }) {
  const claims = new ChainClaims(claimsDir ?? join(home, 'owners'))
  const warnings = []
  const notes = []
  const engine = {
    claims,
    config: { aftercarePromptFile: promptFile, aftercareCwd: '', aftercareAgentPreset: '' },
    ctx: { get: name => (name === 'sessionController' ? controller : name === 'agents' ? { get: () => undefined } : undefined) },
    warn: message => warnings.push(String(message)),
    noteAftercare: (chainId, patch, fresh) => notes.push({ chainId, patch, fresh }),
    placeSession: async () => {},
    archiveSession: async () => {},
    chainIndex: { entries: () => [] },
    storeFor: () => { throw new Error('no store') },
  }
  return { engine, claims, warnings, notes }
}

function makeTrigger({ home, promptFile, controller, claimsDir, ...options }) {
  const built = fakeEngine({ home, promptFile, controller, claimsDir })
  const trigger = new AftercareTrigger(built.engine, { home, retryMs: 20, ...options })
  return { ...built, trigger }
}

const stateFileOf = home => join(home, 'trigger.json')
const readState = home => JSON.parse(readFileSync(stateFileOf(home), 'utf8'))
const storeLike = home => ({ cwd: home, truthDir: join(home, 'truth') })
const chainRecord = (chainId, home, extra = {}) => ({ chainId, cwd: home, ...extra })

function cleanup(...parts) {
  for (const part of parts) {
    try { part?.trigger?.dispose() } catch { /* already disposed */ }
    try { part?.claims?.releaseAll() } catch { /* already released */ }
  }
}

test('F09: only the duty holder owns aftercare; a second relayd loading the same home neither re-prompts the active session nor creates a concurrent session (and takes over after the holder is gone)', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir, retryMs: 60000, claimMs: 60000 })
  const secondController = controllerStub()
  let second = null
  try {
    // First relayd holds the duty and starts the follow-up of a finished chain.
    const chainA = chainRecord('chain-a', home)
    assert.equal(first.trigger.enqueue(chainA, storeLike(home), 'evidence A'), true)
    await until(() => firstController.calls.prompts.length === 1, 'the first relayd prompts a fresh session')
    const sessionId = firstController.calls.creates[0].sessionId
    const activeBefore = readState(home).active
    assert.equal(activeBefore.chainId, 'chain-a')
    assert.equal(activeBefore.sessionId, sessionId)
    assert.equal(first.trigger.onDuty, true)

    // The second relayd loads the same home while the first is alive: it is not on duty, so resume/pump/events do nothing.
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir, retryMs: 60000, claimMs: 60000 })
    assert.equal(second.trigger.onDuty, false, 'loading the state gives no duty')
    await second.trigger.resume()
    assert.equal(second.trigger.onDuty, false, 'the second relayd did not take the duty from the live holder')
    await second.trigger.pump()
    second.trigger.noteStatus({ id: sessionId }, 'running')
    second.trigger.noteStatus({ id: sessionId }, 'idle')
    second.trigger.noteEvent({ id: sessionId }, { type: 'turn/end' })
    second.trigger.sessionDisposed(sessionId)
    assert.equal(secondController.calls.creates.length, 0, 'the second relayd created no session')
    assert.equal(secondController.calls.prompts.length, 0, 'the second relayd sent no restart prompt to the active session')
    assert.deepEqual(readState(home).active, activeBefore, 'the second relayd did not touch the active slot')
    assert.equal(readState(home).triggered['chain-a'].sessionId, sessionId, 'handled history is intact')
    // A chain finished while this relayd is off duty is not written into the shared state by it.
    assert.equal(second.trigger.enqueue(chainRecord('chain-b', home), storeLike(home), 'evidence B'), false)
    assert.equal(readState(home).triggered['chain-b'], undefined)
    assert.deepEqual(readState(home).pending, [])

    // The first relayd's process is gone (its claim names a dead instance); the claimant record is left behind.
    first.claims.crash()
    // The second relayd now acquires the duty, reads the state the first left and sends exactly one continuation question
    // to the same session (the "restart interrupted the follow-up" prompt), not a new full prompt.
    let persistedWhilePrompting = null
    secondController.promptImpl = async (request) => {
      persistedWhilePrompting = readState(home)
      return { accepted: true }
    }
    await second.trigger.resume()
    assert.equal(second.trigger.onDuty, true, 'the second relayd took over after the holder was gone')
    await until(() => secondController.calls.prompts.length === 1, 'the resumed follow-up is prompted once')
    assert.equal(secondController.calls.creates.length, 0, 'the active follow-up session is reused')
    const resumed = secondController.calls.prompts[0]
    assert.equal(resumed.sessionId, sessionId)
    assert.match(resumed.text, /宿主重启打断了这次跟进/)
    assert.equal(resumed.text.includes(MARKER), false, 'the restart message is not the full prompt')
    assert.equal(persistedWhilePrompting.active.sessionId, sessionId)
    assert.equal(persistedWhilePrompting.active.resuming.requestId, resumed.requestId, 'the resume requestId is persisted before the prompt')
    await until(() => typeof readState(home).active.startedAt === 'string' && readState(home).active.resuming === undefined, 'the resumed run is recorded')
    assert.equal(readState(home).active.sessionId, sessionId)
    assert.equal(readState(home).active.requestId, resumed.requestId)
    assert.equal(readState(home).triggered['chain-a'].sessionId, sessionId)
    assert.equal(secondController.calls.prompts.length, 1, 'no duplicate resume prompt')
    // A stale in-memory holder (its process was declared gone) notices on its next event: it loses the duty, stops its
    // timers and changes nothing of the active slot the new holder owns.
    first.trigger.noteEvent({ id: sessionId }, { type: 'turn/end' })
    assert.equal(first.trigger.onDuty, false, 'a lost duty is released')
    assert.equal(first.trigger.overdue, null, 'the overdue timer was stopped with the lost duty')
    assert.equal(first.trigger.timer, null)
    assert.equal(first.trigger.requestTimer, null)
    assert.equal(readState(home).active.sessionId, sessionId, 'the stale holder did not end the active slot')
  } finally {
    cleanup(first, second)
  }
})

test('F09: save writes under a unique temporary name, and a failed write neither advances the in-memory state nor loses triggered records', async () => {
  const { home, promptFile } = makeHome()
  const controller = controllerStub()
  const world = makeTrigger({ home, promptFile, controller })
  const fs = (await import('node:fs')).default
  const originalRename = fs.renameSync
  const originalWrite = fs.writeFileSync
  try {
    world.trigger.pump = async () => {}
    await world.trigger.resume()
    assert.equal(world.trigger.onDuty, true)
    // A handled history is already on record.
    world.trigger.state.triggered['old-chain'] = { sessionId: 'session-old', triggeredAt: '2026-01-01T00:00:00.000Z' }
    assert.equal(world.trigger.save(), true)
    // Every save stages its state in a temp file of its own (pid + random) and renames it into place.
    const staged = []
    fs.renameSync = function renameSpy(from, to) {
      if (String(to) === stateFileOf(home)) staged.push(String(from))
      return originalRename.call(this, from, to)
    }
    syncBuiltinESMExports()
    try {
      assert.equal(world.trigger.save(), true)
      assert.equal(world.trigger.save(), true)
    } finally {
      fs.renameSync = originalRename
      syncBuiltinESMExports()
    }
    assert.equal(staged.length, 2)
    for (const name of staged) assert.ok(name.startsWith(stateFileOf(home)) && name.endsWith('.tmp'), `a temp file beside the state: ${name}`)
    assert.notEqual(staged[0], staged[1], 'each save uses a unique temporary file name')
    assert.equal(staged.includes(`${stateFileOf(home)}.tmp`), false, 'the fixed .tmp name is not used')
    assert.equal(readFileSync(stateFileOf(home), 'utf8').includes('old-chain'), true)

    // A failing write: the candidate (a newly queued chain) must not be adopted, and the triggered history stays.
    const beforeFile = readFileSync(stateFileOf(home), 'utf8')
    const beforeState = JSON.stringify(world.trigger.state)
    fs.writeFileSync = function writeSpy(path, ...rest) {
      if (String(path).startsWith(stateFileOf(home)) && String(path).endsWith('.tmp')) throw new Error('disk full (simulated)')
      return originalWrite.call(this, path, ...rest)
    }
    syncBuiltinESMExports()
    let queued
    try {
      queued = world.trigger.enqueue(chainRecord('chain-failed-save', home), storeLike(home), 'evidence')
    } finally {
      fs.writeFileSync = originalWrite
      syncBuiltinESMExports()
    }
    assert.equal(queued, false, 'enqueue reports that it could not persist the chain')
    assert.equal(JSON.stringify(world.trigger.state), beforeState, 'the in-memory state did not advance on a failed save')
    assert.deepEqual(world.trigger.state.pending, [])
    assert.deepEqual(Object.keys(world.trigger.state.triggered), ['old-chain'], 'already triggered records are not lost')
    assert.equal(readFileSync(stateFileOf(home), 'utf8'), beforeFile, 'the durable state is the previous one')
    assert.equal(readdirSync(home).some(name => name.endsWith('.tmp')), false, 'a failed write leaves no temp file behind')
    assert.ok(world.warnings.some(message => /could not write aftercare state/.test(message)), JSON.stringify(world.warnings))
  } finally {
    fs.renameSync = originalRename
    fs.writeFileSync = originalWrite
    syncBuiltinESMExports()
    cleanup(world)
  }
})

test('F09: delivering (session, requestId, time) is persisted before the prompt; after an unload mid-prompt a reload asks the same session to continue, the task told below for one that never got it', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  // Seed handled history that must survive the recovery.
  writeFileSync(stateFileOf(home), JSON.stringify({ version: 1, active: null, pending: [], triggered: { 'kept-chain': { sessionId: 'session-kept', triggeredAt: '2026-01-01T00:00:00.000Z' } }, overdue: [] }))
  const firstController = controllerStub()
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir })
  let second = null
  try {
    let persistedDuringPrompt = null
    firstController.promptImpl = async (request) => {
      // At prompt time the file already says "delivering": session, requestId and the time.
      persistedDuringPrompt = readState(home)
      // The plugin unloads while the prompt is in flight: the prompt is delivered, but the outcome is never recorded.
      first.trigger.dispose()
      return { accepted: true }
    }
    const chainA = chainRecord('chain-reload', home)
    assert.equal(first.trigger.enqueue(chainA, storeLike(home), 'EVIDENCE_RELOAD'), true)
    await until(() => firstController.calls.prompts.length === 1 && persistedDuringPrompt !== null, 'the full prompt is sent once')
    const sent = firstController.calls.prompts[0]
    assert.ok(sent.text.includes(MARKER) && sent.text.includes('EVIDENCE_RELOAD'), 'the fresh session gets the full prompt with the facts')
    assert.equal(persistedDuringPrompt.pending.length, 1)
    const delivering = persistedDuringPrompt.pending[0]
    assert.equal(delivering.chainId, 'chain-reload')
    assert.equal(delivering.sessionId, sent.sessionId, 'the session id is on disk before the prompt')
    assert.equal(delivering.requestId, sent.requestId, 'the requestId is on disk before the prompt')
    assert.equal(typeof delivering.deliveringAt, 'string', 'the delivery time is on disk before the prompt')
    assert.equal(persistedDuringPrompt.active, null, 'the entry is not triggered/active before the prompt succeeded')
    assert.equal(firstController.calls.creates.length, 1)
    // The unload left the persisted "delivering" entry (not a pending entry that would be replayed verbatim).
    const afterUnload = readState(home)
    assert.equal(afterUnload.pending.length, 1)
    assert.equal(afterUnload.pending[0].sessionId, sent.sessionId)
    assert.equal(afterUnload.pending[0].requestId, sent.requestId)
    assert.equal(afterUnload.active, null)
    assert.equal(afterUnload.triggered['chain-reload'], undefined)

    // A new relayd starts over the same home: it reuses the delivering session and only asks it to go on.
    const secondController = controllerStub()
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir })
    let persistedSecondPrompt = null
    secondController.promptImpl = async (request) => {
      persistedSecondPrompt = readState(home)
      return { accepted: true }
    }
    await second.trigger.resume()
    await until(() => secondController.calls.prompts.length === 1, 'the recovering relayd asks the existing session to continue')
    assert.equal(secondController.calls.creates.length, 0, 'no second session is created for the delivering entry')
    const retry = secondController.calls.prompts[0]
    assert.equal(retry.sessionId, sent.sessionId, 'the same session is asked')
    assert.equal(retry.requestId, sent.requestId, 'the recovery question retries the same persisted requestId (the same logical delivery)')
    assert.match(retry.text, /继续/)
    assert.match(retry.text, /已经完成/)
    assert.match(retry.text, new RegExp(`不要从头再做[^]*如果上面没有[^]*${MARKER}`), 'DSH #6 L6: the task is told after the request to go on')
    assert.ok(retry.text.includes('chain-reload'))
    assert.equal(persistedSecondPrompt.pending[0].requestId, retry.requestId, 'the recovery requestId is persisted before its prompt')
    assert.equal(typeof persistedSecondPrompt.pending[0].deliveringAt, 'string')
    await until(() => readState(home).triggered['chain-reload'] !== undefined, 'the delivered follow-up moves to triggered')
    const done = readState(home)
    assert.deepEqual(done.pending, [])
    assert.equal(done.triggered['chain-reload'].sessionId, sent.sessionId)
    assert.equal(done.triggered['chain-reload'].requestId, retry.requestId)
    assert.equal(done.active.chainId, 'chain-reload')
    assert.equal(done.active.sessionId, sent.sessionId)
    assert.deepEqual(Object.keys(done.triggered).sort(), ['chain-reload', 'kept-chain'], 'the earlier triggered history is kept')
    assert.equal(secondController.calls.prompts.length, 1)
  } finally {
    cleanup(first, second)
  }
})

test('F09: a failed save after the prompt keeps the delivering entry; the retry asks the same session to continue and keeps triggered history', async () => {
  const { home, promptFile } = makeHome()
  const controller = controllerStub()
  const world = makeTrigger({ home, promptFile, controller, retryMs: 80 })
  try {
    await world.trigger.resume()
    world.trigger.state.triggered['kept-chain'] = { sessionId: 'session-kept', triggeredAt: '2026-01-01T00:00:00.000Z' }
    assert.equal(world.trigger.save(), true)
    // Fail only the save that would record the successful prompt as active/triggered.
    const originalSave = world.trigger.save.bind(world.trigger)
    let failedOnce = false
    world.trigger.save = (state = world.trigger.state) => {
      if (!failedOnce && state.active?.chainId === 'chain-save-fail') {
        failedOnce = true
        return false
      }
      return originalSave(state)
    }
    world.trigger.enqueue(chainRecord('chain-save-fail', home), storeLike(home), 'EVIDENCE_SAVE_FAIL')
    await until(() => controller.calls.prompts.length === 1, 'the first (full) prompt is sent')
    await until(() => world.trigger.timer !== null, 'the failed outcome schedules a retry')
    // Memory did not advance: the delivered attempt is still the persisted delivering entry, not active/triggered.
    assert.equal(world.trigger.state.active, null)
    assert.equal(world.trigger.state.pending.length, 1)
    assert.equal(typeof world.trigger.state.pending[0].deliveringAt, 'string')
    assert.equal(world.trigger.state.pending[0].requestId, controller.calls.prompts[0].requestId)
    assert.equal(world.trigger.state.triggered['chain-save-fail'], undefined)
    assert.deepEqual(Object.keys(world.trigger.state.triggered), ['kept-chain'], 'triggered history stays in memory')
    const fileNow = readState(home)
    assert.equal(fileNow.active, null)
    assert.equal(fileNow.pending[0].requestId, controller.calls.prompts[0].requestId)
    assert.deepEqual(Object.keys(fileNow.triggered), ['kept-chain'])
    // The retry asks the same session to continue (the task told below it) and then records the outcome.
    await until(() => controller.calls.prompts.length === 2, 'the retry asks the session to continue')
    const [firstPrompt, retry] = controller.calls.prompts
    assert.equal(firstPrompt.text.includes(MARKER), true)
    assert.equal(retry.sessionId, firstPrompt.sessionId, 'the same session is reused')
    assert.match(retry.text, /继续/)
    assert.match(retry.text, /不要从头再做/, 'the retry is the idempotent question first')
    assert.equal(controller.calls.creates.length, 1, 'no extra session was created')
    await until(() => readState(home).triggered['chain-save-fail'] !== undefined, 'the retry records triggered/active')
    const done = readState(home)
    assert.deepEqual(done.pending, [])
    assert.equal(done.active.chainId, 'chain-save-fail')
    assert.equal(done.active.sessionId, firstPrompt.sessionId)
    assert.deepEqual(Object.keys(done.triggered).sort(), ['chain-save-fail', 'kept-chain'], 'the triggered history survived the failed save')
  } finally {
    cleanup(world)
  }
})

test('F09: unloading right after controller.create keeps the duty until create settles, records the session under the claim, and the reload sends it the full prompt', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir })
  let second = null
  try {
    firstController.createImpl = async (request) => {
      first.trigger.dispose()
      return { sessionId: 'aftercare-created' }
    }
    firstController.calls.creates.push({ request: {} })
    first.trigger.enqueue(chainRecord('chain-created', home), storeLike(home), 'EVIDENCE_CREATED')
    await until(() => readState(home).pending[0]?.sessionId === 'aftercare-created' && first.trigger.onDuty === false, 'the old engine recorded the created session under the claim and released the duty')
    const kept = readState(home)
    assert.equal(firstController.calls.prompts.length, 0, 'no prompt is sent after the unload')
    assert.equal(kept.pending[0].sessionId, 'aftercare-created', 'the created session is persisted before the duty is released')
    assert.equal(kept.pending[0].requestId ?? null, null, 'no delivery was attempted yet')
    assert.equal(kept.pending[0].deliveringAt ?? null, null)
    assert.equal(kept.pending[0].placementPending, true, 'the created session is still waiting to be placed')

    const secondController = controllerStub()
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir })
    const placed = []
    second.engine.placeSession = async (id, cwd) => { placed.push({ id, cwd }); return true }
    await second.trigger.resume()
    await until(() => secondController.calls.prompts.length === 1, 'the reload prompts the existing session')
    assert.equal(secondController.calls.creates.length, 0, 'no other session is created')
    const prompt = secondController.calls.prompts[0]
    assert.equal(prompt.sessionId, 'aftercare-created')
    assert.equal(prompt.text.includes(MARKER), true, 'a session that never received the prompt gets the full task text')
    assert.equal(prompt.text.includes('EVIDENCE_CREATED'), true)
    assert.ok(placed.length >= 1 && placed.every(item => item.id === 'aftercare-created' && item.cwd === home), 'the created session is placed into its workspace before the prompt')
    await until(() => readState(home).triggered['chain-created']?.sessionId === 'aftercare-created', 'the follow-up is recorded as triggered')
    assert.deepEqual(readState(home).pending, [])
  } finally {
    cleanup(first, second)
  }
})

test('F09: completeChain no longer queues aftercare by itself; the panel trigger queues the finished chain once, and a failed chain may be retried', async (t) => {
  const dshHome = mkdtempSync(join(tmpdir(), 'relay-f09-dsh-'))
  const promptDir = mkdtempSync(join(tmpdir(), 'relay-f09-prompt-'))
  const promptFile = join(promptDir, 'prompt.md')
  writeFileSync(promptFile, '完成后复盘\n')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs' }] },
    config: {
      pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false,
      requireCommandApproval: false, aftercareEnabled: true, aftercarePromptFile: promptFile,
    },
  })
  t.after(() => world.engine.dispose())
  const { engine, local, chainId } = world
  const chain = local.readChain(chainId)
  assert.ok(engine.aftercare, 'aftercare is enabled for this engine')
  assert.equal(engine.aftercare.home, join(dshHome, 'longtask-relay', 'aftercare'))
  // Keep the pump out of this check: only the durable enqueue matters here.
  engine.aftercare.pump = async () => {}
  const stateFile = join(engine.aftercare.home, 'trigger.json')
  assert.equal(existsSync(stateFile), false)
  engine.completeChain(chain, local, 'human', 'all evidence')
  assert.equal(local.readChain(chainId).status, 'done')
  assert.equal(engine.aftercare.state.pending.length, 0, 'reaching done does not queue the follow-up on its own')
  assert.equal(existsSync(stateFile), false, 'no trigger state is written without a manual trigger')
  const triggered = world.remote.triggerAftercare(chainId)
  assert.equal(triggered.ok, true)
  assert.equal(engine.aftercare.state.pending.length, 1, 'the finished chain is queued in memory')
  assert.equal(engine.aftercare.state.pending[0].chainId, chainId)
  assert.equal(engine.aftercare.state.pending[0].evidence, 'all evidence')
  assert.ok(existsSync(stateFile), 'the queue was written to disk')
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(saved.pending.length, 1)
  assert.equal(saved.pending[0].chainId, chainId)
  assert.equal(saved.pending[0].finishedAt !== undefined, true)
  assert.throws(() => world.remote.triggerAftercare(chainId), /已经排队/)
  const active = local.create({ objective: 'still active', cwd: world.cwd ?? local.cwd, maxHandoffs: 4 })
  assert.throws(() => world.remote.triggerAftercare(active.chainId), /完成后才能触发复盘|完成后才能触发/)
  // A chain whose last attempt failed may be triggered again; the failed triggered record is replaced by the new queue entry.
  engine.aftercare.state = { ...engine.aftercare.cloneState(), pending: [], triggered: { [chainId]: { sessionId: 'session-old', failedAt: '2026-01-01T00:00:00.000Z' } } }
  assert.equal(engine.aftercare.save(), true)
  assert.equal(world.remote.triggerAftercare(chainId).ok, true)
  assert.equal(engine.aftercare.state.triggered[chainId], undefined)
  assert.equal(engine.aftercare.state.pending.filter(entry => entry.chainId === chainId).length, 1)
  // The deep tier is retried on its own: its failed key is replaced and the normal tier's triggered record stays.
  engine.aftercare.state = { ...engine.aftercare.cloneState(), pending: [], triggered: {
    [chainId]: { sessionId: 'session-normal', triggeredAt: '2026-01-01T00:00:00.000Z' },
    [`${chainId}:deep`]: { sessionId: 'session-old', failedAt: '2026-01-01T00:00:00.000Z' },
  } }
  assert.equal(engine.aftercare.save(), true)
  assert.equal(world.remote.triggerAftercare(chainId, 'deep').ok, true)
  assert.equal(engine.aftercare.state.triggered[`${chainId}:deep`], undefined)
  assert.equal(engine.aftercare.state.triggered[chainId].sessionId, 'session-normal')
  assert.equal(engine.aftercare.state.pending.length, 1)
  assert.equal(engine.aftercare.state.pending[0].level, 'deep')
  assert.throws(() => world.remote.triggerAftercare(chainId, 'other'), /level must be/)
})

test('F09: resume no longer queues done chains on its own; a manual trigger from a relayd without the duty waits as a request for the duty holder', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  const truth = mkdtempSync(join(tmpdir(), 'relay-f09-truth-'))
  const records = new Map()
  const audits = new Map()
  const addChain = (chainId, chain, evidence) => {
    records.set(chainId, chain)
    audits.set(chainId, [{ kind: 'chain.finished', at: '2026-01-01T00:00:00.000Z', detail: { evidence } }])
  }
  addChain('done-lost', { chainId: 'done-lost', status: 'done', cwd: home, finishedAt: new Date().toISOString() }, 'evidence lost')
  addChain('done-triggered', { chainId: 'done-triggered', status: 'done', cwd: home }, 'already triggered')
  addChain('still-active', { chainId: 'still-active', status: 'active', cwd: home }, 'not done')
  const store = {
    cwd: home,
    truthDir: truth,
    readChain: chainId => records.get(chainId),
    readAudit: chainId => audits.get(chainId) ?? [],
  }
  const holder = makeTrigger({ home, promptFile, controller: firstController, claimsDir, retryMs: 20, requestMs: 20 })
  holder.engine.chainIndex = { entries: () => [...records.keys()].map(chainId => ({ chainId, truthDir: truth })) }
  holder.engine.storeFor = () => store
  holder.trigger.pump = async () => {}
  const secondController = controllerStub()
  const second = makeTrigger({ home, promptFile, controller: secondController, claimsDir, retryMs: 20, requestMs: 20 })
  try {
    await holder.trigger.resume()
    holder.trigger.state.triggered['done-triggered'] = { sessionId: 'session-triggered', triggeredAt: '2026-01-01T00:00:00.000Z' }
    assert.equal(holder.trigger.save(), true)
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.deepEqual(holder.trigger.state.pending, [], 'resume and the periodic timer do not queue done chains by themselves')
    await second.trigger.resume()
    assert.equal(second.trigger.onDuty, false, 'the holder keeps the duty')
    assert.equal(second.trigger.submit(records.get('done-triggered'), store, 'already triggered'), 'already')
    assert.equal(second.trigger.submit(records.get('still-active'), store, 'not done'), 'deferred', 'a request is left; the holder drops it when the chain is not done')
    assert.equal(second.trigger.submit(records.get('done-lost'), store, 'manual evidence'), 'deferred')
    await until(() => holder.trigger.state.pending.some(entry => entry.chainId === 'done-lost'), 'the duty holder queues the requested chain')
    const queued = holder.trigger.state.pending.find(entry => entry.chainId === 'done-lost')
    assert.equal(queued?.evidence, 'manual evidence')
    assert.equal(readState(home).pending.some(entry => entry.chainId === 'done-lost'), true)
    await until(() => !existsSync(second.trigger.requestPath('done-lost')) && !existsSync(second.trigger.requestPath('still-active')), 'handled requests are removed')
    assert.equal(holder.trigger.state.pending.some(entry => entry.chainId === 'still-active'), false, 'a request for a chain that is not done is dropped')
    assert.equal(holder.trigger.state.pending.some(entry => entry.chainId === 'done-triggered'), false)
    assert.equal(holder.trigger.submit(records.get('done-lost'), store, 'again'), 'already', 'the duty holder sees it is already queued')
    assert.equal(second.trigger.submit(records.get('done-lost'), store, 'again'), 'already', 'a non-holder reads the shared state to refuse duplicates')
    assert.equal(existsSync(second.trigger.requestPath('done-lost')), false, 'a duplicate trigger leaves no request')
  } finally {
    cleanup(holder, second)
  }
})

test('F09 rework: a create in flight at dispose keeps the next holder waiting; it settles under the claim and the next holder sends the full prompt to the same session', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  let releaseCreate
  let createStarted = false
  const gate = new Promise(resolve => { releaseCreate = resolve })
  firstController.createImpl = async () => { createStarted = true; await gate; return { sessionId: 'old-engine-created' } }
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir, retryMs: 60000, claimMs: 60000 })
  const secondController = controllerStub()
  let second = null
  try {
    const chain = chainRecord('chain-a', home)
    assert.equal(first.trigger.enqueue(chain, storeLike(home), 'evidence'), true)
    await until(() => createStarted, 'old engine create in flight')
    first.trigger.dispose() // unload with create in flight: the duty stays until it settles
    assert.equal(first.trigger.onDuty, true, 'the in-flight create keeps the duty')
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir, retryMs: 60000, claimMs: 60000 })
    await second.trigger.resume()
    assert.equal(second.trigger.onDuty, false, 'the next holder cannot take the duty while the create is unsettled')
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(secondController.calls.creates.length, 0, 'the next holder creates nothing while waiting')
    assert.equal(firstController.calls.prompts.length, 0, 'the unloading engine sends no prompt')
    releaseCreate()
    await until(() => readState(home).pending[0]?.sessionId === 'old-engine-created' && first.trigger.onDuty === false, 'the discharged engine merged the created session under the claim and released the duty')
    assert.equal(firstController.calls.prompts.length, 0, 'the unloading engine still sends no prompt')
    await second.trigger.resume()
    await until(() => secondController.calls.prompts.length === 1 && readState(home).active !== null, 'the new holder prompts the same session')
    assert.equal(secondController.calls.creates.length, 0, 'the new holder creates no second session')
    const prompt = secondController.calls.prompts[0]
    assert.equal(prompt.sessionId, 'old-engine-created')
    assert.equal(prompt.text.includes(MARKER), true, 'the created session never received a prompt, so it gets the full prompt')
    assert.ok(prompt.text.includes('evidence'), 'the full prompt carries the completion evidence')
    const after = readState(home)
    assert.equal(after.active.sessionId, 'old-engine-created')
    assert.equal(after.pending.some(entry => entry.chainId === 'chain-a'), false, 'the trigger is delivered, not left in pending')
    assert.equal(after.triggered['chain-a'].sessionId, 'old-engine-created')
  } finally {
    releaseCreate()
    cleanup(first, second)
  }
})

test('F09 rework: dispose aborts an in-flight prompt, keeps the delivering entry and releases the duty; the next holder asks the same session again', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  let rejectPrompt
  firstController.promptImpl = (_request, signal) => new Promise((_resolve, reject) => {
    rejectPrompt = reject
    signal?.addEventListener('abort', () => reject(new Error('prompt aborted by unload')), { once: true })
  })
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir, retryMs: 60000, claimMs: 60000 })
  const secondController = controllerStub()
  let second = null
  try {
    assert.equal(first.trigger.enqueue(chainRecord('chain-a', home), storeLike(home), 'evidence'), true)
    await until(() => firstController.calls.prompts.length === 1 && typeof rejectPrompt === 'function', 'old engine prompt in flight')
    first.trigger.dispose()
    await until(() => first.trigger.pumping === false && first.trigger.onDuty === false, 'the aborted prompt settled and released the duty')
    const kept = readState(home)
    assert.equal(kept.pending.length, 1, 'the entry stays pending as delivering')
    assert.equal(kept.pending[0].sessionId, firstController.calls.prompts[0].sessionId)
    assert.equal(kept.pending[0].requestId, firstController.calls.prompts[0].requestId)
    assert.equal(kept.pending[0].attempts ?? 0, 0, 'the unload aborted prompt consumed no attempt')
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir, retryMs: 60000, claimMs: 60000 })
    await second.trigger.resume()
    await until(() => secondController.calls.prompts.length === 1 && readState(home).active !== null, 'new holder continues the delivering entry')
    assert.equal(secondController.calls.creates.length, 0, 'the new holder creates no second session')
    const prompt = secondController.calls.prompts[0]
    assert.equal(prompt.sessionId, kept.pending[0].sessionId)
    assert.equal(prompt.requestId, kept.pending[0].requestId, 'the idempotent follow-up keeps the requestId recorded before the prompt')
    assert.match(prompt.text, /继续[^]*不要从头再做/)
    const after = readState(home)
    assert.equal(after.pending.length, 0)
    assert.equal(after.active.sessionId, kept.pending[0].sessionId)
    assert.equal(after.triggered['chain-a'].sessionId, kept.pending[0].sessionId)
  } finally {
    try { rejectPrompt?.(new Error('cleanup')) } catch { /* already settled */ }
    cleanup(first, second)
  }
})

test('F50 a failed delivering save after controller.create keeps that session for the retry, never creating a second one', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const controller = controllerStub()
  const built = makeTrigger({ home, promptFile, controller, claimsDir, retryMs: 20, claimMs: 60000 })
  try {
    const placed = []
    built.engine.placeSession = async (id, cwd) => { placed.push({ id, cwd }) }
    let failDelivering = 1
    const realCommit = built.trigger.commit.bind(built.trigger)
    built.trigger.commit = function (next) {
      if (failDelivering > 0 && next.pending.some(entry => entry.chainId === 'chain-a' && typeof entry.requestId === 'string')) {
        failDelivering -= 1
        return false
      }
      return realCommit(next)
    }
    assert.equal(built.trigger.enqueue(chainRecord('chain-a', home), storeLike(home), 'evidence'), true)
    await until(() => controller.calls.prompts.length === 1, 'the retry prompts the created session')
    assert.equal(controller.calls.creates.length, 1, 'the create that succeeded before the failed save is reused, not duplicated')
    const prompt = controller.calls.prompts[0]
    assert.equal(prompt.sessionId, 'aftercare-1')
    assert.equal(prompt.text.includes(MARKER), true, 'the retry sends the full prompt to the session that never received it')
    assert.ok(placed.length >= 1, 'the retried session is placed into its workspace')
    assert.ok(placed.every(item => item.id === 'aftercare-1' && item.cwd === home), 'placement keeps the created session workspace (idempotent retries allowed)')
    const state = readState(home)
    assert.equal(state.pending.length, 0)
    assert.equal(state.active.sessionId, 'aftercare-1')
    assert.equal(state.triggered['chain-a'].sessionId, 'aftercare-1')
  } finally {
    cleanup(built)
  }
})

test('F52/A aftercare placement failure retries placement with the same session and only then sends the full prompt', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const controller = controllerStub()
  const built = makeTrigger({ home, promptFile, controller, claimsDir, retryMs: 20, claimMs: 60000 })
  try {
    const placed = []
    let calls = 0
    built.engine.placeSession = async (id, cwd) => {
      placed.push({ id, cwd })
      calls += 1
      return calls > 1
    }
    assert.equal(built.trigger.enqueue(chainRecord('chain-place', home), storeLike(home), 'EVIDENCE_PLACE'), true)
    await until(() => controller.calls.prompts.length === 1, 'the retry after a failed placement prompts the same session')
    assert.equal(controller.calls.creates.length, 1, 'a failed placement never creates another session')
    assert.ok(placed.length >= 2, 'placement is attempted before the failed try and retried before the prompt')
    assert.ok(placed.every(item => item.id === 'aftercare-1' && item.cwd === home))
    const prompt = controller.calls.prompts[0]
    assert.equal(prompt.sessionId, 'aftercare-1')
    assert.equal(prompt.text.includes(MARKER), true, 'the never-delivered session gets the full prompt, not Continue')
    assert.equal(prompt.text.includes('EVIDENCE_PLACE'), true)
    assert.equal(readState(home).active.sessionId, 'aftercare-1')
    assert.equal(readState(home).pending.length, 0)
  } finally {
    cleanup(built)
  }
})

test('F52/B unloaded-after-create archives the new session when its sessionId cannot be persisted', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const controller = controllerStub()
  const built = makeTrigger({ home, promptFile, controller, claimsDir })
  try {
    const archived = []
    built.engine.archiveSession = async id => { archived.push(id) }
    const realCommit = built.trigger.commit.bind(built.trigger)
    let refused = false
    built.trigger.commit = function (next) {
      if (!refused && next.pending.some(entry => entry.chainId === 'chain-orphan' && entry.sessionId === 'aftercare-orphan')) {
        refused = true
        return false
      }
      return realCommit(next)
    }
    controller.createImpl = async () => {
      built.trigger.dispose()
      return { sessionId: 'aftercare-orphan' }
    }
    controller.calls.creates.push({ request: {} })
    assert.equal(built.trigger.enqueue(chainRecord('chain-orphan', home), storeLike(home), 'EVIDENCE_ORPHAN'), true)
    await until(() => archived.includes('aftercare-orphan'), 'the unrecordable created session is archived')
    assert.equal(controller.calls.prompts.length, 0)
    const kept = readState(home)
    assert.equal(kept.pending[0].sessionId ?? null, null, 'the failed save did not pretend the sessionId was recorded')
  } finally {
    cleanup(built)
  }
})

test('F52/A a crash after persisting the new session but before placement sends it the full prompt after placing on recovery', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  writeFileSync(stateFileOf(home), JSON.stringify({
    version: 1,
    active: null,
    pending: [{ chainId: 'chain-crash', cwd: home, evidence: 'EVIDENCE_CRASH', sessionId: 'aftercare-crash', requestId: 'req-crash', deliveringAt: '2026-01-01T00:00:00.000Z', placementPending: true, prompting: false, attempts: 0 }],
    triggered: {},
    overdue: [],
  }))
  const controller = controllerStub()
  const built = makeTrigger({ home, promptFile, controller, claimsDir, retryMs: 20 })
  try {
    const placed = []
    built.engine.placeSession = async (id, cwd) => { placed.push({ id, cwd }); return true }
    await built.trigger.resume()
    await until(() => controller.calls.prompts.length === 1, 'recovery prompts the persisted new session')
    assert.equal(controller.calls.creates.length, 0, 'the persisted session is reused')
    assert.ok(placed.length >= 1, 'placement is retried although delivering was persisted')
    assert.ok(placed.every(item => item.id === 'aftercare-crash' && item.cwd === home), 'placement targets the persisted session workspace')
    const prompt = controller.calls.prompts[0]
    assert.equal(prompt.sessionId, 'aftercare-crash')
    assert.equal(prompt.text.includes(MARKER), true, 'a never-prompted session gets the full prompt on recovery')
    assert.equal(prompt.text.includes('EVIDENCE_CRASH'), true)
    await until(() => readState(home).triggered['chain-crash'] !== undefined, 'the delivered follow-up is recorded')
    assert.equal(readState(home).pending.length, 0)
  } finally {
    cleanup(built)
  }
})

test('F52/R1 unloading while placeSession is pending leaves prompting:false so the next holder sends the full prompt', async () => {
  const { home, promptFile } = makeHome()
  const claimsDir = join(home, 'owners')
  const firstController = controllerStub()
  const first = makeTrigger({ home, promptFile, controller: firstController, claimsDir, retryMs: 20, claimMs: 60000 })
  let releasePlace
  let placeStarted = false
  const placeGate = new Promise(resolve => { releasePlace = resolve })
  first.engine.placeSession = async () => { placeStarted = true; await placeGate; return true }
  let second = null
  try {
    assert.equal(first.trigger.enqueue(chainRecord('chain-unload-place', home), storeLike(home), 'EVIDENCE_UNLOAD_PLACE'), true)
    await until(() => placeStarted, 'placement started')
    const during = readState(home)
    assert.equal(during.pending[0].prompting, false, 'prompting is still false while placement is pending')
    assert.equal(during.pending[0].placementPending, true)
    first.trigger.dispose()
    releasePlace(true)
    await until(() => first.trigger.onDuty === false, 'the unloading engine released duty after placement settled')
    const kept = readState(home)
    assert.equal(kept.pending[0].sessionId, 'aftercare-1')
    assert.equal(kept.pending[0].prompting, false, 'an unloaded placement was not recorded as prompting')
    assert.equal(kept.pending[0].placementPending, true, 'placement is retried by the next holder')
    assert.equal(firstController.calls.prompts.length, 0)
    const secondController = controllerStub()
    second = makeTrigger({ home, promptFile, controller: secondController, claimsDir, retryMs: 20, claimMs: 60000 })
    const placed = []
    second.engine.placeSession = async (id, cwd) => { placed.push({ id, cwd }); return true }
    await second.trigger.resume()
    await until(() => secondController.calls.prompts.length === 1, 'the next holder prompts the created session')
    assert.equal(secondController.calls.creates.length, 0)
    assert.ok(placed.length >= 1 && placed.every(item => item.id === 'aftercare-1' && item.cwd === home))
    const prompt = secondController.calls.prompts[0]
    assert.equal(prompt.sessionId, 'aftercare-1')
    assert.equal(prompt.text.includes(MARKER), true, 'the never-prompted session receives the full prompt, not Continue')
    assert.equal(prompt.text.includes('EVIDENCE_UNLOAD_PLACE'), true)
  } finally {
    releasePlace(true)
    cleanup(first, second)
  }
})
