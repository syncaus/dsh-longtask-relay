/**
 * Standalone checks for the relay pieces that do not need the Harness runtime.
 * Run with: node test/smoke.mjs
 */
// Written for a human pressing launch: the automatic launch is off unless a test turns it on.
import { autoLaunch } from './manual-launch.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir as osTmpdir } from 'node:os'
import { tmpdir } from './tmp.mjs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChainIndex, ChainStore, ChainTrashIndex, RELAY_CODES, RelayError, normalizeFeatures, skeletonTruth } from '../lib/chain-store.js'
import { parseWorktreePathList, resolveConfig } from '../lib/config.js'
import { RelayEngine, clusterConflicts, displayRole } from '../lib/engine.js'
import { ChainFingerprints } from '../lib/fingerprints.js'
import { SealStore } from '../lib/seals.js'
import { relayUsageProjection } from '../lib/projection.js'
import { COST_MODEL, formatCnyNano, isDeepSeekOffPeak, legacyEstimatesNano, sessionCostNano } from '../lib/pricing.js'
import {
  renderClusterLaunchedNotice, renderClusterPlanningPrompt, renderDelegationPrompt, renderHandoffPrompt,
  renderContinuePrompt, renderInitializerPrompt, renderReviewPrompt, renderWorkerContinuePrompt, renderWrapupPrompt, stateBlockLines, stateBlockText, progressTail, truthPaths,
} from '../lib/prompts.js'
import { RelayRemote } from '../lib/remote.js'
import { registerTools } from '../lib/tools.js'
import { groupsOf } from '../lib/engine-views.js'
import { apply as applyPlugin } from '../index.js'
import { handleRelayCommand } from '../lib/command.js'
import { sessionTitle } from '../lib/labels.js'
import { applyPluginUpdate, checkPluginUpdate } from '../lib/update.js'
import { continuityLines, evidenceGaps } from '../lib/continuity.js'
import { applyNativeToolPolicy } from '../lib/dsh-tool-policy.js'
import { attentionItems } from '../lib/notify-watch.js'
import { createInboxWatch, pickProposals, waitingItems } from '../lib/inbox.js'
import { actOnCard } from '../lib/feishu-actions.js'
import { branchCommitCount, cleanupGroupWorktree, createGroupWorktree, mergeGroupBranch, removeFolder, trackedChanges, unlinkOutsideLinks } from '../lib/worktree.js'
import { handleApprovalRequest } from '../lib/head-approval.js'
import { chainMetrics, humanWaits } from '../scripts/relay-metrics.mjs'
import { readChains, relayReport, reportText } from '../scripts/relay-report.mjs'
import { namedDocuments } from '../lib/engine-origin.js'
import { renderFeatureReviewPrompt, renderTrialTimedOutNotice, renderUpkeepNotice } from '../lib/prompts.js'
import { ANSWER_MS, buttonsOf, createFeishu, itemCard, snapshotOf } from '../lib/feishu.js'
import { loadBaseline, originChangedPaths, originHashes } from '../lib/sources.js'
import { startFeishuWatch } from '../lib/feishu-service.js'
import { apply as applyFeishuSidecar, inject as feishuSidecarInject, name as feishuSidecarName } from '../feishu/index.js'
import { codeFingerprint, contentFingerprint, isDeliveredCode, scopedFingerprint, textOnlyVerify, touchesPrefixes, verifyScripts } from '../lib/verify.js'
import { changesPages, setupProblem, stoodIn, unwalkedPages } from '../lib/journeys.js'
import { dependencyProblems, neverMet } from '../lib/dependencies.js'

// Every default host store (index, seals, host audit) lands in a throwaway home, never the real one.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-smoke-home-'))

/**
 * The gates as they were before plugin verification, review, and human acceptance.
 * The relay, handoff, and cluster checks below exercise the chain mechanics, not the
 * delivery gates, so their worlds run in this mode; the gate checks at the end use the
 * shipped defaults.
 */
const LEGACY_GATES = Object.freeze({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false })

const failures = []
let checks = 0

/** Run one named check. */
function check(name, fn) {
  checks += 1
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Run one async named check. */
async function checkAsync(name, fn) {
  checks += 1
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Removed at the end of this file.
const workspace = mkdtempSync(join(osTmpdir(), 'relay-smoke-'))
const store = ChainStore.forCwd(workspace)

check('create writes the chain and registers the index', () => {
  const chain = store.create({ objective: 'ship the thing', cwd: workspace, maxHandoffs: 4 })
  assert.equal(store.listChainIds().length, 1)
  assert.equal(store.readChain(chain.chainId).objective, 'ship the thing')
  assert.ok(readFileSync(store.paths(chain.chainId).chain, 'utf8').includes('ship the thing'))
})

check('patchFeatures refuses to add an entry', () => {
  const [chainId] = store.listChainIds()
  store.writeFeatures(chainId, {
    version: 1,
    objective: 'o',
    features: [{ id: 'F001', title: 'first', passes: false }],
  })
  assert.throws(
    () => store.patchFeatures(chainId, [{ id: 'F999', passes: true }]),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
})

check('patchFeatures only changes the mutable fields', () => {
  const [chainId] = store.listChainIds()
  const progress = store.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'test passed' }])
  assert.equal(progress.done, 1)
  const features = store.readFeatures(chainId)
  assert.equal(features.features[0].title, 'first')
  assert.equal(features.features[0].passes, true)
  assert.equal(features.features[0].evidence, 'test passed')
})

check('truth keys are absolute paths under the chain directory', () => {
  const [chainId] = store.listChainIds()
  const prompt = renderHandoffPrompt({
    chain: store.readChain(chainId),
    features: store.readFeatures(chainId),
    handoff: '# HANDOFF\n\nfinished F001',
    handoffNo: 1,
    previousSessionId: 'session-old',
    truthDir: store.paths(chainId).dir,
  })
  assert.match(prompt, /<relay_handoff>/)
  assert.ok(prompt.includes(store.paths(chainId).features))
  assert.ok(prompt.includes('Previous session: session-old'))
  // GitHub #84: the paths are taken out before measuring: they appear several times, and a longer temporary
  // directory pushed a prompt whose own text had not grown past the limit.
  const text = prompt.replaceAll(store.paths(chainId).dir, '<truth>').replaceAll(workspace, '<workspace>')
  // 2100: the panel-wait rule (PANEL_ACTION_RULE) keeps its full sentence here so a head does not hold a question popup.
  assert.ok(text.length < 2100, `handoff prompt is ${text.length} chars without its paths`)
})

check('wrapup prompt names the progress and forbids new features', () => {
  const [chainId] = store.listChainIds()
  const prompt = renderWrapupPrompt({ truthDir: store.paths(chainId).dir, featuresTotal: 3, featuresDone: 1 })
  assert.ok(prompt.includes('1/3'))
  assert.ok(prompt.includes('Do not begin another feature'))
})

check('config rejects unknown keys and out-of-range ratios', () => {
  assert.throws(() => resolveConfig({ nope: 1 }), /not a recognised setting/)
  assert.throws(() => resolveConfig({ handoffRatio: 1.2 }), /between 0 and 1/)
  assert.throws(() => resolveConfig({ wrapupRatio: 0.8, handoffRatio: 0.7 }), /lower than handoffRatio/)
  assert.equal(resolveConfig({ handoffRatio: 0.6 }).handoffRatio, 0.6)
  assert.equal(resolveConfig({}).wrapupRatio, 0.5)
  assert.equal(resolveConfig({}).pauseOnExternalBlocker, true)
})

check('the chain index remembers a chain across lifetimes', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-index-'))
  const index = new ChainIndex(home)
  const [chainId] = store.listChainIds()
  const chain = store.readChain(chainId)
  index.remember(chain)
  assert.equal(index.locate(chainId), store.truthDir)
  assert.equal(index.entries().length, 1)
  index.remember(chain)
  assert.equal(index.entries().length, 1, 'remember duplicated the entry')
})

check('a corrupt host index is rebuilt from the seals, leaving trashed chains out', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-index-heal-'))
  const workspace = mkdtempSync(join(tmpdir(), 'relay-index-heal-ws-'))
  const local = ChainStore.forCwd(workspace)
  const live = local.create({ objective: 'live chain', cwd: workspace })
  const gone = local.create({ objective: 'trashed chain', cwd: workspace })
  const seals = new SealStore(home)
  seals.update(live.chainId, entry => {
    entry.truthDir = local.truthDir
    entry.relay = JSON.stringify(local.readChain(live.chainId))
  })
  seals.update(gone.chainId, entry => {
    entry.truthDir = local.truthDir
    entry.relay = JSON.stringify(local.readChain(gone.chainId))
    entry.trashed = true
  })
  writeFileSync(join(home, 'index.json'), '\0'.repeat(1075))
  const index = new ChainIndex(home)
  assert.deepEqual(index.entries().map(entry => entry.chainId), [live.chainId])
  assert.equal(index.locate(live.chainId), local.truthDir)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'index.json'), 'utf8')).chains.map(entry => entry.chainId), [live.chainId])
  assert.equal(index.entries().map(entry => entry.chainId).length, 1, 'the repaired index is read back')
  assert.ok(readdirSync(home).some(name => name.startsWith('index.json.corrupt-')), 'the corrupt file is kept for diagnosis')
})

check('remember merges a new chain into a corrupt index rebuilt from the seals', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-index-merge-'))
  const sealedWorkspace = mkdtempSync(join(tmpdir(), 'relay-index-merge-sealed-'))
  const sealedStore = ChainStore.forCwd(sealedWorkspace)
  const sealed = sealedStore.create({ objective: 'sealed chain', cwd: sealedWorkspace })
  const seals = new SealStore(home)
  seals.update(sealed.chainId, entry => {
    entry.truthDir = sealedStore.truthDir
    entry.relay = JSON.stringify(sealedStore.readChain(sealed.chainId))
  })
  writeFileSync(join(home, 'index.json'), '\0'.repeat(1075))
  const otherWorkspace = mkdtempSync(join(tmpdir(), 'relay-index-merge-new-'))
  const otherStore = ChainStore.forCwd(otherWorkspace)
  const added = otherStore.create({ objective: 'new chain', cwd: otherWorkspace })
  const index = new ChainIndex(home)
  index.remember(otherStore.readChain(added.chainId))
  assert.deepEqual(new Set(index.entries().map(entry => entry.chainId)), new Set([sealed.chainId, added.chainId]))
})

check('the panel list after a restart still shows the chain when the host index was zeroed', () => {
  const world = fakeWorld()
  const indexFile = world.engine.chainIndex.file
  writeFileSync(indexFile, '\0'.repeat(1075))
  const restarted = world.rebuild()
  assert.deepEqual(restarted.status().map(chain => chain.chainId), [world.chain.chainId])
  assert.equal(JSON.parse(readFileSync(indexFile, 'utf8')).chains.length, 1)
  restarted.dispose()
})

/** Build a fake agent and the services the engine reads. */
/** GitHub #82 V1: freeze a fake world's list, as its first checkpoint would. */
function freezeList(world) {
  world.engine.fingerprints.set(world.chain.chainId, world.local.readFeatures(world.chain.chainId).features.map(feature => ({ id: feature.id, title: feature.title })))
}

function fakeWorld({ goalService = true, ...overrides } = {}, engineOptions = {}) {
  const config = resolveConfig({
    ...LEGACY_GATES,
    cooldownMs: 0,
    wrapupRatio: 0.5,
    handoffRatio: 0.6,
    compactedRatioFloor: 0.4,
    ...overrides,
  })
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-engine-'))
  const indexHome = mkdtempSync(join(tmpdir(), 'relay-home-'))
  const local = ChainStore.forCwd(workspaceDir)
  const chain = local.create({ objective: 'engine objective', cwd: workspaceDir, maxHandoffs: 4 })
  local.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: false, verify: 'npm test' }],
  })

  const calls = []
  const newSessionId = 'session-new'
  const oldAgent = {
    id: 'session-old',
    session: { id: 'session-old', header: { cwd: workspaceDir }, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) { calls.push({ kind: 'followup', text: message.content[0].text }) },
    inject(message) { calls.push({ kind: 'inject', text: message.content[0].text }) },
  }
  const newAgent = {
    id: newSessionId,
    session: { id: newSessionId, header: { cwd: workspaceDir }, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject(message) { calls.push({ kind: 'inject', sessionId: newSessionId, text: message.content[0].text }) },
  }
  let ratio = 0.2
  let goal
  const projectedUsage = new Map()
  const projectedBilling = new Map()
  const services = {
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: Math.round(ratio * 1000), contextWindow: 1000 }),
      measure: () => ({ totalTokens: Math.round(ratio * 1000) }),
    },
    sessionProjections: {
      getProjections: (session, keys) => ({
        values: {
          ...(keys.includes('tokenUsage') ? { tokenUsage: projectedUsage.get(session.id) } : {}),
          ...(keys.includes('relayUsage') ? { relayUsage: projectedBilling.get(session.id) } : {}),
        },
      }),
    },
    agents: { get: id => (id === newSessionId ? newAgent : id === 'session-old' ? oldAgent : undefined) },
    sessions: { flush: async () => true },
    sessionController: {
      async create(request) {
        calls.push({ kind: 'create', cwd: request.cwd })
        return { sessionId: newSessionId }
      },
      async prompt(request) {
        calls.push({ kind: 'prompt', sessionId: request.sessionId, text: request.content[0].text })
        return { accepted: true }
      },
    },
  }
  if (goalService) {
    services.goals = {
      create(agent, request) {
        calls.push({ kind: 'goal-create', agentId: agent.id, objective: request.objective, maxGoalRounds: request.maxGoalRounds })
        goal = {
          id: 'goal-seeded',
          revision: 1,
          phase: 'active',
          activation: 'armed',
          objective: request.objective,
          maxGoalRounds: request.maxGoalRounds,
          roundsStarted: 0,
        }
        return goal
      },
      get() {
        return goal
      },
    }
  }
  const ctx = {
    logger: { warn: () => {} },
    get: name => services[name],
  }
  const seals = new SealStore(indexHome)
  const engine = new RelayEngine(ctx, config, {
    chainIndex: new ChainIndex(indexHome),
    trashIndex: new ChainTrashIndex(indexHome),
    fingerprints: new ChainFingerprints(indexHome),
    seals,
    ...engineOptions,
  })
  // The test writes stand in for the plugin's own writes, so they refresh the seal.
  engine.attach(local)
  // Adopt the existing chain so the fake agent is its current session.
  local.update(chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-old', role: 'initializer', index: 0, joinedAt: new Date().toISOString() })
    record.currentSessionId = 'session-old'
    record.status = 'active'
  })
  // Write the brief after the session joined: an older file is a stale handoff.
  local.writeHandoff(chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: start F001\n<!-- /relay:state -->\n')
  engine.members.set('session-old', { chainId: chain.chainId, truthDir: local.truthDir })
  engine.remember(local.readChain(chain.chainId), local)
  // A second engine over the same files, as after a plugin reload.
  const rebuild = () => {
    const next = new RelayEngine(ctx, config, {
      chainIndex: new ChainIndex(indexHome),
      trashIndex: new ChainTrashIndex(indexHome),
      fingerprints: new ChainFingerprints(indexHome),
      seals,
      ...engineOptions,
    })
    next.members.set('session-old', { chainId: chain.chainId, truthDir: local.truthDir })
    return next
  }
  return { engine, calls, oldAgent, newAgent, local, chain, rebuild, setRatio: value => { ratio = value }, setGoal: value => { goal = value }, setProjectedUsage: (id, usage) => projectedUsage.set(id, usage), setProjectedBilling: (id, billing) => projectedBilling.set(id, billing) }
}

await checkAsync('crossing the wrapup ratio starts the wrap-up without handing off', async () => {
  const world = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7 })
  world.setRatio(0.55)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'the wrap-up must come first')
})

await checkAsync('below the wrapup ratio nothing happens', async () => {
  const world = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7 })
  world.setRatio(0.45)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.length, 0)
})

await checkAsync('a compaction count survives a reload', async () => {
  const world = fakeWorld()
  world.engine.noteCompaction('session-old')
  const recorded = () => world.local.readChain(world.chain.chainId).sessions
    .find(session => session.sessionId === 'session-old').compactions
  assert.equal(recorded(), 1)
  const restarted = world.rebuild()
  world.setRatio(0.3)
  await restarted.evaluate(world.oldAgent)
  assert.equal(restarted.statsFor('session-old').compactions, 1, 'the count was not read back from the chain')
  restarted.noteCompaction('session-old')
  assert.equal(recorded(), 2)
})

await checkAsync('a wrapped-up session does not wrap up again after a reload', async () => {
  const world = fakeWorld()
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  const restarted = world.rebuild()
  await restarted.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1, 'the wrap-up repeated after a reload')
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the reloaded engine should hand off instead')
})

await checkAsync('a ready checkpoint survives a reload', async () => {
  const world = fakeWorld()
  world.setRatio(0.6)
  await world.engine.evaluate(world.oldAgent)
  world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  const restarted = world.rebuild()
  world.setRatio(0.3)
  await restarted.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the ready checkpoint was lost across the reload')
})

await checkAsync('K24: a handoff due while another operation holds the chain waits a moment and goes ahead, instead of being lost until the next idle', async () => {
  const world = fakeWorld()
  world.setRatio(0.6)
  await world.engine.evaluate(world.oldAgent)
  world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  const warned = []
  const warn = world.engine.warn.bind(world.engine)
  world.engine.warn = message => { warned.push(message); warn(message) }
  world.engine.busyChains.add(world.chain.chainId) // a worker's successor opening, a merged group's cleanup, …
  await world.engine.evaluate(world.oldAgent)
  const decisions = () => world.local.readAudit(world.chain.chainId, 1000).filter(record => record.kind === 'supervisor.decision' && record.detail?.action === 'handoff').length
  assert.equal(world.calls.some(call => call.kind === 'create'), false, 'no handoff while the chain is held')
  assert.equal(decisions(), 0, 'no decision recorded that cannot be carried out')
  assert.equal(warned.some(message => /evaluate failed/.test(message)), false, 'nothing failed')
  world.engine.busyChains.delete(world.chain.chainId)
  const deadline = Date.now() + 5000
  while (!world.calls.some(call => call.kind === 'create') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the handoff went ahead once the chain was free, without another idle')
  assert.equal(decisions(), 1)
  world.engine.dispose()
})

await checkAsync('K22: a chain held by one operation past the limit is reported once, and the refusals say how long and what frees it', async () => {
  const world = fakeWorld()
  const warned = []
  const warn = world.engine.warn.bind(world.engine)
  world.engine.warn = message => { warned.push(message); warn(message) }
  const id = world.chain.chainId
  world.engine.busyChains.add(id)
  world.engine.busyChains.since.set(id, Date.now() - 11 * 60_000)
  await world.engine.evaluate(world.oldAgent)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(warned.filter(message => /held by one operation for 11 minutes/.test(message)).length, 1, JSON.stringify(warned))
  assert.equal(world.local.readAudit(id, 1000).filter(record => record.kind === 'chain.busy-stuck').length, 1)
  await assert.rejects(world.engine.handoffNow?.({ chainId: id }) ?? world.engine.handoff(world.chain, world.oldAgent, 'manual', world.local), error => {
    assert.match(error.message, /busy with another operation.*held for 11 minutes.*restarting the Host/)
    assert.doesNotMatch(error.message, /already handing off/)
    return true
  })
  world.engine.busyChains.delete(id)
  assert.equal(world.engine.busyChains.heldMinutes(id), 0)
  assert.equal(world.engine.busyChains.reported.has(id), false, 'a later hold is reported afresh')
  world.engine.dispose()
})

await checkAsync('an active chain cannot be deleted', async () => {
  const world = fakeWorld()
  assert.throws(
    () => world.engine.deleteChain(world.chain.chainId),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
  assert.equal(existsSync(world.local.paths(world.chain.chainId).dir), true)
})

await checkAsync('deleting a paused chain moves it to the trash and both live indexes forget it', async () => {
  const world = fakeWorld()
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  const result = world.engine.deleteChain(world.chain.chainId)
  assert.equal(result.chainId, world.chain.chainId)
  assert.equal(result.status, 'paused')
  assert.deepEqual(result.sessions, ['session-old'])
  assert.equal(existsSync(world.local.paths(world.chain.chainId).dir), false)
  assert.equal(existsSync(world.local.trashPaths(world.chain.chainId).dir), true, 'the truth source must survive in .trash')
  assert.deepEqual(world.local.listChainIds(), [])
  assert.deepEqual(world.engine.chainIndex.entries(), [])
  assert.equal(world.engine.members.has('session-old'), false)
  assert.equal(world.engine.listDeleted().length, 1)
  assert.equal(world.engine.listDeleted()[0].sessions[0], 'session-old')
  assert.equal(world.engine.sessionView('session-old').deleted.chainId, world.chain.chainId, 'the session tab needs a tombstone')
  assert.equal(readFileSync(join(world.local.truthDir, '.gitignore'), 'utf8'), '.trash/\n')
})

await checkAsync('deleting an unknown chain is refused', async () => {
  const world = fakeWorld()
  // A malformed id never reaches the filesystem.
  assert.throws(
    () => world.engine.deleteChain('chain-missing'),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
  // A well-formed id that does not exist is a not-found.
  assert.throws(
    () => world.engine.deleteChain('chain-00000000-0000-4000-8000-000000000000'),
    error => error instanceof RelayError && error.code === RELAY_CODES.notFound,
  )
})

await checkAsync('a chain with a running session cannot be deleted', async () => {
  const world = fakeWorld()
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  world.oldAgent.status = 'running'
  assert.throws(
    () => world.engine.deleteChain(world.chain.chainId),
    error => error instanceof RelayError && error.code === RELAY_CODES.busy,
  )
  assert.equal(existsSync(world.local.paths(world.chain.chainId).dir), true)
  assert.equal(world.engine.listDeleted().length, 0)
})

await checkAsync('a deleted chain can be restored and stays paused', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.freezeFeatures(world.local.readChain(chainId), world.local, 'system')
  world.engine.setPaused({ chainId, paused: true })
  world.engine.deleteChain(chainId)
  assert.equal(world.engine.listDeleted().length, 1)
  const restored = world.engine.restoreChain(chainId)
  assert.equal(restored.status, 'paused')
  assert.equal(existsSync(world.local.paths(chainId).dir), true)
  assert.deepEqual(world.local.listChainIds(), [chainId])
  assert.equal(world.engine.chainIndex.locate(chainId), world.local.truthDir)
  assert.equal(world.engine.listDeleted().length, 0)
  assert.equal(world.engine.fingerprints.get(chainId).features.length, 1, 'restore must rebuild the frozen list')
  assert.equal(world.engine.sessionView('session-old').chain.chainId, chainId)
})

await checkAsync('a goal on a deleted-chain session is paused when that session is loaded', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.setPaused({ agent: world.oldAgent, chainId: world.chain.chainId, paused: true, reason: 'waiting on a deploy' })
  world.engine.deleteChain(world.chain.chainId)
  // Simulate a goal that stayed active because its session was unloaded at
  // delete time, then was opened again.
  goals.views.get('session-old').phase = 'active'
  assert.equal(world.engine.pauseGoalForDeletedSession(world.oldAgent), true)
  assert.equal(goals.views.get('session-old').phase, 'paused')
})

await checkAsync('a deleted chain survives a Host reload and can be restored from the new engine', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  world.engine.deleteChain(chainId)
  const restarted = world.rebuild()
  assert.equal(restarted.listDeleted().length, 1, 'the tombstone must be read from the Host index after a reload')
  const restored = restarted.restoreChain(chainId)
  assert.equal(restored.status, 'paused')
  assert.equal(restarted.sessionView('session-old').chain.chainId, chainId)
  restarted.dispose()
})

await checkAsync('a restored chain can be purged forever', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  world.engine.deleteChain(chainId)
  const purged = world.engine.purgeChain(chainId)
  assert.equal(purged.chainId, chainId)
  assert.equal(purged.purged, true)
  assert.equal(existsSync(world.local.trashPaths(chainId).dir), false)
  assert.equal(world.engine.listDeleted().length, 0)
  assert.throws(
    () => world.engine.restoreChain(chainId),
    error => error instanceof RelayError && error.code === RELAY_CODES.notFound,
  )
})

await checkAsync('an external blocker pauses the head goal and clearing it resumes the goal', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.checkpoint({
    agent: world.oldAgent,
    blocked: true,
    note: 'need authorization',
    blocker: { kind: 'external', who: 'human', action: 'authorize the cutover' },
  })
  assert.equal(goals.views.get('session-old').phase, 'blocked', 'the native goal is blocked with durable reason instead of merely paused')
  assert.deepEqual(goals.ops('block')[0].reason, { code: 'relay-blocker', message: 'authorize the cutover' })
  assert.deepEqual(world.local.readChain(world.chain.chainId).goalPausedByRelay, { sessionId: 'session-old', goalId: 'goal-old' })
  assert.ok(auditOf(world, 'goal.paused').some(record => record.detail.why === 'blocker'))
  world.engine.checkpoint({ agent: world.oldAgent, blocker: null })
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
  assert.equal(goals.views.get('session-old').phase, 'active')
  assert.equal(world.local.readChain(world.chain.chainId).goalPausedByRelay, null)
})

await checkAsync('a reload repairs a head goal left active on a blocked chain', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.local.update(world.chain.chainId, record => {
    record.status = 'paused'
    record.pausedBy = 'blocker'
    record.blocker = { kind: 'external', who: 'human', action: 'authorize', since: new Date().toISOString() }
  })
  const restarted = world.rebuild()
  restarted.resumeEvaluations()
  assert.equal(goals.views.get('session-old').phase, 'paused')
  restarted.dispose()
})

await checkAsync('resuming a goal clears a goal-owned blocker immediately, without an idle event', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.local.update(world.chain.chainId, record => {
    record.status = 'paused'
    record.pausedBy = 'blocker'
    record.blocker = { kind: 'external', who: 'human', action: 'goal blocked: wait for authorization', since: new Date().toISOString() }
  })
  const chain = world.engine.reconcileGoalBlocker(world.chain.chainId, world.local)
  assert.equal(chain.blocker, null)
  assert.equal(chain.status, 'active')
  assert.equal(goals.views.get('session-old').phase, 'active')
  assert.ok(auditOf(world, 'blocker.cleared').some(record => record.actor === 'system' && record.detail.why === 'goal-resumed'))
})

await checkAsync('a goal that becomes blocked records the blocker at once', async () => {
  const world = fakeWorld()
  withGoals(world, {
    'session-old': goalView({ phase: 'blocked', blockedReason: { code: 'model-reported', message: 'needs authorization' } }),
  })
  const chain = world.engine.reconcileGoalBlocker(world.chain.chainId, world.local)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.blocker.kind, 'external')
  assert.match(chain.blocker.action, /^goal blocked: needs authorization/)
})

await checkAsync('a reload clears a stale goal-owned blocker on an active chain', async () => {
  const world = fakeWorld()
  withGoals(world, { 'session-old': goalView() })
  world.local.update(world.chain.chainId, record => {
    record.blocker = { kind: 'external', who: 'human', action: 'goal blocked: stale', since: new Date().toISOString() }
  })
  const restarted = world.rebuild()
  restarted.resumeEvaluations()
  assert.equal(world.local.readChain(world.chain.chainId).blocker, null)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
  restarted.dispose()
})

await checkAsync('a disarmed head goal is not paused by an external blocker', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView({ activation: 'disarmed' }) })
  world.engine.checkpoint({ agent: world.oldAgent, blocker: { kind: 'external', action: 'authorize' } })
  assert.equal(goals.views.get('session-old').phase, 'active', 'a disarmed goal does not need pausing')
  assert.equal(goals.ops('pause').length, 0)
})

await checkAsync('a blocked report without a blocker entry still pauses the head goal', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.checkpoint({ agent: world.oldAgent, blocked: true, note: 'waiting for a decision' })
  assert.equal(world.local.readChain(world.chain.chainId).status, 'paused')
  assert.equal(goals.views.get('session-old').phase, 'paused')
  assert.ok(auditOf(world, 'goal.paused').some(record => record.detail.why === 'blocked'))
})

await checkAsync('deleting a paused chain pauses a goal that was left active by a session pause', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.setPaused({ agent: world.oldAgent, chainId: world.chain.chainId, paused: true, reason: 'waiting on a deploy' })
  assert.equal(goals.views.get('session-old').phase, 'active', 'a session pause intentionally leaves its goal alone')
  world.engine.deleteChain(world.chain.chainId)
  assert.equal(goals.views.get('session-old').phase, 'paused')
  const trashed = JSON.parse(readFileSync(join(world.local.trashPaths(world.chain.chainId).dir, 'relay.json'), 'utf8'))
  assert.deepEqual(trashed.goalPausedByRelay, { sessionId: 'session-old', goalId: 'goal-old' })
  world.engine.restoreChain(world.chain.chainId)
  assert.deepEqual(world.local.readChain(world.chain.chainId).goalPausedByRelay, { sessionId: 'session-old', goalId: 'goal-old' })
  world.engine.setPaused({ chainId: world.chain.chainId, paused: false })
  assert.equal(goals.views.get('session-old').phase, 'active', 'resuming a restored chain must release the goal the delete paused')
})

await checkAsync('a handoff appends the previous brief to history', async () => {
  const world = fakeWorld()
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  const history = world.local.readHistory(world.chain.chainId)
  assert.match(history, /## Handoff #1/)
  assert.ok(history.includes('start F001'), 'the previous brief was not copied into the history')
  assert.ok(history.includes('session-old'), 'the history does not name the retiring session')
})

check('doc returns a truth document and the tail of a long ledger', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  assert.deepEqual(world.engine.doc(chainId, 'traps'), { name: 'traps', text: '', truncated: false })
  world.local.appendLedger(chainId, 'traps', '- EOL CRLF broke the PowerShell script')
  assert.match(world.engine.doc(chainId, 'traps').text, /EOL CRLF/)
  world.local.appendLedger(chainId, 'decisions', `${'x'.repeat(20000)} newest-line`)
  const long = world.engine.doc(chainId, 'decisions')
  assert.equal(long.truncated, true)
  assert.ok(long.text.trimEnd().endsWith('newest-line'), 'a truncated ledger must keep its newest part')
  assert.throws(() => world.engine.doc(chainId, 'relay'), error => error instanceof RelayError && error.code === RELAY_CODES.invalid)
})

await checkAsync('a chain summary reports the wrap-up phase', async () => {
  const world = fakeWorld()
  const before = world.engine.status().find(chain => chain.chainId === world.chain.chainId)
  assert.equal(before.wrapupAt, null)
  assert.equal(before.handoffPending, false)
  world.setRatio(0.55)
  await world.engine.evaluate(world.oldAgent)
  const after = world.engine.status().find(chain => chain.chainId === world.chain.chainId)
  assert.equal(typeof after.wrapupAt, 'string', 'the summary must say the session is wrapping up')
})

check('recall searches the chain ledgers', () => {
  const world = fakeWorld()
  world.local.appendLedger(world.chain.chainId, 'decisions', '- chose the clone site because the live one is the only baseline')
  world.local.appendLedger(world.chain.chainId, 'traps', '- EOL CRLF broke the PowerShell script')
  const result = world.engine.recall({ chainId: world.chain.chainId, query: 'crlf script' })
  assert.equal(result.total, 1)
  assert.equal(result.matches[0].file, 'traps.md')
  assert.match(result.matches[0].text, /EOL CRLF/)
  assert.equal(world.engine.recall({ chainId: world.chain.chainId, query: 'nonexistent' }).total, 0)
  assert.equal(world.engine.recall({ chainId: world.chain.chainId, query: 'clone baseline' }).total, 1)
})

await checkAsync('ready is refused without a structured handoff brief', async () => {
  const world = fakeWorld()
  world.local.writeHandoff(world.chain.chainId, 'no structured block here')
  const result = world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'handoff_missing')
  const withBlock = fakeWorld()
  const accepted = withBlock.engine.checkpoint({ agent: withBlock.oldAgent, ready: true })
  assert.notEqual(accepted.ok, false, 'a structured brief must be accepted')
})

await checkAsync('below every threshold the engine does nothing', async () => {
  const world = fakeWorld()
  world.setRatio(0.3)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.length, 0)
})

await checkAsync('crossing the handoff ratio wraps the session up exactly once', async () => {
  const world = fakeWorld()
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => call.kind === 'followup').length, 1)
  assert.match(world.calls[0].text, /<relay_wrapup>/)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.length, 1, 'handoff ran before the wrap-up turn')
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1, 'wrap-up repeated')
})

await checkAsync('a ready session hands off and creates the next session', async () => {
  const world = fakeWorld()
  world.local.writeProgress(world.chain.chainId, '# Progress\n- Done: F001 works end to end (OPT24 marker)\n')
  world.local.writeText(world.local.paths(world.chain.chainId).traps, '# Traps\n\n- handoff trap marker\n')
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  const created = world.calls.find(call => call.kind === 'create')
  assert.equal(created.cwd, world.local.readChain(world.chain.chainId).cwd)
  const prompt = world.calls.find(call => call.kind === 'prompt')
  assert.match(prompt.text, /<relay_handoff>/)
  assert.match(prompt.text, /  - Done: F001 works end to end \(OPT24 marker\)/, 'the end of PROGRESS.md goes in the brief')
  assert.match(prompt.text, /  - handoff trap marker/, 'the newest traps go in the brief')
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.currentSessionId, 'session-new')
  assert.equal(chain.handoffCount, 1)
  assert.equal(chain.sessions.find(s => s.sessionId === 'session-old').retireReason, 'checkpoint')
  assert.ok(world.calls.some(call => call.kind === 'inject' && /<relay_retired>/.test(call.text)))
})

await checkAsync('GitHub #91: a head whose turn is over and that waits only for its own background tasks is handed off once it reported ready, not before', async () => {
  const world = fakeWorld()
  world.oldAgent.status = 'running'
  world.oldAgent.lingeringTasks = ['stand-in upstream on :8081']
  // Not on its way out yet: nothing is decided while its tasks run, not even a wrap-up over the line (a task that
  // brings its turn back is still awaited, as before).
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.some(call => call.kind === 'create'), false)
  assert.equal(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'supervisor.decision'), false)
  world.setRatio(0.2)
  world.engine.statsFor('session-old').lastEvaluatedAt = 0
  world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'), 'handed off while its task still runs')
  const decision = world.local.readAudit(world.chain.chainId, 50).filter(record => record.kind === 'supervisor.decision' && record.detail.action === 'handoff').at(-1)
  assert.deepEqual(decision.detail.lingeringTasks, ['stand-in upstream on :8081'])
  assert.match(world.local.readProgress(world.chain.chainId), /background tasks of its own still running, stopped with its session: stand-in upstream on :8081/)
  // A session in the middle of a turn (no lingering tasks) is still left alone.
  const busy = fakeWorld()
  busy.oldAgent.status = 'running'
  busy.engine.checkpoint({ agent: busy.oldAgent, ready: true })
  await busy.engine.evaluate(busy.oldAgent)
  assert.equal(busy.calls.some(call => call.kind === 'create'), false)
})

/** Mount a stand-in for the Host's permission preset service on a fake world. */
function withPresets(world, initial) {
  const current = new Map(Object.entries(initial))
  const switches = []
  const original = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'permissionPresets'
    ? {
      current: session => current.get(session.id) ?? 'workspace-write',
      set: (session, preset) => { current.set(session.id, preset); switches.push({ sessionId: session.id, preset }) },
      resolve: name => ({
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        'read-only': { sandbox: 'read-only', approval: 'ask' },
      })[name],
    }
    : original(name))
  return { current, switches }
}

/** Drive the fake world through one automatic handoff. */
async function handOffOnce(world) {
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
}

await checkAsync('a handoff carries the permission preset to the successor', async () => {
  const world = fakeWorld()
  const presets = withPresets(world, { 'session-old': 'danger-full-access' })
  await handOffOnce(world)
  assert.deepEqual(presets.switches, [{ sessionId: 'session-new', preset: 'danger-full-access' }])
  const record = world.engine.audit(world.chain.chainId, 50).find(entry => entry.kind === 'session.permission')
  assert.deepEqual(record.detail, { sessionId: 'session-new', from: 'session-old', preset: 'danger-full-access' })
})

await checkAsync('a brief is fresh only once the session rewrote what it was handed', async () => {
  const world = fakeWorld()
  await handOffOnce(world)
  const chainId = world.chain.chainId
  const freshness = () => world.engine.detail(chainId).handoffFreshness
  const handed = world.local.readHandoff(chainId)
  assert.equal(typeof world.local.readChain(chainId).sessions.find(session => session.sessionId === 'session-new').handoffHashAtJoin, 'string')
  assert.deepEqual(freshness(), { fresh: false, reason: 'stale' }, 'the successor has not written anything yet')
  // Touching the file is what a checkout or a copied workspace does: no new content.
  world.local.writeHandoff(chainId, handed)
  assert.deepEqual(freshness(), { fresh: false, reason: 'stale' }, 'a newer file time passed for a rewritten brief')
  world.local.writeHandoff(chainId, handed.split('\n').join('\r\n'))
  assert.deepEqual(freshness(), { fresh: false, reason: 'stale' }, 'rewritten line endings passed for a rewritten brief')
  world.local.writeHandoff(chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: F001 done, start F002\n- next: F002; verify: npm test\n<!-- /relay:state -->\n')
  assert.deepEqual(freshness(), { fresh: true })
})

await checkAsync('ready is refused while the brief is still the one the session was handed', async () => {
  const world = fakeWorld()
  await handOffOnce(world)
  const chainId = world.chain.chainId
  const refused = world.engine.checkpoint({ agent: world.newAgent, ready: true })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'handoff_stale')
  assert.equal(world.local.readChain(chainId).readySessionId ?? null, null, 'a refused ready must not be recorded')
  world.local.writeHandoff(chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: F001 done, start F002\n- next: F002; verify: npm test\n<!-- /relay:state -->\n')
  const accepted = world.engine.checkpoint({ agent: world.newAgent, ready: true })
  assert.notEqual(accepted.ok, false)
  assert.equal(world.local.readChain(chainId).readySessionId, 'session-new')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

check('a session without a recorded brief keeps the time rule, with clock slack', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const chain = world.local.readChain(chainId)
  const written = statSync(world.local.paths(chainId).handoff).mtimeMs
  const entryAt = offset => ({ sessionId: 'session-old', joinedAt: new Date(written + offset).toISOString() })
  assert.deepEqual(world.engine.handoffFreshness(chain, world.local, entryAt(200)), { fresh: true }, 'a few milliseconds of clock skew read as stale')
  assert.deepEqual(world.engine.handoffFreshness(chain, world.local, entryAt(60_000)), { fresh: false, reason: 'stale' })
})

await checkAsync('the preset survives a second hop after the worker policy made it custom', async () => {
  const world = fakeWorld()
  const presets = withPresets(world, { 'session-old': 'read-only' })
  await handOffOnce(world)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.sessions.find(session => session.sessionId === 'session-new').permissionPreset, 'read-only')
  // What `workerApproval` does to the successor: its bundle no longer matches a preset.
  presets.current.set('session-new', 'custom')
  const third = { id: 'session-third', session: { id: 'session-third' } }
  const carried = world.engine.inheritPermission(chain, world.local, world.newAgent, third)
  assert.equal(carried, 'read-only', 'the second hop fell back to the Host default preset')
  assert.deepEqual(presets.switches.at(-1), { sessionId: 'session-third', preset: 'read-only' })
})

await checkAsync('a successor already on the same preset is not switched', async () => {
  const world = fakeWorld()
  const presets = withPresets(world, { 'session-old': 'workspace-write' })
  await handOffOnce(world)
  assert.deepEqual(presets.switches, [])
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-new')
})

await checkAsync('inheritPermission=false and a custom combination leave the successor alone', async () => {
  const off = fakeWorld({ inheritPermission: false })
  const offPresets = withPresets(off, { 'session-old': 'danger-full-access' })
  await handOffOnce(off)
  assert.deepEqual(offPresets.switches, [])
  const custom = fakeWorld()
  const customPresets = withPresets(custom, { 'session-old': 'custom' })
  await handOffOnce(custom)
  assert.deepEqual(customPresets.switches, [])
  assert.equal(custom.local.readChain(custom.chain.chainId).currentSessionId, 'session-new', 'the handoff itself must still complete')
})

await checkAsync('a handoff seeds a goal on the successor when configured', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true, goalRoundsPerHandoff: 9 })
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  const seeded = world.calls.find(call => call.kind === 'goal-create')
  assert.ok(seeded !== undefined, 'no goal was created on the successor')
  assert.equal(seeded.agentId, 'session-new')
  assert.equal(seeded.maxGoalRounds, 9)
  assert.match(seeded.objective, /engine objective/)
  assert.match(seeded.objective, /0\/1 features pass/)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'goal.seeded'))
})

await checkAsync('the successor gets a native goal by default, without any legacy seeding switch', async () => {
  const world = fakeWorld()
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  const seeded = world.calls.find(call => call.kind === 'goal-create')
  assert.ok(seeded !== undefined, 'the native goal-round driver needs a goal on every successor')
  assert.equal(seeded.agentId, 'session-new')
  assert.equal(seeded.maxGoalRounds, 16)
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(entry.goalId, 'goal-seeded')
  assert.equal(entry.goalSeeded, true)
})

await checkAsync('a handoff returns unfinished features the retiring head owns to the main line', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.features[0].assignedSessionId = 'session-old'
  world.local.writeFeatures(chainId, document)
  await handOffOnce(world)
  const feature = world.local.readFeatures(chainId).features[0]
  assert.equal(feature.assignedSessionId, null, 'the retiring head\'s unfinished feature must go back to the main line')
  assert.ok(world.local.readAudit(chainId, 50).some(record => record.kind === 'delegation.reclaimed'
    && record.detail.features.includes('F001')), 'the return must be audited')
  const view = world.engine.sessionView('session-new')
  assert.ok(view.openFeatures.some(entry => entry.id === 'F001'), 'the successor must see it as open mainline work')
  assert.ok(view.mainlineFeatures.some(entry => entry.id === 'F001'), 'the mainline view must list it')
})

await checkAsync('the mainline view keeps a passed feature a retired mainline leg owns', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.features[0].passes = true
  document.features[0].evidence = 'ran true'
  document.features[0].assignedSessionId = 'session-old'
  world.local.writeFeatures(chainId, document)
  await handOffOnce(world)
  const feature = world.local.readFeatures(chainId).features[0]
  assert.equal(feature.assignedSessionId, 'session-old', 'a passed feature keeps its owner as history')
  const view = world.engine.sessionView('session-new')
  const listed = view.mainlineFeatures.find(entry => entry.id === 'F001')
  assert.ok(listed, 'the successor\'s mainline view must list the retired leg\'s passed feature')
  assert.equal(listed.assignedSessionId, 'session-old')
  assert.ok(!view.openFeatures.some(entry => entry.id === 'F001'), 'assignment is not open work')
})

await checkAsync('a blocked goal pauses the chain and is recorded once', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true })
  world.setGoal({
    id: 'goal-1',
    revision: 1,
    phase: 'blocked',
    activation: 'disarmed',
    objective: 'engine objective',
    maxGoalRounds: 16,
    roundsStarted: 4,
    blockedReason: { code: 'model-reported', message: 'needs a human decision' },
  })
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.blocker.kind, 'external')
  assert.match(chain.blocker.action, /needs a human decision/)
  const progress = world.local.readProgress(world.chain.chainId)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.local.readProgress(world.chain.chainId), progress, 'the blocker was recorded twice')
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'a model-reported blocker must not hand off')
})

await checkAsync('a goal that ran out of rounds hands off instead of parking the chain', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true })
  world.setGoal({
    id: 'goal-1',
    revision: 1,
    phase: 'blocked',
    activation: 'disarmed',
    objective: 'engine objective',
    maxGoalRounds: 16,
    roundsStarted: 16,
    blockedReason: { code: 'round-limit', message: 'round cap reached' },
  })
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1, 'an exhausted goal must hand the chain off')
  assert.equal(chain.handoffCount, 1)
  assert.equal(chain.status, 'active', 'the successor took over, so the chain is running')
  assert.equal(chain.blocker ?? null, null, 'no external blocker is left behind')
  const audit = world.local.readAudit(chain.chainId, 200)
  assert.ok(audit.some(record => record.kind === 'handoff.completed' && record.detail?.reason === 'goal-rounds'), 'the handoff records why it happened')
  assert.ok(!audit.some(record => record.kind === 'goal.inherit-skipped'), 'a fresh goal is seeded instead of inheriting an exhausted one')
})

await checkAsync('resuming the goal releases the chain blocker', async () => {
  const world = fakeWorld()
  const blocked = {
    id: 'goal-1',
    revision: 1,
    phase: 'blocked',
    activation: 'disarmed',
    objective: 'engine objective',
    maxGoalRounds: 16,
    roundsStarted: 4,
    blockedReason: { code: 'model-reported', message: 'needs a human decision' },
  }
  world.setGoal(blocked)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'paused')
  world.setGoal({ ...blocked, phase: 'active', activation: 'armed', blockedReason: undefined })
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.blocker, null)
  assert.equal(chain.status, 'active')
})

await checkAsync('pauseOnExternalBlocker=false keeps handing off past a blocked goal', async () => {
  const world = fakeWorld({ pauseOnExternalBlocker: false })
  world.setGoal({
    id: 'goal-1',
    revision: 1,
    phase: 'blocked',
    activation: 'disarmed',
    objective: 'engine objective',
    maxGoalRounds: 16,
    roundsStarted: 4,
    blockedReason: { code: 'model-reported', message: 'needs a human decision' },
  })
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.local.readChain(world.chain.chainId).blocker.kind, 'external')
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  // The same blocked goal must not stop the succeeding handoff either.
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the chain must keep handing off')
})

check('a host without a goals service is left alone', () => {
  const world = fakeWorld({ goalService: false })
  assert.equal(
    world.engine.syncGoalBlocker(world.local.readChain(world.chain.chainId), world.local, world.oldAgent),
    false,
  )
})

await checkAsync('two compactions force a handoff without a wrap-up', async () => {
  const world = fakeWorld({ hardCompactions: 2 })
  world.engine.noteCompaction('session-old')
  world.engine.noteCompaction('session-old')
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'))
  assert.ok(!world.calls.some(call => /<relay_wrapup>/.test(call.text ?? '')))
})

await checkAsync('finish refuses while features are pending', async () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'done', chainId: world.chain.chainId })
  assert.equal(result.ok, false)
  assert.equal(result.code, RELAY_CODES.incomplete)
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  const second = world.engine.finish({ agent: world.oldAgent, evidence: 'done', chainId: world.chain.chainId })
  assert.equal(second.ok, true)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'done')
})

await checkAsync('a handoff failure pauses the chain and keeps the old session current', async () => {
  const world = fakeWorld()
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  const original = world.engine.ctx.get.bind(world.engine.ctx)
  world.engine.ctx.get = name => (name === 'sessionController'
    ? { create: async () => ({ sessionId: 'session-new' }), prompt: async () => { throw new Error('flush failed') } }
    : original(name))
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.currentSessionId, 'session-old')
  assert.ok(chain.pendingHandoff !== null)
  assert.match(chain.lastError, /flush failed/)
})

check('addFeatures appends work and demands a reason', () => {
  const chain = store.create({ objective: 'append objective', cwd: workspace, maxHandoffs: 2 })
  store.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'append objective',
    features: [{ id: 'F001', title: 'first', passes: false }],
  })
  assert.throws(
    () => store.appendFeatures(chain.chainId, [{ id: 'F002', title: 'second' }], '   '),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
  const result = store.appendFeatures(chain.chainId, [{ id: 'F002', title: 'second' }], 'found a subsystem the initializer missed')
  assert.deepEqual(result.appended, ['F002'])
  assert.equal(result.total, 2)
  assert.equal(result.done, 0)
  const document = store.readFeatures(chain.chainId)
  assert.equal(document.features[1].coverage, 'full')
  assert.equal(document.features[0].title, 'first', 'appending must not touch existing entries')
  assert.ok(store.readProgress(chain.chainId).includes('found a subsystem'))
  assert.throws(
    () => store.appendFeatures(chain.chainId, [{ id: 'F002', title: 'again' }], 'duplicate'),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
})

check('coverage is validated and defaults to full', () => {
  const chain = store.create({ objective: 'coverage objective', cwd: workspace, maxHandoffs: 2 })
  store.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'coverage objective',
    features: [{ id: 'F001', title: 'first', passes: false }],
  })
  assert.equal(store.readFeatures(chain.chainId).features[0].coverage, 'full')
  store.patchFeatures(chain.chainId, [{ id: 'F001', coverage: 'partial' }])
  assert.equal(store.readFeatures(chain.chainId).features[0].coverage, 'partial')
  assert.throws(
    () => store.patchFeatures(chain.chainId, [{ id: 'F001', coverage: 'mostly' }]),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
  // 旧版本的取值在读取时迁移成新名字，且不会被当成完整验证
  const legacy = store.create({ objective: 'legacy objective', cwd: workspace, maxHandoffs: 2 })
  store.writeFeatures(legacy.chainId, {
    version: 1,
    objective: 'legacy objective',
    features: [{ id: 'F001', title: 'old', passes: true, evidence: 'make -> 4/4 passed', coverage: 'error-path-only' }],
  })
  assert.equal(store.readFeatures(legacy.chainId).features[0].coverage, 'partial')
  assert.equal(store.readFeatures(legacy.chainId).features[0].coverage === 'full', false)
})

check('project commands survive a round trip', () => {
  const chain = store.create({ objective: 'commands objective', cwd: workspace, maxHandoffs: 2 })
  store.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'commands objective',
    statusCheck: 'node tools/status.mjs',
    verifyFast: 'node tools/smoke.mjs',
    verifyFull: 'pnpm test',
    features: [{ id: 'F001', title: 'first', passes: false }],
  })
  const document = store.readFeatures(chain.chainId)
  assert.equal(document.statusCheck, 'node tools/status.mjs')
  assert.equal(document.verifyFast, 'node tools/smoke.mjs')
  assert.equal(document.verifyFull, 'pnpm test')
})

check('stateBlockLines prefers the relay:state block over headings', () => {
  const handoff = [
    '# Big heading',
    '',
    '<!-- relay:state -->',
    '- environment: ssh box, secret in $DEPLOY_PASS',
    'Next: F007',
    '<!-- /relay:state -->',
    '',
    'free-form detail that should not be quoted',
  ].join('\n')
  const lines = stateBlockLines(handoff)
  assert.equal(lines.length, 2)
  assert.ok(lines[0].includes('$DEPLOY_PASS'))
  assert.ok(!lines.join(' ').includes('Big heading'))
  assert.deepEqual(stateBlockLines('no block at all'), ['no block at all'])
})

check('OPT24: the handoff prompt carries the whole relay:state block and the end of PROGRESS.md, not pointers to them', () => {
  const handoff = '# H\n<!-- relay:state -->\n- done: F001\n- next: F002 then F003\n- verify: npm test\n- trap: port 5173 busy\n<!-- /relay:state -->\nfree-form detail'
  const progress = ['# Progress', ...Array.from({ length: 60 }, (_, i) => `- line ${i}`), '']
  const input = { chain: { chainId: 'c', objective: 'o', cwd: '/w' }, features: { features: [{ id: 'F002', title: 't', passes: false, verify: 'npm test' }] }, handoff, progress: progress.join('\n'), handoffNo: 2, previousSessionId: 's', truthDir: '/t' }
  const prompt = renderHandoffPrompt(input)
  assert.match(prompt, /  - trap: port 5173 busy/, 'every line of the block, not the first three')
  assert.doesNotMatch(prompt, /free-form detail/)
  assert.match(prompt, /  - line 59\n/)
  assert.doesNotMatch(prompt, /- line 10\n/, 'only the end of the progress note')
  assert.match(prompt, /start from them instead of reading those files again/)
  assert.doesNotMatch(prompt, /Last handoff state:/)
  // A stale brief is not handed on as the contract; the progress note still is.
  const stale = renderHandoffPrompt({ ...input, stale: true })
  assert.doesNotMatch(stale, /trap: port 5173 busy/)
  assert.match(stale, /Read .*HANDOFF\.md's relay:state block/)
  assert.match(stale, /  - line 59\n/)

  assert.deepEqual(stateBlockText('no block'), [])
  assert.ok(progressTail('x\n'.repeat(5000)).join('\n').length <= 3100)
  assert.match(progressTail('x\n'.repeat(5000))[0], /earlier lines not shown/)
  // A block cut short says so, and one without its closing tag still counts (as the ready check counts it).
  const long = stateBlockText(`<!-- relay:state -->\n${Array.from({ length: 60 }, (_, i) => `- item ${i} ${'y'.repeat(80)}`).join('\n')}\n<!-- /relay:state -->`)
  assert.match(long[long.length - 1], /more lines not shown: read the rest of the block in the file/)
  assert.deepEqual(stateBlockText('<!-- relay:state -->\n- next: F002\n- verify: npm test\n'), ['- next: F002', '- verify: npm test'])
  // Nothing to embed: the step reads as one sentence.
  const bare = renderHandoffPrompt({ ...input, handoff: '', progress: '' })
  assert.match(bare, /Read .*HANDOFF\.md's relay:state block \(the contract\), then the last ~80 lines of .*PROGRESS\.md\./)
})

await checkAsync('finish refuses partial coverage that no human accepted', async () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{
      id: 'F001',
      title: 'a',
      passes: true,
      evidence: 'node tools/smoke.mjs -> exit 0, 13/13 checks passed',
      coverage: 'partial',
    }],
  })
  const refused = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /partial coverage/)
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', acceptedBy: 'human' }])
  const handEdited = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(handEdited.ok, false, 'a hand-written human without the panel stamp must not count')
  world.engine.acceptCoverage({ chainId: world.chain.chainId, featureId: 'F001', accepted: true })
  const accepted = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(accepted.ok, true)
})

await checkAsync('finish refuses a pass without usable evidence', async () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: true, evidence: 'ok' }],
  })
  const refused = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /without usable evidence/)
})

await checkAsync('an external blocker pauses the chain and names the human action', async () => {
  const world = fakeWorld()
  const result = world.engine.checkpoint({
    agent: world.oldAgent,
    blocker: { kind: 'external', action: 'open port 5985 for the new IP' },
  })
  assert.equal(result.paused, true)
  assert.equal(result.blocker.kind, 'external')
  assert.equal(result.blocker.who, 'human')
  assert.equal(result.status, 'paused')
  assert.ok(world.local.readProgress(world.chain.chainId).includes('open port 5985'))
  world.engine.checkpoint({ agent: world.oldAgent, blocker: null })
  const cleared = world.local.readChain(world.chain.chainId)
  assert.equal(cleared.blocker, null)
  assert.equal(cleared.status, 'active', 'clearing the external blocker must resume the chain')
  assert.equal(cleared.lastError, null)
})

await checkAsync('a human clears an external blocker from the panel', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  assert.equal(world.engine.clearBlocker({ chainId }).cleared, false, 'nothing to clear yet')
  world.engine.checkpoint({ agent: world.oldAgent, blocker: { kind: 'external', action: 'open port 5985' } })
  assert.equal(world.local.readChain(chainId).status, 'paused')
  const result = world.engine.clearBlocker({ chainId })
  assert.equal(result.cleared, true)
  assert.equal(result.status, 'active', 'clearing the blocker must release the pause it caused')
  assert.equal(world.local.readChain(chainId).blocker, null)
  const kinds = world.engine.audit(chainId, 20).map(record => `${record.kind}:${record.actor}`)
  assert.ok(kinds.includes('blocker.cleared:host'), 'the human action must be audited')
})

await checkAsync('clearing a blocker wakes the idle session up again', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.checkpoint({ agent: world.oldAgent, blocker: { kind: 'external', action: 'open port 5985' } })
  world.engine.clearChainTimers(world.local.readChain(chainId))
  assert.equal(world.engine.timers.has('session-old'), false)
  world.engine.clearBlocker({ chainId })
  assert.equal(world.engine.timers.has('session-old'), true, 'nothing would evaluate the idle session after the blocker is cleared')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('resuming a paused chain wakes the idle session up again', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(world.engine.timers.has('session-old'), false, 'a pause must drop the pending re-checks')
  world.engine.setPaused({ chainId, paused: false })
  assert.equal(world.local.readChain(chainId).status, 'active')
  assert.equal(world.engine.timers.has('session-old'), true, 'nothing would evaluate the idle session after the resume')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('clearing a blocker releases a pause the session reported itself', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.checkpoint({
    agent: world.oldAgent,
    blocked: true,
    note: 'need a decision on the queue',
    blocker: { kind: 'decision', action: 'pick Redis Stream or RabbitMQ' },
  })
  const paused = world.local.readChain(chainId)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pausedBy, 'blocked')
  const result = world.engine.clearBlocker({ chainId })
  assert.equal(result.status, 'active', 'the chain stayed paused after its blocker was cleared')
  const resumed = world.local.readChain(chainId)
  assert.equal(resumed.pausedBy, null)
  assert.equal(resumed.lastError, null)
  world.engine.clearChainTimers(resumed)
})

await checkAsync('K14: a head nudged without progress since the last nudge waits 1, then 2 minutes for the next; progress starts the count again', async () => {
  const world = fakeWorld({ goalService: false, autoContinue: true, maxAutoContinues: 20 })
  const chainId = world.chain.chainId
  const stats = world.engine.statsFor('session-old')
  const nudge = () => world.engine.maybeAutoContinue(world.local.readChain(chainId), world.local, world.oldAgent, stats)
  const nudges = () => world.calls.filter(call => /<relay_continue>/.test(call.text ?? '')).length
  nudge()
  assert.equal(nudges(), 1)
  nudge()
  assert.equal(nudges(), 1, 'nothing changed: the next nudge waits a minute')
  stats.lastContinueAt = Date.now() - 61_000
  nudge()
  assert.equal(nudges(), 2, 'a minute later it goes')
  stats.lastContinueAt = Date.now() - 61_000
  nudge()
  assert.equal(nudges(), 2, 'the second wait is two minutes')
  world.local.appendProgress(chainId, '- worked on F001')
  nudge()
  assert.equal(nudges(), 3, 'progress since the last nudge: no wait')
  assert.equal(stats.continueStreak, 0)
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('K16: the plugin appends to PROGRESS.md: a line the session appended itself meanwhile stays, and a missing final newline is supplied', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const path = world.local.paths(chainId).progress
  writeFileSync(path, '# PROGRESS\n- session line without newline')
  world.engine.checkpoint({ agent: world.oldAgent, note: 'plugin note' })
  appendFileSync(path, '- appended by the session with the shell\n')
  world.local.appendProgress(chainId, '- second plugin line')
  const text = readFileSync(path, 'utf8')
  assert.match(text, /- session line without newline\n- \[[^\]]+\] plugin note\n- appended by the session with the shell\n- second plugin line\n$/, text)
})

await checkAsync('K8: while the head\'s window is gone no handoff is decided, even a ready one; it is noted once, and judging resumes when it is back', async () => {
  const world = fakeWorld()
  world.setRatio(0.6)
  await world.engine.evaluate(world.oldAgent)
  world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  let gone = true
  world.engine.headGone = () => gone
  await world.engine.evaluate(world.oldAgent)
  await world.engine.evaluate(world.oldAgent)
  const audit = () => world.local.readAudit(world.chain.chainId, 1000)
  assert.equal(world.calls.some(call => call.kind === 'create'), false, 'no leg is opened for a window that is gone')
  assert.equal(audit().filter(record => record.kind === 'chain.head-gone').length, 1)
  gone = false
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'), 'back: the ready handoff goes ahead')
  world.engine.dispose()
})

await checkAsync('clearing the auto-continue limit grants a new budget', async () => {
  const world = fakeWorld({ goalService: false, autoContinue: true, maxAutoContinues: 2 })
  const chainId = world.chain.chainId
  const stats = world.engine.statsFor('session-old')
  stats.autoContinues = 2
  world.engine.maybeAutoContinue(world.local.readChain(chainId), world.local, world.oldAgent, stats)
  assert.match(world.local.readChain(chainId).blocker.action, /^auto-continue limit/)
  world.engine.clearBlocker({ chainId })
  assert.equal(stats.autoContinues, 0, 'the same blocker would be recorded again on the next idle')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('a goal-owned blocker cannot be cleared from the panel', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.local.update(chainId, record => {
    record.blocker = { kind: 'external', who: 'human', action: 'goal blocked: round cap reached' }
  })
  assert.throws(
    () => world.engine.clearBlocker({ chainId }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
  assert.notEqual(world.local.readChain(chainId).blocker, null)
})

await checkAsync('K15: every checkpoint refreshes the plugin\'s block of HANDOFF.md, once, keeping the session\'s text; it does not make a stale brief fresh', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const before = world.engine.detail(chainId).handoffFreshness
  world.engine.checkpoint({ agent: world.oldAgent, note: 'first note' })
  world.engine.checkpoint({ agent: world.oldAgent, note: 'second note' })
  const text = world.local.readHandoff(chainId)
  assert.equal(text.match(/<!-- relay:auto -->/g)?.length, 1, text)
  assert.match(text, /relay:state/, 'the session\'s brief is still there')
  assert.match(text, /Progress: 0\/1 features passing/)
  assert.match(text, /Next unassigned feature: F001/)
  assert.match(text, /\] second note/)
  assert.deepEqual(world.engine.detail(chainId).handoffFreshness, before, 'the plugin\'s writing is not the session\'s')
  // The session rewrites its part around the block: the next refresh keeps what it wrote.
  writeFileSync(world.local.paths(chainId).handoff, text.replace('relay:state', 'relay:state edited by the session'))
  world.engine.checkpoint({ agent: world.oldAgent, note: 'third note' })
  const after = world.local.readHandoff(chainId)
  assert.match(after, /relay:state edited by the session/)
  assert.match(after, /\] third note/)
  assert.equal(after.match(/<!-- relay:auto -->/g)?.length, 1)
})

await checkAsync('chain detail reports whether the handoff brief is fresh', async () => {
  const world = fakeWorld()
  const freshness = world.engine.detail(world.chain.chainId).handoffFreshness
  assert.equal(typeof freshness.fresh, 'boolean')
  world.local.writeHandoff(world.chain.chainId, 'no state block here')
  assert.deepEqual(world.engine.detail(world.chain.chainId).handoffFreshness, { fresh: false, reason: 'missing' })
})

await checkAsync('clearing a blocker keeps an unrelated pause', async () => {
  const world = fakeWorld()
  world.local.update(world.chain.chainId, record => {
    record.status = 'paused'
    record.lastError = 'flush failed'
  })
  world.engine.checkpoint({ agent: world.oldAgent, blocker: null })
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.lastError, 'flush failed')
})

await checkAsync('a code blocker does not pause the chain', async () => {
  const world = fakeWorld()
  const result = world.engine.checkpoint({
    agent: world.oldAgent,
    blocker: { kind: 'code', action: 'fix the parser first' },
  })
  assert.equal(result.paused, false)
  assert.equal(result.blocker.who, 'model')
})

check('relay_recall forwards the query to the engine', () => {
  const registered = new Map()
  registerTools(
    { tools: { register: definition => registered.set(definition.name, definition) } },
    {
      recall: input => ({ ok: true, total: 1, matches: [{ file: 'traps.md', line: 2, text: input.query }] }),
    },
  )
  const definition = registered.get('relay_recall')
  const exec = { agent: { session: { header: {} } } }
  const result = definition.execute({ query: 'crlf script' }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.matches[0].file, 'traps.md')
  assert.equal(definition.execute({ query: '  ' }, exec).code, 'invalid_arguments')
})

check('GitHub #88: the blocker action names the panel\'s reopen of a group among the actions that exist', () => {
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, { checkpoint: () => ({ ok: true }) })
  const action = registered.get('relay_checkpoint').parameters.properties.blocker.properties.action.description
  assert.match(action, /「重开组 G2」/)
})

await checkAsync('relay_checkpoint refuses weak evidence and unexplained additions', async () => {
  const registered = new Map()
  const ctx = { tools: { register: definition => registered.set(definition.name, definition) } }
  registerTools(ctx, { checkpoint: () => ({ ok: true }) })
  const definition = registered.get('relay_checkpoint')
  const exec = { agent: { session: { header: {} } } }

  const weak = await definition.execute({ features: [{ id: 'F001', passes: true, evidence: 'all green' }] }, exec)
  assert.equal(weak.code, 'evidence_too_weak')

  const strong = await definition.execute({
    features: [{ id: 'F001', passes: true, evidence: 'node test/smoke.mjs -> exit 0, 13/13 passed' }],
  }, exec)
  assert.equal(strong.ok, true)

  // 任何技术栈的结果形态都要能过：比例、退出码、构建结论、中文结论
  for (const evidence of [
    'pytest -q -> 41 passed, 2 skipped',
    'go test ./... -> ok  6 packages, 0 failures',
    'mvn -B verify -> BUILD SUCCESS, 0 errors',
    'cargo test -> test result: ok. 18 passed',
    'gradle check -> 3/3 tasks passed',
    '验证脚本 -> 通过 23/23',
    'tsc --noEmit -> exit 0, 0 errors',
  ]) {
    const accepted = await definition.execute({ features: [{ id: 'F001', passes: true, evidence }] }, exec)
    assert.equal(accepted.ok, true, `evidence should be accepted: ${evidence}`)
  }

  const unreasoned = await definition.execute({ addFeatures: [{ id: 'F002', title: 'new' }] }, exec)
  assert.equal(unreasoned.code, 'missing_reason')

  const vague = await definition.execute({ blocker: { kind: 'external' } }, exec)
  assert.equal(vague.code, 'invalid_arguments')

  // requireStrongEvidence=false：只要求长度与数字，不要求结果标记
  const relaxed = new Map()
  registerTools(
    { tools: { register: definition => relaxed.set(definition.name, definition) } },
    { checkpoint: () => ({ ok: true }), config: { requireStrongEvidence: false } },
  )
  const loose = relaxed.get('relay_checkpoint')
  const accepted = await loose.execute({ features: [{ id: 'F001', passes: true, evidence: '手工走查过一遍，确认没问题' }] }, exec)
  assert.equal(accepted.ok, true)
  // 强模式下这类散文证据仍然被拒
  const prose = await definition.execute({ features: [{ id: 'F001', passes: true, evidence: '手工走查过一遍，确认没问题' }] }, exec)
  assert.equal(prose.code, 'evidence_too_weak')
})

check('relay_status sends a compact summary instead of the panel payload', () => {
  const registered = new Map()
  const long = 'x'.repeat(400)
  const chain = {
    chainId: 'chain-1', title: 'demo', objective: long, cwd: '/w', status: 'active', mode: 'cluster',
    featuresTotal: 3, featuresDone: 1, currentSessionId: 's-head', currentRole: 'worker', sessions: 3,
    handoffCount: 1, maxHandoffs: 32, launchPending: false, blocker: null, pausedBy: null, lastError: long,
    coveragePartial: 0, stall: null, handoffPending: false, updatedAt: '2026-01-01T00:00:00.000Z',
    jobs: { running: 1, labels: [long] },
    conflicts: [{ chainId: 'chain-2', title: 'other', paths: ['src/a'], features: { mine: ['F001'], other: ['F002'] } }],
    sessionsDetail: [
      { sessionId: 's-head', role: 'worker', retiredAt: null, running: true, loaded: true, pressureRatio: 0.1, peakRatio: 0.2, compactions: 0, parentSessionId: null },
      { sessionId: 's-old', role: 'initializer', retiredAt: '2026-01-01', running: false, loaded: true, pressureRatio: 0.5, peakRatio: 0.5, compactions: 0, parentSessionId: null },
      { sessionId: 's-w1', role: 'worker', retiredAt: null, running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.3, compactions: 0, parentSessionId: 's-old' },
    ],
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
  }
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, { status: () => [chain] })
  const result = registered.get('relay_status').execute({}, { agent: { session: { header: {} } } })
  assert.equal(result.ok, true)
  const compact = result.chains[0]
  assert.equal(compact.progress, '1/3')
  assert.equal(compact.mode, 'cluster')
  assert.ok(compact.objective.length <= 121, 'the objective is clipped')
  assert.ok(compact.lastError.length <= 301, 'the error is clipped')
  assert.ok(compact.jobs.labels[0].length <= 121, 'a job label is clipped')
  assert.equal(compact.retiredSessions, 1)
  assert.deepEqual(compact.sessionsDetail.map(session => session.sessionId), ['s-head', 's-w1'], 'retired legs are summarized')
  assert.ok(JSON.stringify(compact).length < 2000, `the compact payload must stay small, got ${JSON.stringify(compact).length}`)
})

check('relay_audit defaults to a bounded window and clips long details, with a full override', () => {
  const registered = new Map()
  const records = Array.from({ length: 30 }, (_, index) => ({
    at: '2026-01-01T00:00:00.000Z',
    kind: 'feature.passed',
    actor: 'session-x',
    detail: { id: `F${index}`, evidence: 'e'.repeat(1000) },
  }))
  let seenLimit = null
  const engine = {
    resolveChain: () => ({ chain: { chainId: 'chain-1' } }),
    audit: (_chainId, limit) => { seenLimit = limit; return records.slice(0, limit) },
  }
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, engine)
  const definition = registered.get('relay_audit')
  const exec = { agent: { session: { header: {} } } }
  const clipped = definition.execute({}, exec)
  assert.equal(seenLimit, 20, 'the default window is 20 records')
  assert.equal(clipped.records.length, 20)
  assert.ok(clipped.records[0].detail.evidence.endsWith('…'), 'long detail strings are clipped')
  assert.ok(clipped.records[0].detail.evidence.length <= 301)
  assert.equal(clipped.records[0].truncated, true)
  assert.equal(clipped.detailTruncated, true)
  const full = definition.execute({ full: true, limit: 2 }, exec)
  assert.equal(full.records.length, 2)
  assert.equal(full.records[0].detail.evidence.length, 1000, 'full=true returns the raw detail')
  assert.equal(full.detailTruncated, undefined)
})

await checkAsync('requireHumanAcceptedCoverage=false lets partial work finish', async () => {
  const world = fakeWorld({ requireHumanAcceptedCoverage: false })
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{
      id: 'F001',
      title: 'a',
      passes: true,
      evidence: 'make check -> 12/12 passed',
      coverage: 'partial',
    }],
  })
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(result.ok, true)
})

/** Build a world for delegation checks. */
function spawnWorld(overrides = {}) {
  const config = resolveConfig({ ...LEGACY_GATES, cooldownMs: 0, ...overrides })
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-spawn-'))
  const indexHome = mkdtempSync(join(tmpdir(), 'relay-spawn-home-'))
  const local = ChainStore.forCwd(workspaceDir)
  const chain = local.create({ objective: 'delegation', cwd: workspaceDir, maxHandoffs: 4 })
  local.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'delegation',
    features: [
      { id: 'F001', title: 'done already', passes: true, evidence: 'ran true', verify: 'true' },
      { id: 'F002', title: 'second', passes: false, verify: 'node two.mjs' },
      { id: 'F003', title: 'third', passes: false, verify: 'node three.mjs' },
    ],
  })
  local.update(chain.chainId, record => {
    record.sessions.push({
      sessionId: 'session-parent',
      role: 'initializer',
      index: 0,
      joinedAt: new Date().toISOString(),
      parentSessionId: null,
    })
    record.currentSessionId = 'session-parent'
    record.status = 'active'
  })
  const calls = []
  const makeAgent = (id) => ({
    id,
    session: { id, header: { cwd: workspaceDir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) { calls.push({ kind: 'followup', sessionId: id, text: message.content[0].text }) },
    inject(message) { calls.push({ kind: 'inject', sessionId: id, text: message.content[0].text }) },
  })
  const parent = makeAgent('session-parent')
  const child = makeAgent('session-child')
  const next = makeAgent('session-next')
  const created = []
  let ratio = 0.1
  let goal
  const services = {
    agents: { get: id => (id === 'session-parent' ? parent : id === 'session-child' ? child : id === 'session-next' ? next : undefined) },
    goals: { get: agent => (agent.id === 'session-parent' ? goal : undefined) },
    sessionController: {
      async create(request) {
        created.push(request)
        return { sessionId: created.length === 1 ? 'session-child' : 'session-next' }
      },
      async prompt(request) {
        calls.push({ kind: 'prompt', sessionId: request.sessionId, text: request.content[0].text })
        return { accepted: true }
      },
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: Math.round(ratio * 1000), contextWindow: 1000 }),
      measure: () => ({ totalTokens: Math.round(ratio * 1000) }),
    },
    sessions: { flush: async () => true },
  }
  const ctx = { logger: { warn: () => {} }, get: name => services[name] }
  const engine = new RelayEngine(ctx, config, {
    chainIndex: new ChainIndex(indexHome),
    trashIndex: new ChainTrashIndex(indexHome),
    fingerprints: new ChainFingerprints(indexHome),
    seals: new SealStore(indexHome),
  })
  engine.attach(local)
  engine.members.set('session-parent', { chainId: chain.chainId, truthDir: local.truthDir })
  engine.remember(local.readChain(chain.chainId), local)
  return { engine, local, chain, parent, child, next, created, workspaceDir, calls, setGoal: value => { goal = value }, setRatio: value => { ratio = value } }
}

await checkAsync('spawn delegates features to a child session', async () => {
  const world = spawnWorld()
  world.local.writeText(world.local.paths(world.chain.chainId).traps, '# Traps\n\n- delegation trap marker\n')
  const result = await world.engine.spawn({ agent: world.parent, features: ['F002', 'F003'], workerMcp: 'relay' })
  assert.equal(result.sessionId, 'session-child')
  assert.equal(world.local.readChain(world.chain.chainId).workerMcp, 'relay', 'EFF2: the head chose the worker\'s MCP servers')
  assert.deepEqual(result.features, ['F002', 'F003'])
  const chain = world.local.readChain(world.chain.chainId)
  const child = chain.sessions.find(session => session.sessionId === 'session-child')
  assert.equal(child.parentSessionId, 'session-parent')
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.equal(features.find(feature => feature.id === 'F002').assignedSessionId, 'session-child')
  const prompt = world.calls.find(call => call.kind === 'prompt')
  assert.match(prompt.text, /<relay_delegation>/)
  assert.ok(prompt.text.includes('F002'))
  assert.match(prompt.text, /  - delegation trap marker/, 'the newest traps go in the delegation')
  // OPT2: the audit keeps how much text the worker was handed.
  const created = world.engine.audit(world.chain.chainId).find(record => record.kind === 'delegation.created')
  assert.equal(created.detail.promptChars, prompt.text.length)
})

await checkAsync('GitHub #95: a delegation that finds every session place taken waits in line, its features reserved, and opens by itself', async () => {
  const world = spawnWorld()
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  let full = 'the background sessions are 2, the limit 2 (maxConcurrentSessions)'
  controller.capacityRefusal = () => full
  const first = await world.engine.spawn({ agent: world.parent, features: ['F002'], note: 'first note' })
  assert.deepEqual([first.queued, first.position, first.features], [true, 1, ['F002']])
  assert.match(first.message, /do not work on them or delegate them again/)
  await assert.rejects(world.engine.spawn({ agent: world.parent, features: ['F002'] }), /waits in the delegation queue \(number 1\)/)
  // Behind it, even with a place free now: first in first.
  full = null
  const second = await world.engine.spawn({ agent: world.parent, features: ['F003'] })
  assert.deepEqual([second.queued, second.position], [true, 2])
  assert.deepEqual(world.engine.status().find(item => item.chainId === world.chain.chainId).delegationQueue.map(entry => entry.features), [['F002'], ['F003']])
  for (let i = 0; i < 300 && world.local.readChain(world.chain.chainId).delegationQueue !== undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(world.local.readChain(world.chain.chainId).delegationQueue, undefined, 'both opened')
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.deepEqual(['F002', 'F003'].map(id => features.find(feature => feature.id === id).assignedSessionId), ['session-child', 'session-next'])
  assert.ok(world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-child' && call.text.includes('first note')), 'the note went with it')
  const told = world.calls.filter(call => call.kind === 'followup' && call.sessionId === 'session-parent' && call.text.includes('<relay_delegation_opened>'))
  assert.equal(told.length, 2)
  const kinds = world.engine.audit(world.chain.chainId, 100).map(record => record.kind)
  assert.equal(kinds.filter(kind => kind === 'delegation.queued').length, 2)
  assert.equal(kinds.filter(kind => kind === 'delegation.dequeued').length, 2)
  assert.equal(kinds.includes('delegation.failed'), false)
})

await checkAsync('GitHub #95: a queued delegation whose features passed meanwhile is dropped; one that cannot open gives them back to the head', async () => {
  const world = spawnWorld()
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  let full = 'the limit 2 (maxConcurrentSessions)'
  controller.capacityRefusal = () => full
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  await world.engine.spawn({ agent: world.parent, features: ['F003'] })
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F002', passes: true, evidence: 'done by hand' }])
  controller.create = async () => { throw new Error('credential refused') }
  full = null
  for (let i = 0; i < 300 && world.local.readChain(world.chain.chainId).delegationQueue !== undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(world.local.readChain(world.chain.chainId).delegationQueue, undefined)
  const unqueued = world.engine.audit(world.chain.chainId, 100).filter(record => record.kind === 'delegation.unqueued').map(record => [record.detail.features, record.detail.reason])
  assert.deepEqual(unqueued, [[['F002'], 'its features pass or were taken meanwhile'], [['F003'], 'spawn failed: credential refused']])
  assert.ok(world.calls.some(call => call.kind === 'followup' && call.text.includes('<relay_delegation_not_opened>') && call.text.includes('F003')))
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === 'F003').assignedSessionId ?? null, null)
})

await checkAsync('OPT3: relay_diff on a chain with no start commit says to compare the files with the design directly', async () => {
  const world = spawnWorld()
  await assert.rejects(world.engine.diff({ agent: world.parent }), /no start commit/)
  // With one: the chain's own workspace, from its start commit.
  const cwd = world.local.readChain(world.chain.chainId).cwd
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  run('init', '-q')
  run('config', 'user.email', 't@example.com')
  run('config', 'user.name', 't')
  writeFileSync(join(cwd, 'start.txt'), 'start\n')
  run('add', 'start.txt')
  run('commit', '-q', '-m', 'start')
  const base = run('rev-parse', 'HEAD')
  world.local.update(world.chain.chainId, record => { record.baseCommit = base })
  writeFileSync(join(cwd, 'start.txt'), 'start\ndelivered\n')
  run('commit', '-q', '-am', 'deliver F002')
  const summary = await world.engine.diff({ agent: world.parent })
  assert.equal(summary.base, base)
  assert.match(summary.text, /deliver F002/)
  const file = await world.engine.diff({ agent: world.parent, path: 'start.txt' })
  assert.match(file.text, /\+delivered/)
})

await checkAsync('K32: a worker\'s blocker wakes the head with what blocks and who must act, and relay_status shows it on the worker', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.engine.checkpoint({ agent: world.child, blocked: true, blocker: { kind: 'external', who: 'human', action: 'fix the verify of F002 in the panel' }, note: 'verify runs under cmd.exe' })
  const told = world.calls.filter(call => call.sessionId === 'session-parent' && /<relay_worker_blocked>/.test(call.text ?? ''))
  assert.equal(told.length, 1, JSON.stringify(world.calls.map(call => call.text?.slice(0, 40))))
  assert.match(told[0].text, /session-child.*external.*human.*fix the verify of F002 in the panel/s)
  assert.match(told[0].text, /F002/)
  const chain = world.engine.status().find(item => item.chainId === world.chain.chainId)
  const worker = chain.sessionsDetail.find(item => item.sessionId === 'session-child')
  assert.deepEqual(worker.blocker && { kind: worker.blocker.kind, who: worker.blocker.who, action: worker.blocker.action }, { kind: 'external', who: 'human', action: 'fix the verify of F002 in the panel' })
  assert.deepEqual(worker.openFeatures, ['F002'])
  // The head clearing the chain's blocker leaves the worker's on record; the human's clear answers both.
  world.engine.checkpoint({ agent: world.parent, blocker: null })
  assert.equal(world.engine.status().find(item => item.chainId === world.chain.chainId).sessionsDetail.find(item => item.sessionId === 'session-child').blocker.kind, 'external')
  assert.equal(world.engine.clearBlocker({ chainId: world.chain.chainId }).cleared, true)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(item => item.sessionId === 'session-child').blocker, null)
})

await checkAsync('kadda eddde125: a worker\'s blocker leaves the head\'s open question and the chain running; its own clear leaves the head\'s', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const question = { kind: 'decision', action: 'which build for the live run?', options: ['update it', 'wait'] }
  world.engine.checkpoint({ agent: world.parent, blocker: question })
  // The worker asks its head to take its work back, blocked=true as the sessions write it.
  world.engine.checkpoint({ agent: world.child, blocked: true, blocker: { kind: 'code', action: 'head: reclaim F002 and split it' }, note: 'context near 60%' })
  let chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.blocker?.action, 'which build for the live run?', 'the worker replaced the head\'s question')
  assert.deepEqual(chain.blocker.options, ['update it', 'wait'])
  assert.equal(chain.status, 'active', `a worker's blocker paused the chain (${chain.pausedBy})`)
  assert.equal(chain.sessions.find(item => item.sessionId === 'session-child').blocker?.action, 'head: reclaim F002 and split it')
  // A worker waiting on a human, cleared from its own item: the head's question stays.
  world.engine.checkpoint({ agent: world.child, blocker: { kind: 'external', who: 'human', action: 'log in to the app' } })
  assert.equal(world.engine.clearBlocker({ chainId: world.chain.chainId, sessionId: 'session-child' }).cleared, true)
  chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.sessions.find(item => item.sessionId === 'session-child').blocker, null)
  assert.equal(chain.blocker?.action, 'which build for the live run?', 'clearing the worker\'s blocker cleared the head\'s')
  assert.equal(world.engine.clearBlocker({ chainId: world.chain.chainId, sessionId: 'session-child' }).cleared, false)
  assert.throws(() => world.engine.clearBlocker({ chainId: world.chain.chainId, sessionId: 'session-parent' }), error => error instanceof RelayError && error.code === RELAY_CODES.invalid)
})

await checkAsync('kadda eddde125: a worker waiting on its own blocker is neither nudged nor woken by an answer to another', async () => {
  const world = spawnWorld({ autoContinue: true })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.engine.checkpoint({ agent: world.child, blocker: { kind: 'external', who: 'human', action: 'log in to the app' } })
  const nudges = () => world.local.readAudit(world.chain.chainId, 1000).filter(record => record.kind === 'session.continued' && record.detail?.sessionId === 'session-child').length
  const chain = world.local.readChain(world.chain.chainId)
  const entry = chain.sessions.find(item => item.sessionId === 'session-child')
  // Idle long past stallMinutes: only its blocker holds the nudge back.
  world.engine.statsFor('session-child').idleSince = 1
  world.engine.maybeContinueWorker(chain, world.local, entry, world.child)
  assert.equal(nudges(), 0, 'a worker waiting on its blocker was nudged')
  assert.deepEqual(world.engine.wakeWorkers(world.chain.chainId, 'blocker-cleared'), [])
  assert.equal(nudges(), 0)
  // Its blocker cleared, the same wake reaches it.
  world.engine.clearBlocker({ chainId: world.chain.chainId, sessionId: 'session-child' })
  assert.ok(nudges() >= 1, 'the cleared worker was not woken')
})

await checkAsync('spawn carries the parent permission preset to the child', async () => {
  const world = spawnWorld()
  const presets = withPresets(world, { 'session-parent': 'danger-full-access' })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  assert.deepEqual(presets.switches, [{ sessionId: 'session-child', preset: 'danger-full-access' }])
})

await checkAsync('spawn refuses a feature that already passes', async () => {
  const world = spawnWorld()
  await assert.rejects(
    () => world.engine.spawn({ agent: world.parent, features: ['F001'] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
})

await checkAsync('spawn refuses a feature already delegated', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  await assert.rejects(
    () => world.engine.spawn({ agent: world.parent, features: ['F002'] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
})

await checkAsync('spawn refuses a session that is not the chain head', async () => {
  const world = spawnWorld()
  const outsider = {
    id: 'session-outsider',
    session: { id: 'session-outsider', header: { cwd: world.chain.cwd } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  await assert.rejects(
    () => world.engine.spawn({ agent: outsider, features: ['F002'] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.notFound,
  )
})

await checkAsync('sessionView rediscovers a chain after a reload', async () => {
  const world = spawnWorld()
  world.engine.stores.clear()
  world.engine.members.clear()
  const view = world.engine.sessionView('session-parent')
  assert.ok(view !== undefined, 'the loaded session did not rediscover its chain')
  assert.equal(view.chain.chainId, world.chain.chainId)
  assert.equal(view.self.sessionId, 'session-parent')
})

await checkAsync('status reports the live pressure as a peak too', async () => {
  const world = spawnWorld()
  const [chain] = world.engine.status()
  assert.equal(chain.sessionsDetail.length, 1)
  assert.equal(chain.sessionsDetail[0].pressureRatio, 0.1)
  assert.ok(chain.sessionsDetail[0].peakRatio >= 0.1, 'peakRatio ignored the loaded session\'s pressure')
})

await checkAsync('the list, the detail, and the session tab agree on a session peak', async () => {
  const world = spawnWorld()
  const [listed] = world.engine.status()
  const detailed = world.engine.detail(world.chain.chainId).sessions[0]
  const viewed = world.engine.sessionView('session-parent').self
  assert.equal(listed.sessionsDetail[0].peakRatio, 0.1)
  assert.equal(detailed.peakRatio, 0.1, 'the detail peak ignored the live reading')
  assert.equal(viewed.peakRatio, 0.1, 'the session tab peak ignored the live reading')
})

await checkAsync('sessionView reports parent, children, and owned features', async () => {
  const world = spawnWorld()
  world.setGoal({ phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 16 })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const parentView = world.engine.sessionView('session-parent')
  assert.equal(parentView.chain.chainId, world.chain.chainId)
  assert.equal(parentView.parent, null)
  assert.equal(parentView.children.length, 1)
  assert.equal(parentView.children[0].sessionId, 'session-child')
  assert.deepEqual(parentView.children[0].features, ['F002'])
  assert.deepEqual(parentView.children[0].featureList, [{ id: 'F002', title: 'second', passes: false }])
  assert.deepEqual(parentView.openFeatures.map(feature => feature.id), ['F001', 'F003'])
  assert.equal(parentView.self.index, 0)
  assert.deepEqual(parentView.self.goal, {
    phase: 'active',
    activation: 'armed',
    roundsStarted: 2,
    maxGoalRounds: 16,
    blockedCode: null,
    blockedMessage: null,
  })
  const childView = world.engine.sessionView('session-child')
  assert.equal(childView.parent.sessionId, 'session-parent')
  assert.equal(childView.children.length, 0)
  assert.deepEqual(childView.assignedFeatures.map(feature => feature.id), ['F002'])
  assert.equal(childView.self.goal, null)
  assert.equal(world.engine.sessionView('session-unknown'), undefined)
})

await checkAsync('audit records chain lifecycle, delegations, and feature changes', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.engine.checkpoint({
    agent: world.parent,
    chainId: world.chain.chainId,
    features: [{ id: 'F002', passes: true, evidence: 'ran node two.mjs, exit 0, 3 checks' }],
  })
  const records = world.engine.audit(world.chain.chainId, 50)
  const kinds = records.map(record => record.kind)
  assert.ok(kinds.includes('delegation.created'), `expected delegation.created, got ${kinds.join(',')}`)
  assert.ok(kinds.includes('feature.assigned'), `expected feature.assigned, got ${kinds.join(',')}`)
  assert.ok(kinds.includes('feature.passed'), `expected feature.passed, got ${kinds.join(',')}`)
  const passed = records.find(record => record.kind === 'feature.passed')
  assert.equal(passed.detail.id, 'F002')
  assert.equal(passed.actor, 'session-parent')
  for (const record of records) {
    assert.equal(typeof record.at, 'string', 'every audit record needs a timestamp')
    assert.equal(typeof record.kind, 'string', 'every audit record needs a kind')
  }
})

check('readAudit keeps valid lines and skips a truncated one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-audit-'))
  const local = ChainStore.forCwd(dir)
  const chain = local.create({ objective: 'audit', cwd: dir })
  const path = local.paths(chain.chainId).audit
  writeFileSync(path, `{"not":"closed"\n${JSON.stringify({ at: new Date().toISOString(), kind: 'ok' })}\n`)
  const records = local.readAudit(chain.chainId, 10)
  assert.equal(records.length, 1)
  assert.equal(records[0].kind, 'ok')
  local.appendAudit(chain.chainId, { kind: 'second', actor: 'session-x' })
  const later = local.readAudit(chain.chainId, 1)
  assert.equal(later.length, 1)
  assert.equal(later[0].kind, 'second')
  assert.equal(later[0].actor, 'session-x')
})

// --- first batch: caller gates, acceptance, fingerprint, timers ---

await checkAsync('a session outside the chain cannot write to it', async () => {
  const world = fakeWorld()
  const outsider = {
    id: 'session-outsider',
    session: { id: 'session-outsider', header: { cwd: world.chain.cwd } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
  }
  assert.throws(
    () => world.engine.checkpoint({ agent: outsider, chainId: world.chain.chainId, note: 'x' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.notMember,
  )
  assert.throws(
    () => world.engine.finish({ agent: outsider, chainId: world.chain.chainId, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.notMember,
  )
  assert.throws(
    () => world.engine.setPaused({ agent: outsider, chainId: world.chain.chainId, paused: true }),
    error => error instanceof RelayError && error.code === RELAY_CODES.notMember,
  )
  await assert.rejects(
    () => world.engine.handoffNow({ agent: outsider, chainId: world.chain.chainId }),
    error => error instanceof RelayError && error.code === RELAY_CODES.notMember,
  )
})

await checkAsync('a retired session is read-only', async () => {
  const world = fakeWorld()
  world.local.update(world.chain.chainId, record => {
    const session = record.sessions.find(entry => entry.sessionId === 'session-old')
    session.retiredAt = new Date().toISOString()
  })
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, note: 'late', ready: true }),
    error => error instanceof RelayError && error.code === RELAY_CODES.retired,
  )
  assert.throws(
    () => world.engine.finish({ agent: world.oldAgent, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.retired,
  )
  // GitHub #49: the refusal says what the human can still do in the pane, and that a pause does not stop a running turn.
  assert.throws(
    () => world.engine.setPaused({ agent: world.oldAgent, paused: true }),
    error => error.code === RELAY_CODES.retired && /is retired; this chain is read-only for it \(its current session is session-\w+\)/.test(error.message) && /概览 tab/.test(error.message) && /nothing stops a turn already running/.test(error.message) && /待办 tab/.test(error.message),
  )
})

await checkAsync('a delegated worker only writes its own features', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  assert.throws(
    () => world.engine.finish({ agent: world.child, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.workerReadOnly,
  )
  assert.throws(
    () => world.engine.setPaused({ agent: world.child, chainId: world.chain.chainId, paused: true }),
    error => error instanceof RelayError && error.code === RELAY_CODES.workerReadOnly,
  )
  const own = world.engine.checkpoint({
    agent: world.child,
    features: [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3 checks' }],
  })
  assert.equal(own.chainId, world.chain.chainId)
  assert.throws(
    () => world.engine.checkpoint({ agent: world.child, features: [{ id: 'F003', notes: 'not mine' }] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.workerReadOnly,
  )
  assert.throws(
    () => world.engine.checkpoint({ agent: world.child, ready: true }),
    error => error instanceof RelayError && error.code === RELAY_CODES.workerReadOnly,
  )
  assert.throws(
    () => world.engine.checkpoint({ agent: world.child, features: [{ id: 'F002', assignedSessionId: null }] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.workerReadOnly,
  )
})

await checkAsync('the model cannot write acceptedBy itself', async () => {
  const world = fakeWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const definition = registered.get('relay_checkpoint')
  const result = await definition.execute({
    features: [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed', acceptedBy: 'human' }],
  }, { agent: world.oldAgent })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'invalid_arguments')
  assert.throws(
    () => world.engine.checkpoint({
      agent: world.oldAgent,
      features: [{ id: 'F001', acceptedBy: 'human' }],
    }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
  )
})

check('the panel acceptance path releases partial coverage', () => {
  const world = fakeWorld({ requireHumanAcceptedCoverage: true })
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: true, evidence: 'npm test -> exit 0, 3/3 passed', verify: 'npm test', coverage: 'partial' }],
  })
  world.engine.freezeFeatures(world.local.readChain(world.chain.chainId), world.local, 'test')
  const refused = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(refused.ok, false, 'partial coverage must not finish before acceptance')
  const remote = new RelayRemote(world.engine)
  // Revoking puts the gate back; a finished chain is terminal, so the revoke is checked first.
  remote.acceptCoverage(world.chain.chainId, 'F001', true)
  remote.acceptCoverage(world.chain.chainId, 'F001', false)
  const revoked = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(revoked.ok, false)
  remote.acceptCoverage(world.chain.chainId, 'F001', true)
  const accepted = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(accepted.ok, true)
})

check('finish refuses a deleted, renamed, or unannounced feature', () => {
  const world = fakeWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [
      { id: 'F001', title: 'a', passes: false },
      { id: 'F002', title: 'b', passes: false },
    ],
  })
  world.engine.freezeFeatures(world.local.readChain(world.chain.chainId), world.local, 'test')
  const deleted = world.local.readFeatures(world.chain.chainId)
  deleted.features = deleted.features.filter(feature => feature.id !== 'F002')
  world.local.writeFeatures(world.chain.chainId, deleted)
  assert.throws(
    () => world.engine.finish({ agent: world.oldAgent, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.drift,
  )
  const renamed = world.local.readFeatures(world.chain.chainId)
  renamed.features.push({ id: 'F002', title: 'renamed', passes: false })
  renamed.features[1].title = 'renamed by hand'
  world.local.writeFeatures(world.chain.chainId, renamed)
  assert.throws(
    () => world.engine.finish({ agent: world.oldAgent, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.drift,
  )
  const added = world.local.readFeatures(world.chain.chainId)
  added.features[1].title = 'b'
  added.features.push({ id: 'F003', title: 'sneaked in', passes: false })
  world.local.writeFeatures(world.chain.chainId, added)
  assert.throws(
    () => world.engine.finish({ agent: world.oldAgent, evidence: 'done' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.drift,
  )
})

check('checkpoint refuses a drifted feature list', () => {
  const world = fakeWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: false }, { id: 'F002', title: 'b', passes: false }],
  })
  world.engine.freezeFeatures(world.local.readChain(world.chain.chainId), world.local, 'test')
  const document = world.local.readFeatures(world.chain.chainId)
  document.features[1].title = 'renamed by hand'
  world.local.writeFeatures(world.chain.chainId, document)
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, features: [{ id: 'F001', notes: 'x' }] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.drift,
  )
})

check('finish re-checks evidence for every passing feature', () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: true, evidence: 'looks fine', verify: 'npm test', coverage: 'full' }],
  })
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(result.ok, false)
  assert.equal(result.code, RELAY_CODES.incomplete)
  assert.equal(result.features[0].id, 'F001')
})

await checkAsync('a wrap-up deadline hands off without a ready checkpoint', async () => {
  const world = fakeWorld()
  world.engine.config.wrapupTimeoutMinutes = 0.005
  world.setRatio(0.55)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the wrap-up deadline did not hand off')
  world.engine.dispose()
})

await checkAsync('a cooled-down evaluation is retried instead of dropped', async () => {
  const world = fakeWorld({ cooldownMs: 200 })
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  // K34: the cooldown counts from the last evaluation; a first one slowed past cooldownMs by a busy machine must not
  // turn the second into an immediate one.
  world.engine.statsFor('session-old').lastEvaluatedAt = Date.now()
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'the cooled check ran immediately')
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the cooled check was never retried')
  world.engine.dispose()
})

await checkAsync('the initializer freezes the list on its first checkpoint', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-start-home-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-start-ws-'))
  const agent = {
    id: 'session-initial',
    session: { id: 'session-initial', header: { cwd: workspaceDir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  const services = {
    agents: { get: id => (id === 'session-initial' ? agent : undefined) },
    sessions: { flush: async () => true },
  }
  const engine = new RelayEngine(
    { logger: { warn: () => {} }, get: name => services[name] },
    resolveConfig({}),
    { chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home) },
  )
  const started = engine.start({ agent, objective: 'freeze me' })
  assert.equal(engine.findChain(started.chainId).chain.status, 'initializing')
  const store = engine.storeFor(engine.findChain(started.chainId).store.truthDir)
  store.writeFeatures(started.chainId, {
    version: 1,
    objective: 'freeze me',
    features: [{ id: 'F001', title: 'one', passes: false }],
  })
  // OPT21 (on by default): no acceptance item, no freeze; nothing is written.
  const refused = engine.checkpoint({ agent, features: [{ id: 'F001', notes: 'listed' }] })
  assert.equal(refused.code, 'acceptance_missing')
  assert.match(refused.message, /missing on F001/)
  assert.equal(engine.findChain(started.chainId).chain.status, 'initializing')
  assert.equal(engine.fingerprints.get(started.chainId), undefined)
  store.writeFeatures(started.chainId, {
    version: 1,
    objective: 'freeze me',
    features: [{ id: 'F001', title: 'one', passes: false, acceptance: ['GET /one returns 200', 'works'] }],
  })
  const frozen = engine.checkpoint({ agent, features: [{ id: 'F001', notes: 'listed' }] })
  assert.equal(engine.findChain(started.chainId).chain.status, 'active')
  // OPT28: the freezing checkpoint points out a vague item, without refusing.
  assert.deepEqual(frozen.vagueAcceptance, [{ id: 'F001', item: 'works' }])
  assert.equal(engine.checkpoint({ agent, note: 'later' }).vagueAcceptance, undefined, 'only once, at the freeze')
  assert.deepEqual(engine.fingerprints.get(started.chainId).features, [{ id: 'F001', title: 'one' }])
  // Work appended later brings its own acceptance items too.
  const appended = engine.checkpoint({ agent, addFeatures: [{ id: 'F002', title: 'two' }], reason: 'found later' })
  assert.equal(appended.code, 'acceptance_missing')
  assert.match(appended.message, /missing on F002/)
  const added = engine.checkpoint({ agent, addFeatures: [{ id: 'F002', title: 'two', acceptance: ['GET /two returns 200', 'should handle all edge cases'] }], reason: 'found later' })
  assert.equal(added.code, undefined)
  assert.deepEqual(added.vagueAcceptance, [{ id: 'F002', item: 'should handle all edge cases' }])
  engine.dispose()
})

await checkAsync('a reload re-attaches the wrap-up deadline', async () => {
  const world = fakeWorld()
  world.engine.config.wrapupTimeoutMinutes = 0.005
  world.setRatio(0.55)
  await world.engine.evaluate(world.oldAgent)
  world.engine.dispose()
  const restarted = world.rebuild()
  restarted.config.wrapupTimeoutMinutes = 0.005
  restarted.scheduleWrapupDeadline(world.oldAgent)
  assert.ok(restarted.timers.has('session-old'), 'the reload did not re-attach the deadline')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.ok(world.calls.some(call => call.kind === 'create'), 'the reloaded deadline did not hand off')
  restarted.dispose()
})

check('pausing a chain clears its pending re-checks', () => {
  const world = fakeWorld()
  world.engine.scheduleEvaluate('session-old', 60_000)
  assert.ok(world.engine.timers.has('session-old'))
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  assert.equal(world.engine.timers.has('session-old'), false)
  world.engine.dispose()
})

// --- second batch: handoff robustness ---

await checkAsync('a stale brief forces a wrap-up before a compaction handoff', async () => {
  const world = fakeWorld({ hardCompactions: 2 })
  world.local.writeHandoff(world.chain.chainId, 'Not written yet')
  world.engine.noteCompaction('session-old')
  world.engine.noteCompaction('session-old')
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'handed off with a stale brief')
})

await checkAsync('a compaction handoff waits out the stale grace', async () => {
  const world = fakeWorld({ hardCompactions: 2, staleHandoffMinutes: 5 })
  world.local.writeHandoff(world.chain.chainId, 'Not written yet')
  world.local.update(world.chain.chainId, record => {
    record.wrapupAt = new Date(Date.now() - 10_000).toISOString()
  })
  world.engine.noteCompaction('session-old')
  world.engine.noteCompaction('session-old')
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'handed off before the stale grace')
  world.engine.dispose()
})

await checkAsync('a stale handoff is forced with a warning after the grace', async () => {
  const world = fakeWorld({ staleHandoffMinutes: 1, wrapupTimeoutMinutes: 10 })
  world.local.writeHandoff(world.chain.chainId, 'Not written yet')
  world.local.update(world.chain.chainId, record => {
    record.wrapupAt = new Date(Date.now() - 2 * 60_000).toISOString()
  })
  await world.engine.evaluate(world.oldAgent)
  const prompt = world.calls.find(call => call.kind === 'prompt')
  assert.ok(prompt !== undefined, 'the stale grace did not hand off')
  assert.match(prompt.text, /WARNING: the previous HANDOFF\.md is stale/)
  const decision = world.local.readAudit(world.chain.chainId, 50)
    .find(record => record.kind === 'supervisor.decision' && record.detail.action === 'handoff')
  assert.equal(decision.detail.reason, 'stale')
})

await checkAsync('GitHub #73: a session holding a relay_lock is not handed off as stale; released, it is', async () => {
  const world = fakeWorld({ staleHandoffMinutes: 1, wrapupTimeoutMinutes: 10 })
  world.local.writeHandoff(world.chain.chainId, 'Not written yet')
  world.local.update(world.chain.chainId, record => {
    record.wrapupAt = new Date(Date.now() - 2 * 60_000).toISOString()
  })
  const held = world.engine.lock({ agent: world.oldAgent, chainId: world.chain.chainId, action: 'acquire', name: 'deploy', leaseMinutes: 2 })
  assert.equal(held.held, true, JSON.stringify(held))
  // GitHub #82 E-F12: the re-check waits for a real deadline, not every second.
  const delays = []
  const schedule = world.engine.scheduleEvaluate.bind(world.engine)
  world.engine.scheduleEvaluate = (id, delay) => { delays.push(delay); return schedule(id, delay) }
  await world.engine.evaluate(world.oldAgent)
  assert.ok(delays.at(-1) > 100_000, 'under the lock: not a second: ' + delays.at(-1))
  assert.ok(delays.at(-1) <= 2 * 60_000 + 2000, 'the lease end, before the wrap-up timeout: ' + delays.at(-1))
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'handed off under the lock')
  const deferred = world.local.readAudit(world.chain.chainId, 50).filter(record => record.kind === 'supervisor.decision' && record.detail.action === 'stale-deferred')
  assert.deepEqual(deferred.map(record => record.detail.locks), [['deploy']])
  world.engine.lock({ agent: world.oldAgent, chainId: world.chain.chainId, action: 'release', name: 'deploy' })
  await world.engine.evaluate(world.oldAgent)
  const handoff = () => world.local.readAudit(world.chain.chainId, 50).find(record => record.kind === 'supervisor.decision' && record.detail.action === 'handoff')
  assert.equal(handoff(), undefined, 'released: the grace starts again, for the brief to be written')
  assert.ok(delays.at(-1) > 50_000, 'released: when the new grace ends: ' + delays.at(-1))
  // A second lock is noted again.
  world.engine.lock({ agent: world.oldAgent, chainId: world.chain.chainId, action: 'acquire', name: 'deploy' })
  await world.engine.evaluate(world.oldAgent)
  world.engine.lock({ agent: world.oldAgent, chainId: world.chain.chainId, action: 'release', name: 'deploy' })
  assert.equal(world.local.readAudit(world.chain.chainId, 50).filter(record => record.detail?.action === 'stale-deferred').length, 2)
  const seen = Date.now()
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.engine.statsFor(world.oldAgent.id).staleLockSeenAt >= seen, 'the grace runs from when the release is seen')
  assert.equal(handoff(), undefined)
  world.engine.statsFor(world.oldAgent.id).staleLockSeenAt -= 2 * 60_000
  await world.engine.evaluate(world.oldAgent)
  assert.equal(handoff()?.detail.reason, 'stale', 'the grace over, still stale: handed off')
  world.engine.dispose()
})

await checkAsync('a stale brief waits out the grace even when pressure is high', async () => {
  const world = fakeWorld({ staleHandoffMinutes: 5, wrapupTimeoutMinutes: 10, handoffRatio: 0.6 })
  world.local.writeHandoff(world.chain.chainId, 'Not written yet')
  world.local.update(world.chain.chainId, record => {
    record.wrapupAt = new Date().toISOString()
  })
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'pressure bypassed the stale grace')
  assert.ok(world.engine.timers.has('session-old'), 'no re-check was scheduled for the grace')
  world.engine.dispose()
})

await checkAsync('the handoff cap pauses even when external blockers do not', async () => {
  const world = fakeWorld({ pauseOnExternalBlocker: false, maxHandoffs: 1 })
  world.local.update(world.chain.chainId, record => {
    record.handoffCount = 1
    record.maxHandoffs = 1
  })
  await assert.rejects(
    () => world.engine.handoff(world.local.readChain(world.chain.chainId), world.oldAgent, 'manual', world.local),
    error => error instanceof RelayError && error.code === RELAY_CODES.limit,
  )
  const after = world.local.readChain(world.chain.chainId)
  assert.equal(after.status, 'paused')
  assert.equal(after.pausedBy, 'handoff-limit')
})

await checkAsync('reconciling a pending handoff stops the old head from acting', async () => {
  const world = fakeWorld()
  world.local.update(world.chain.chainId, record => {
    record.sessions.push({
      sessionId: 'session-new',
      role: 'worker',
      index: 1,
      joinedAt: new Date().toISOString(),
      parentSessionId: null,
      compactions: 0,
    })
    record.pendingHandoff = { sessionId: 'session-new', createdAt: new Date().toISOString(), reason: 'manual' }
  })
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.currentSessionId, 'session-new')
  assert.equal(chain.pendingHandoff, null)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0)
})

await checkAsync('a handoff does not shrink a durable compaction count', async () => {
  const world = fakeWorld()
  world.local.update(world.chain.chainId, record => {
    record.sessions.find(session => session.sessionId === 'session-old').compactions = 3
  })
  const restarted = world.rebuild()
  await restarted.handoff(world.local.readChain(world.chain.chainId), world.oldAgent, 'manual', world.local)
  const after = world.local.readChain(world.chain.chainId).sessions
    .find(session => session.sessionId === 'session-old').compactions
  assert.equal(after, 3)
})

await checkAsync('manual handoff is refused while the session is running', async () => {
  const world = fakeWorld()
  world.oldAgent.status = 'running'
  await assert.rejects(
    () => world.engine.handoffNow({ agent: world.oldAgent, chainId: world.chain.chainId }),
    error => error instanceof RelayError && error.code === RELAY_CODES.busy,
  )
  world.oldAgent.status = 'idle'
})

await checkAsync('a failed handoff reuses the pending session on retry', async () => {
  const world = fakeWorld()
  const controller = world.engine.ctx.get('sessionController')
  const originalPrompt = controller.prompt
  controller.prompt = async () => { throw new Error('flush failed') }
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.local.readChain(world.chain.chainId).pendingHandoff !== null)
  controller.prompt = originalPrompt
  const result = await world.engine.handoff(world.local.readChain(world.chain.chainId), world.oldAgent, 'checkpoint', world.local)
  assert.equal(result.newSessionId, 'session-new', 'the retry created a second session instead of reusing the pending one')
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
})

await checkAsync('GitHub #85: a handoff that finds every session place taken waits without pausing the chain and goes through once one frees', async () => {
  const world = fakeWorld()
  world.engine.featureReviewRetryMs = 20
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create.bind(controller)
  const full = '后台会话已有 4 个在运行，再开 1 个会超过上限 4（maxConcurrentSessions）。等已有会话结束，或在设置里调高上限。'
  let refusals = 3
  controller.create = async request => {
    if (refusals > 0) { refusals -= 1; throw new Error(full) }
    return create(request)
  }
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  world.engine.statsFor('session-old').ready = true
  await world.engine.evaluate(world.oldAgent)
  const waiting = world.local.readChain(world.chain.chainId)
  assert.equal(waiting.status, 'active', 'not paused')
  assert.equal(waiting.pausedBy ?? null, null)
  assert.equal(waiting.lastError ?? null, null, 'no error card')
  assert.equal(waiting.currentSessionId, 'session-old')
  assert.equal(world.engine.prioritySlotWaiting(), true, 'feature reviews let it go first')
  for (let i = 0; i < 300 && world.local.readChain(world.chain.chainId).currentSessionId !== 'session-new'; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refusals, 0)
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-new', 'retried by itself once a place freed')
  const kinds = world.engine.audit(world.chain.chainId).map(record => record.kind)
  assert.deepEqual(['handoff.started', 'handoff.waiting', 'handoff.failed', 'handoff.completed'].map(kind => kinds.filter(item => item === kind).length), [1, 1, 0, 1])
  assert.equal(world.engine.prioritySlotWaiting(), false)

  // A press in the pane is answered at once; the chain is not paused either.
  const pressed = fakeWorld()
  pressed.engine.ctx.get('sessionController').create = async () => { throw new Error(full) }
  await assert.rejects(() => pressed.engine.handoff(pressed.local.readChain(pressed.chain.chainId), pressed.oldAgent, 'manual', pressed.local), /maxConcurrentSessions/)
  assert.equal(pressed.local.readChain(pressed.chain.chainId).status, 'active')
  assert.equal(pressed.engine.prioritySlotWaiting(), false)

  // Any other refusal still pauses the chain as before.
  const broken = fakeWorld()
  broken.engine.ctx.get('sessionController').create = async () => { throw new Error('credential refused') }
  await assert.rejects(() => broken.engine.handoff(broken.local.readChain(broken.chain.chainId), broken.oldAgent, 'checkpoint', broken.local))
  assert.equal(broken.local.readChain(broken.chain.chainId).pausedBy, 'handoff-failed')
})

await checkAsync('GitHub #85: relay_status shows a group that did not open but whose features others passed or took on as taken-over', async () => {
  const plan = { groups: [{ id: 'G2', features: ['F1', 'F2'] }, { id: 'G3', features: ['F3'] }], results: [{ id: 'G2', launched: false, reason: 'spawn failed' }, { id: 'G3', launched: false, reason: 'spawn failed' }] }
  const document = { features: [{ id: 'F1', passes: true }, { id: 'F2', passes: false, assignedSessionId: 'relay-w' }, { id: 'F3', passes: false, assignedSessionId: null }] }
  assert.deepEqual(groupsOf(plan, document).map(group => group.state), ['taken-over', 'failed'])
  assert.deepEqual(groupsOf(plan).map(group => group.state), ['failed', 'failed'])
})

await checkAsync('the handoff limit pauses the chain instead of failing it', async () => {
  const world = fakeWorld({ maxHandoffs: 1 })
  world.local.update(world.chain.chainId, record => {
    record.handoffCount = 1
    record.maxHandoffs = 1
  })
  const chain = world.local.readChain(world.chain.chainId)
  await assert.rejects(
    () => world.engine.handoff(chain, world.oldAgent, 'manual', world.local),
    error => error instanceof RelayError && error.code === RELAY_CODES.limit,
  )
  const limited = world.local.readChain(world.chain.chainId)
  assert.equal(limited.status, 'paused')
  assert.equal(limited.pausedBy, 'handoff-limit')
  assert.equal(limited.blocker.kind, 'external')
  const raised = world.engine.raiseHandoffLimit({ chainId: world.chain.chainId, maxHandoffs: 5 })
  assert.equal(raised.maxHandoffs, 5)
  assert.notEqual(world.local.readChain(world.chain.chainId).status, 'paused')
})

await checkAsync('autoContinue nudges an idle chain head once', async () => {
  const world = fakeWorld({ goalService: false, autoContinue: true })
  world.setRatio(0.2)
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => /<relay_continue>/.test(call.text ?? '')))
  assert.equal(world.engine.statsFor('session-old').autoContinues, 1)
})

await checkAsync('UI13: a head evaluated for the first time after a restart starts from the continues the audit already holds', async () => {
  const world = fakeWorld({ goalService: false, autoContinue: true, maxAutoContinues: 1 })
  world.engine.record(world.local, world.chain.chainId, { kind: 'session.continued', actor: 'system', detail: { feature: 'F001', count: 1 } })
  world.setRatio(0.2)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_continue>/.test(call.text ?? '')).length, 0)
  assert.match(world.local.readChain(world.chain.chainId).blocker.action, /^auto-continue limit/)
  world.engine.clearChainTimers(world.local.readChain(world.chain.chainId))
})

await checkAsync('autoContinue stops at the configured limit', async () => {
  const world = fakeWorld({ goalService: false, autoContinue: true, maxAutoContinues: 1 })
  world.setRatio(0.2)
  await world.engine.evaluate(world.oldAgent)
  await world.engine.evaluate(world.oldAgent)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.blocker.kind, 'external')
  assert.equal(chain.status, 'paused')
})

await checkAsync('GitHub #97: a returned worker records how many it passed; a delegation larger than that is told so, with 5 before any returned', async () => {
  const world = spawnWorld()
  const first = await world.engine.spawn({ agent: world.parent, features: ['F002', 'F003'] })
  assert.equal(first.warning, undefined, 'two is under the 5 of a chain whose workers never ran out')
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F003', passes: true, evidence: 'ran' }])
  world.setRatio(0.7)
  await world.engine.evaluate(world.child)
  await world.engine.evaluate(world.child)
  const returned = world.local.readAudit(world.chain.chainId, 200).find(record => record.kind === 'worker.returned')
  assert.deepEqual([returned.detail.passed, returned.detail.ratio], [1, 0.7])
  world.local.writeFeatures(world.chain.chainId, { ...world.local.readFeatures(world.chain.chainId), features: [...world.local.readFeatures(world.chain.chainId).features, { id: 'F004', title: 'fourth', passes: false, verify: 'node four.mjs' }] })
  const next = await world.engine.spawn({ agent: world.parent, features: ['F002', 'F004'] })
  assert.equal(next.sessionId, 'session-next', 'delegated all the same')
  assert.match(next.warning, /had finished 1 feature on average \(1 returned\); this delegation has 2\. Consider giving one worker at most 1/)
})

await checkAsync('K51: a worker whose context ran out keeps its features through the wrap-up turn, then returns them to the head, which is told to split them', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true // the wrap-up prompt waits in its queue
  await world.engine.evaluate(world.child)
  const wrapup = world.calls.find(call => /<relay_worker_wrapup>/.test(call.text ?? ''))
  assert.match(wrapup.text, /go back to the parent session, which splits what is left/)
  assert.match(wrapup.text, /Remaining parts of <feature id>/)
  const owner = () => world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002').assignedSessionId
  assert.equal(owner(), 'session-child', 'still the worker\'s while it wraps up: the head must not pick it up')
  assert.equal(world.local.readAudit(world.chain.chainId, 200).find(record => record.kind === 'delegation.returned').detail.split, true)
  const returnedNotice = () => world.calls.filter(call => call.sessionId === 'session-parent' && /<relay_worker_returned>/.test(call.text ?? ''))
  await world.engine.evaluate(world.child)
  assert.equal(returnedNotice().length, 0, 'nothing goes back while the wrap-up turn is queued')
  world.child.hasWork = false
  await world.engine.evaluate(world.child)
  assert.equal(owner(), null)
  assert.equal(world.created.length, 1, 'no fresh worker redoes the same feature')
  assert.equal(returnedNotice().length, 1)
  assert.match(returnedNotice()[0].text, /Worker session-child .* ran out of context before finishing: F002\./)
  assert.match(returnedNotice()[0].text, /splitFrom/)
  assert.deepEqual(world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'worker.returned').map(record => record.detail), [{ sessionId: 'session-child', features: ['F002'], returns: { F002: 1 }, headNotified: true, passed: 0, ratio: 0.6 }])
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-child').retireReason, 'returned')
  await world.engine.evaluate(world.child)
  assert.equal(returnedNotice().length, 1, 'once')
  // Delegated again unchanged and returned again: the notice says how many times.
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const again = world.engine.statsFor('session-next')
  again.wrapupSentAt = Date.now()
  again.returning = true
  world.engine.returnWorker(world.local.readChain(world.chain.chainId), world.local, world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-next'), world.next)
  assert.match(returnedNotice().at(-1).text, /F002 \(returned 2 times\)/)
})

await checkAsync('K51: parts appended with splitFrom join the worktree group of the feature they split, and are delegated into its worktree', async () => {
  const world = spawnWorld()
  world.local.update(world.chain.chainId, record => {
    record.launchPlan = {
      groups: [{ id: 'G1', title: 'A', features: ['F002'], isolation: 'worktree' }, { id: 'G2', title: 'B', features: ['F003'], isolation: 'shared' }],
      results: [{ id: 'G1', launched: true, sessionId: 'session-first', worktree: { path: '/wt/G1', branch: 'relay/G1', sessionCwd: '/wt/G1/app' } }, { id: 'G2', launched: true, sessionId: 'session-first' }],
    }
  })
  const part = id => ({ id, title: `part ${id}`, verify: 'node -e 0', acceptance: ['the part works'] })
  world.engine.checkpoint({ agent: world.parent, addFeatures: [{ ...part('F002a'), splitFrom: 'F002' }, { ...part('F002b'), splitFrom: 'F002a' }, { ...part('F003a'), splitFrom: 'F003' }, part('F009')], reason: 'F002 came back from a worker' })
  const groups = world.local.readChain(world.chain.chainId).launchPlan.groups
  assert.deepEqual(groups.find(group => group.id === 'G1').features, ['F002', 'F002a', 'F002b'], 'a part of a part joins too')
  assert.deepEqual(groups.find(group => group.id === 'G2').features, ['F003'], 'a shared group has no worktree to keep')
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002a').splitFrom, 'F002')
  await world.engine.spawn({ agent: world.parent, features: ['F002a'] })
  assert.equal(world.created.at(-1).cwd, '/wt/G1/app')
  assert.throws(() => world.engine.checkpoint({ agent: world.parent, addFeatures: [{ ...part('F010'), splitFrom: 'F404' }], reason: 'x' }), /splitFrom must name an existing feature/)
})

await checkAsync('K51: a return waits while the chain is paused; without a loaded head the features still go back, and the audit says the head was not told', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true
  await world.engine.evaluate(world.child) // the wrap-up is sent and waits in the queue
  world.child.hasWork = false
  const owner = () => world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002').assignedSessionId
  world.local.update(world.chain.chainId, record => { record.status = 'paused' })
  await world.engine.evaluate(world.child)
  assert.equal(owner(), 'session-child')
  world.local.update(world.chain.chainId, record => { record.status = 'active'; record.currentSessionId = 'session-gone' })
  await world.engine.evaluate(world.child)
  assert.equal(owner(), null)
  assert.equal(world.local.readAudit(world.chain.chainId, 200).find(record => record.kind === 'worker.returned').detail.headNotified, false)
})

await checkAsync('K51: a relayd restart between the wrap-up and the return does not send the wrap-up again; the features still go back', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true
  await world.engine.evaluate(world.child)
  world.engine.stats.delete('session-child') // what a restart forgets
  world.child.hasWork = false
  await world.engine.evaluate(world.child)
  assert.equal(world.calls.filter(call => /<relay_worker_wrapup>/.test(call.text ?? '')).length, 1)
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002').assignedSessionId, null)
  assert.equal(world.calls.filter(call => /<relay_worker_returned>/.test(call.text ?? '')).length, 1)
})

await checkAsync('K51 review: a wrap-up that ended while the chain was paused returns at the resume; a returning worker is not sent back to work; a handoff holds the return', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true
  await world.engine.evaluate(world.child)
  world.child.hasWork = false
  const owner = () => world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002').assignedSessionId
  world.local.update(world.chain.chainId, record => { record.status = 'paused' })
  await world.engine.evaluate(world.child)
  assert.equal(owner(), 'session-child')
  world.local.update(world.chain.chainId, record => { record.status = 'active' })
  const refused = world.engine.continueWorker({ chainId: world.chain.chainId, sessionId: 'session-child', actor: 'human' })
  assert.deepEqual([refused.sent, refused.reason], [false, 'returning its features after its wrap-up'])
  world.engine.busyChains.add(world.chain.chainId, 'handing off')
  world.engine.restartSupervision(world.chain.chainId, world.local)
  await world.engine.evaluate(world.child)
  assert.equal(owner(), 'session-child', 'held while a handoff holds the chain')
  world.engine.busyChains.delete(world.chain.chainId)
  world.engine.restartSupervision(world.chain.chainId, world.local) // what resuming the chain runs
  assert.equal(owner(), null)
  assert.equal(world.calls.filter(call => call.sessionId === 'session-parent' && /<relay_worker_returned>/.test(call.text ?? '')).length, 1)
  world.engine.clearChainTimers(world.local.readChain(world.chain.chainId))
})

await checkAsync('K51 review / GitHub #114: a worktree group whose worker still works takes no second worker: the delegation waits in line and opens there once that worker is done', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.local.update(world.chain.chainId, record => {
    record.launchPlan = {
      groups: [{ id: 'G1', title: 'A', features: ['F002', 'F003'], isolation: 'worktree' }],
      results: [{ id: 'G1', launched: true, sessionId: 'session-child', worktree: { path: '/wt/G1', branch: 'relay/G1', sessionCwd: '/wt/G1' } }],
    }
  })
  const opened = world.created.length
  const queued = await world.engine.spawn({ agent: world.parent, features: ['F003'] })
  assert.equal(queued.queued, true, JSON.stringify(queued))
  assert.equal(queued.position, 1)
  assert.match(queued.message, /worktree of group G1 is in use by worker session-child/)
  assert.equal(world.engine.slotWaiters.size, 0, 'it waits for no session place')
  assert.equal(world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'delegation.queued').at(-1).detail.worktree, 'G1')
  await world.engine.drainDelegations(world.chain.chainId)
  assert.equal(world.created.length, opened, 'not while the worker is at work')
  world.engine.checkpoint({ agent: world.child, features: [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3 checks' }] })
  await world.engine.drainDelegations(world.chain.chainId)
  assert.equal(world.created.at(-1).cwd, '/wt/G1')
  for (const handle of world.engine.delegationTimers.values()) clearTimeout(handle)
  world.engine.delegationTimers.clear()
})

await checkAsync('K51 review: a finish result that cannot be delivered after the reply time is logged, not thrown', async () => {
  const world = fakeWorld()
  const warned = []
  world.engine.warn = message => { warned.push(message) }
  world.engine.config.finishReplyMs = 10
  world.engine.finishVerified = () => new Promise(resolve => setTimeout(resolve, 60, { ok: false, code: 'verify_failed' }))
  world.oldAgent.followup = () => { throw new Error('no open background session') }
  const early = await world.engine.finishForSession({ agent: world.oldAgent, evidence: 'x' })
  assert.equal(early.status, 'finishing')
  assert.match(early.message, /if it shows false and no result has arrived/)
  for (let end = Date.now() + 2000; Date.now() < end && warned.length === 0;) await new Promise(resolve => setTimeout(resolve, 20))
  assert.match(warned.join('\n'), /could not send the finish result to session-old: no open background session/)
})

await checkAsync('K51 re-review: a returning worker relayd no longer runs still returns its features; two parallel spawns into one worktree group do not both pass', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true
  await world.engine.evaluate(world.child)
  const agents = world.engine.ctx.get('agents')
  const get = agents.get
  agents.get = id => (id === 'session-child' ? undefined : get(id)) // relayd restarted without it
  world.engine.restartSupervision(world.chain.chainId, world.local)
  agents.get = get
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002').assignedSessionId, null)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-child').retireReason, 'returned')
  world.engine.clearChainTimers(world.local.readChain(world.chain.chainId))
  world.local.update(world.chain.chainId, record => {
    record.launchPlan = {
      groups: [{ id: 'G1', title: 'A', features: ['F002', 'F003'], isolation: 'worktree' }],
      results: [{ id: 'G1', launched: true, sessionId: 'session-child', worktree: { path: '/wt/G1', branch: 'relay/G1', sessionCwd: '/wt/G1' } }],
    }
  })
  const both = await Promise.allSettled([world.engine.spawn({ agent: world.parent, features: ['F002'] }), world.engine.spawn({ agent: world.parent, features: ['F003'] })])
  assert.deepEqual(both.map(item => item.status), ['fulfilled', 'rejected'])
  assert.match(both[1].reason.message, /is busy; retry in a moment/)
})

await checkAsync('the chain head can reclaim a worker delegation', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const result = world.engine.reclaimDelegation({ agent: world.parent, sessionId: 'session-child' })
  assert.deepEqual(result.features, ['F002'])
  const feature = world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === 'F002')
  assert.equal(feature.assignedSessionId, null)
})

const childEntry = world => world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-child')
const retiredKinds = world => world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'worker.retired').map(record => record.detail)

await checkAsync('UI7: a pressured worker is retired once its wrap-up is through, not while the wrap-up is queued', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.setRatio(0.6)
  world.child.hasWork = true // the wrap-up prompt waits in its queue
  await world.engine.evaluate(world.child)
  assert.equal(childEntry(world).retiredAt ?? null, null, 'its wrap-up still writes through relay tools')
  world.child.hasWork = false
  await world.engine.evaluate(world.child)
  assert.equal(childEntry(world).retireReason, 'returned')
  assert.deepEqual(retiredKinds(world), [{ sessionId: 'session-child', reason: 'returned' }])
  assert.equal(world.created.length, 1, 'K51: no successor; the head splits the features')
})

await checkAsync('UI7: a worker whose features all passed is retired as done when idle, never in the middle of its own checkpoint', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  let closed = 0
  world.child.retire = () => { closed += 1 }
  world.engine.checkpoint({ agent: world.child, features: [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3 checks' }] })
  assert.equal(childEntry(world).retiredAt ?? null, null)
  assert.equal(closed, 0)
  await world.engine.evaluate(world.child)
  assert.equal(childEntry(world).retireReason, 'done')
  assert.equal(closed, 1, 'UI13: relayd is told to close the retired worker')
  await world.engine.evaluate(world.child)
  assert.equal(closed, 1, 'once')
  world.engine.checkpoint({ agent: world.parent, features: [{ id: 'F003', notes: 'later' }] })
  assert.equal(closed, 2, 'a worker retired earlier is closed again by the next checkpoint sweep (retire() itself is idempotent)')
})

await checkAsync('UI7: an idle worker left with nothing is retired by the next checkpoint of the chain; a worker in a turn is not', async () => {
  const world = spawnWorld()
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.engine.reclaimDelegation({ agent: world.parent, sessionId: 'session-child' })
  world.child.status = 'running'
  world.engine.checkpoint({ agent: world.parent, features: [{ id: 'F003', notes: 'later' }] })
  assert.equal(childEntry(world).retiredAt ?? null, null, 'still in its turn')
  world.child.status = 'idle'
  world.engine.checkpoint({ agent: world.parent, features: [{ id: 'F003', notes: 'later again' }] })
  assert.equal(childEntry(world).retireReason, 'returned')
  assert.throws(
    () => world.engine.checkpoint({ agent: world.child, note: 'after', features: [{ id: 'F003', notes: 'x' }] }),
    error => error instanceof RelayError && error.code === RELAY_CODES.retired,
  )
  // GitHub #70: a note alone is passed on, and the answer says the session is retired.
  assert.equal(world.engine.checkpoint({ agent: world.child, note: 'after' }).retired, true)
})

const workerNudges = world => world.calls.filter(call => call.sessionId === 'session-child' && /<relay_worker_continue>/.test(call.text ?? ''))

await checkAsync('UI11: a worker that stopped with open features is nudged once it has been idle for stallMinutes, then not again until it works and stops', async () => {
  const world = spawnWorld({ autoContinue: true })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 0, 'just stopped: wait')
  world.engine.statsFor('session-child').idleSince = Date.now() - 16 * 60_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 1)
  assert.match(workerNudges(world)[0].text, /F002/)
  const continued = world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'session.continued')
  assert.equal(continued.length, 1)
  assert.equal(continued[0].detail.feature, 'F002')
  assert.equal(continued[0].detail.count, 1)
  assert.equal(continued[0].detail.sessionId, 'session-child')
  assert.ok(Number.isFinite(continued[0].detail.idleMs) && continued[0].detail.idleMs >= 15 * 60_000, 'idleMs records how long it sat idle')
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 1, 'the idle clock starts again after a nudge')
})

await checkAsync('review of #99: a stopped worker is nudged after 1, 2, 5, then 15 minutes without progress (never past stallMinutes), and not while it waits for its own background work', async () => {
  const world = spawnWorld({ autoContinue: true, maxAutoContinues: 10 })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const stats = world.engine.statsFor('session-child')
  world.child.waiting = 1
  stats.idleSince = Date.now() - 70_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 0, 'it waits for its own background work, which wakes it')
  world.child.waiting = 0
  stats.idleSince = Date.now() - 70_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 1, 'a minute after it stopped')
  stats.idleSince = Date.now() - 70_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 1, 'the second nudge waits two minutes')
  stats.idleSince = Date.now() - 130_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 2)
  const short = spawnWorld({ autoContinue: true, stallMinutes: 1, maxAutoContinues: 10 })
  await short.engine.spawn({ agent: short.parent, features: ['F002'] })
  short.engine.statsFor('session-child').autoContinues = 3
  short.engine.statsFor('session-child').idleSince = Date.now() - 70_000
  await short.engine.evaluate(short.child)
  assert.equal(workerNudges(short).length, 1, 'stallMinutes caps the step')
})

await checkAsync('K36: an idle worker is woken at once by the head (relay_control continue), by the panel (with a fresh budget), and when the human clears its blocker', async () => {
  const world = spawnWorld({ autoContinue: true, maxAutoContinues: 1 })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 0, 'just stopped: the timer would wait')
  const byHead = world.engine.continueWorker({ agent: world.parent, sessionId: 'session-child' })
  assert.deepEqual([byHead.sent, byHead.features], [true, ['F002']])
  assert.equal(workerNudges(world).length, 1)
  // The budget is spent; a press in the panel gives a fresh one.
  const stats = world.engine.statsFor('session-child')
  stats.autoContinues = 1
  const byHuman = world.engine.continueWorker({ chainId: world.chain.chainId, sessionId: 'session-child' })
  assert.equal(byHuman.sent, true)
  assert.equal(stats.autoContinues, 0)
  assert.equal(workerNudges(world).length, 2)
  // The worker reports a blocker; the human clears it in the panel; it goes on without waiting.
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.find(session => session.sessionId === 'session-child').blocker = { kind: 'external', who: 'human', action: 'log in' }
  })
  const cleared = world.engine.clearBlocker({ chainId: world.chain.chainId })
  assert.deepEqual(cleared.woken, ['session-child'])
  assert.equal(workerNudges(world).length, 3)
  assert.throws(() => world.engine.continueWorker({ chainId: world.chain.chainId, sessionId: 'session-parent' }), /not a delegated worker/)
  const manual = world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'session.continued' && record.detail?.manual === true)
  assert.equal(manual.length, 3)
})

await checkAsync('UI11: the worker nudge stops at maxAutoContinues and says so once; it is off with autoContinue, and a worker at work is not idle', async () => {
  const world = spawnWorld({ autoContinue: true, maxAutoContinues: 1 })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const stats = world.engine.statsFor('session-child')
  stats.idleSince = Date.now() - 16 * 60_000
  await world.engine.evaluate(world.child)
  stats.idleSince = Date.now() - 16 * 60_000
  await world.engine.evaluate(world.child)
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 1)
  assert.equal(world.local.readAudit(world.chain.chainId, 200).filter(record => record.kind === 'session.continue-limit').length, 1)
  // K17: the head hears of it once, with the features and how to take them back.
  const told = world.calls.filter(call => call.sessionId === 'session-parent' && /<relay_worker_stalled>/.test(call.text ?? ''))
  assert.equal(told.length, 1)
  assert.match(told[0].text, /session-child.*F002.*relay_control action=reclaim sessionId=session-child/s)
  await world.engine.evaluate(world.child, { step: true })
  assert.equal(stats.idleSince, 0, 'a step means it works')

  const off = spawnWorld()
  await off.engine.spawn({ agent: off.parent, features: ['F002'] })
  off.engine.statsFor('session-child').idleSince = Date.now() - 16 * 60_000
  await off.engine.evaluate(off.child)
  assert.equal(workerNudges(off).length, 0)
})

await checkAsync('UI11: a worker nobody evaluates any more (its query ended before a relayd restart) is reached by the next checkpoint of the chain', async () => {
  const world = spawnWorld({ autoContinue: true })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  world.engine.checkpoint({ agent: world.parent, features: [{ id: 'F003', notes: 'later' }] })
  const stats = world.engine.statsFor('session-child')
  assert.ok(stats.idleSince > 0, 'the idle clock starts at the sweep')
  stats.idleSince = Date.now() - 16 * 60_000
  world.engine.checkpoint({ agent: world.parent, features: [{ id: 'F003', notes: 'later again' }] })
  assert.equal(workerNudges(world).length, 1)
})

await checkAsync('UI13: after a restart the continue budget is rebuilt from the audit: a head counts since it became the head or the limit was cleared, a worker counts its own', async () => {
  const head = fakeWorld({ goalService: false, autoContinue: true, maxAutoContinues: 2 })
  const chainId = head.chain.chainId
  const note = (world, detail, kind = 'session.continued') => world.engine.record(world.local, world.chain.chainId, { kind, actor: 'system', detail })
  note(head, { feature: 'F001', count: 1 })
  note(head, { from: 'session-before', to: 'session-old' }, 'handoff.completed')
  note(head, { feature: 'F001', count: 1 })
  note(head, { feature: 'F002', count: 1, sessionId: 'session-worker' })
  const stats = head.engine.statsFor('session-old')
  head.engine.hydrateContinues(head.local, chainId, 'session-old', stats, false)
  assert.equal(stats.autoContinues, 1, 'one since the handoff; the worker continue belongs to no head')
  note(head, { feature: 'F001', count: 2 })
  const again = head.engine.statsFor('session-x')
  head.engine.hydrateContinues(head.local, chainId, 'session-x', again, false)
  assert.equal(again.autoContinues, 2)
  head.engine.maybeAutoContinue(head.local.readChain(chainId), head.local, head.oldAgent, again)
  assert.match(head.local.readChain(chainId).blocker.action, /^auto-continue limit/, 'the rebuilt count ends the budget')
  note(head, { kind: 'external', action: 'auto-continue limit of 2 reached' }, 'blocker.cleared')
  const cleared = head.engine.statsFor('session-y')
  head.engine.hydrateContinues(head.local, chainId, 'session-y', cleared, false)
  assert.equal(cleared.autoContinues, 0)
  // Only nudges in a row without progress count: any pass starts a head's count again, only its own a worker's.
  note(head, { feature: 'F001', count: 1 })
  note(head, { feature: 'F002', count: 1, sessionId: 'session-w' })
  head.engine.record(head.local, chainId, { kind: 'feature.passed', actor: 'session-other', detail: { id: 'F003' } })
  note(head, { feature: 'F001', count: 2 })
  note(head, { feature: 'F002', count: 2, sessionId: 'session-w' })
  const afterPass = head.engine.statsFor('session-z')
  head.engine.hydrateContinues(head.local, chainId, 'session-z', afterPass, false)
  assert.equal(afterPass.autoContinues, 1, 'a head counts from the last pass')
  const workerStats = head.engine.statsFor('session-w')
  head.engine.hydrateContinues(head.local, chainId, 'session-w', workerStats, true)
  assert.equal(workerStats.autoContinues, 2, 'another session\'s pass is not this worker\'s progress')
  head.engine.record(head.local, chainId, { kind: 'feature.passed', actor: 'session-w', detail: { id: 'F002' } })
  const workerAgain = head.engine.statsFor('session-w2')
  head.engine.hydrateContinues(head.local, chainId, 'session-w', workerAgain, true)
  assert.equal(workerAgain.autoContinues, 0, 'its own pass starts it again')
  head.engine.clearChainTimers(head.local.readChain(chainId))

  const world = spawnWorld({ autoContinue: true, maxAutoContinues: 1 })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  note(world, { feature: 'F002', count: 1, sessionId: 'session-child' })
  world.engine.statsFor('session-child').idleSince = Date.now() - 16 * 60_000
  await world.engine.evaluate(world.child)
  assert.equal(workerNudges(world).length, 0, 'the budget was spent before the restart')
})

check('the handoff prompt skips delegated features and sorts by priority', () => {
  const prompt = renderHandoffPrompt({
    chain: { chainId: 'chain-x', objective: 'o', cwd: '/w' },
    features: {
      statusCheck: '',
      features: [
        { id: 'F001', title: 'p3', priority: 3, passes: false },
        { id: 'F002', title: 'p1-delegated', priority: 1, passes: false, assignedSessionId: 'session-w' },
        { id: 'F003', title: 'p2', priority: 2, passes: false },
      ],
    },
    handoff: '<!-- relay:state -->\n- x\n<!-- /relay:state -->',
    handoffNo: 1,
    previousSessionId: 'session-old',
    truthDir: '/w/.relay/chain-x',
  })
  assert.match(prompt, /Next feature: F003/)
  assert.ok(prompt.includes('Delegated unfinished: F002 (session-w)'), 'the head must see which unfinished work a worker owns')
})

await checkAsync('clearing an external blocker resumes a chain paused by it', async () => {
  const world = fakeWorld()
  world.engine.checkpoint({
    agent: world.oldAgent,
    blocked: true,
    note: 'waiting for access',
    blocker: { kind: 'external', action: 'grant access' },
  })
  const paused = world.local.readChain(world.chain.chainId)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pausedBy, 'blocker')
  world.engine.checkpoint({ agent: world.oldAgent, blocker: null })
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
})

await checkAsync('a timed-out handoff records the timeout reason', async () => {
  const world = fakeWorld()
  world.engine.config.wrapupTimeoutMinutes = 0.005
  world.setRatio(0.55)
  await world.engine.evaluate(world.oldAgent)
  await new Promise(resolve => setTimeout(resolve, 500))
  const decision = world.local.readAudit(world.chain.chainId, 50)
    .find(record => record.kind === 'supervisor.decision' && record.detail.action === 'handoff')
  assert.equal(decision.detail.reason, 'timeout')
  world.engine.dispose()
})

check('a moved chain record is corrected on read', () => {
  const world = fakeWorld()
  world.local.update(world.chain.chainId, record => {
    record.truthDir = '/nonexistent/.relay'
    record.cwd = '/nonexistent'
  })
  const { chain } = world.engine.findChain(world.chain.chainId)
  assert.equal(chain.truthDir, world.local.truthDir)
  assert.equal(chain.cwd, world.chain.cwd)
  assert.equal(world.local.readChain(world.chain.chainId).truthDir, world.local.truthDir)
})

check('the chain gitignore covers host-owned files', () => {
  const world = fakeWorld()
  world.local.ensureGitignore(world.chain.chainId)
  const text = readFileSync(join(world.local.paths(world.chain.chainId).dir, '.gitignore'), 'utf8')
  assert.match(text, /relay\.json/)
  assert.match(text, /audit\.jsonl/)
})

check('commitTruth=false removes the commit instruction', () => {
  const wrapup = renderWrapupPrompt({ truthDir: '/w/.relay/c', featuresTotal: 1, featuresDone: 0, commitTruth: false })
  assert.ok(!wrapup.includes('Commit the workspace state'))
  assert.ok(wrapup.includes('Do not commit'))
  const initial = renderInitializerPrompt({ truthDir: '/w/.relay/c', objective: 'o', commitTruth: false })
  assert.ok(!initial.includes('Commit the truth source'))
})

// --- third batch: small items ---

check('malformed chain ids are rejected before touching the filesystem', () => {
  const world = fakeWorld()
  for (const bad of ['../chain-00000000-0000-4000-8000-000000000000', 'chain-', 'chain-../../x', '']) {
    assert.throws(
      () => world.local.paths(bad),
      error => error instanceof RelayError && error.code === RELAY_CODES.invalid,
      `paths accepted ${JSON.stringify(bad)}`,
    )
  }
  assert.equal(world.local.readChain('../chain-00000000-0000-4000-8000-000000000000'), undefined)
})

check('truthDir may not contain a parent segment', () => {
  assert.throws(() => resolveConfig({ truthDir: '../escape' }), /must not contain "\.\."/)
  assert.throws(() => resolveConfig({ truthDir: 'a/../../b' }), /must not contain "\.\."/)
  assert.equal(resolveConfig({ truthDir: 'relay' }).truthDir, 'relay')
})

check('recall matches whole paragraphs in markdown', () => {
  const world = fakeWorld()
  world.local.appendLedger(world.chain.chainId, 'traps', 'first line of the block CRLF\nsecond line also CRLF')
  const result = world.engine.recall({ chainId: world.chain.chainId, query: 'CRLF' })
  assert.equal(result.total, 1)
  assert.equal(result.matches[0].file, 'traps.md')
  assert.ok(result.matches[0].text.includes('first line'))
  assert.ok(result.matches[0].text.includes('second line'))
})

check('status reuses its payload until a chain file changes', () => {
  const world = fakeWorld()
  const first = world.engine.status()
  const second = world.engine.status()
  assert.equal(first, second, 'status did not reuse the cached payload')
  world.local.update(world.chain.chainId, record => { record.lastError = 'changed' })
  const third = world.engine.status()
  assert.notEqual(first, third, 'status ignored a changed chain file')
  assert.equal(third[0].lastError, 'changed')
})

check('status notices a chain file rewritten within the same file-time tick', () => {
  const world = fakeWorld()
  const chainFile = world.local.paths(world.chain.chainId).chain
  // What a coarse filesystem clock does to two quick writes: the same mtime.
  const tick = new Date('2026-01-01T00:00:00.000Z')
  utimesSync(chainFile, tick, tick)
  const before = statSync(chainFile).mtimeMs
  const first = world.engine.status()
  world.local.update(world.chain.chainId, record => { record.lastError = 'changed' })
  utimesSync(chainFile, tick, tick)
  assert.equal(statSync(chainFile).mtimeMs, before, 'the fixture did not reproduce an unchanged file time')
  const second = world.engine.status()
  assert.notEqual(first, second, 'status served a stale payload for a changed chain file')
  assert.equal(second[0].lastError, 'changed')
})

// A head blocked inside one long command keeps `running` and writes nothing, so
// the chain looks alive while it stands still. The summary has to say how long.
await checkAsync('K39: a folder a group cleanup left is deleted afterwards; one that stays is said once on the record and tried again on the next pass; a merge refusal says what holds the chain', async () => {
  const world = fakeWorld({})
  const store = world.engine.storeFor(world.local.truthDir)
  const folder = join(world.chain.cwd, '..', 'G1.removing-1')
  world.local.update(world.chain.chainId, (record) => {
    record.launchPlan = { groups: [{ id: 'G1', features: [] }], results: [{ id: 'G1', launched: true, worktree: { path: join(world.chain.cwd, '..', 'G1'), branch: 'relay/x/G1' }, merge: { status: 'merged', cleaned: true, leftover: folder } }] }
  })
  let gone = false
  world.engine.removeFolder = async () => gone
  const merge = () => world.local.readChain(world.chain.chainId).launchPlan.results[0].merge
  await world.engine.settleMergedGroups(world.local.readChain(world.chain.chainId), store)
  await world.engine.dropLeftover(world.chain.chainId, store, 'G1', folder)
  assert.equal(merge().leftover, folder)
  await world.engine.settleMergedGroups(world.local.readChain(world.chain.chainId), store)
  await world.engine.dropLeftover(world.chain.chainId, store, 'G1', folder)
  assert.equal(world.local.readAudit(world.chain.chainId, 100).filter(record => record.kind === 'cluster.cleanup-incomplete').length, 1, 'said once')
  gone = true
  await world.engine.settleMergedGroups(world.local.readChain(world.chain.chainId), store)
  await world.engine.dropLeftover(world.chain.chainId, store, 'G1', folder)
  assert.equal(merge().leftover, undefined)
  assert.equal(merge().leftoverNoted, undefined)
  // K37: what holds the chain is named, in the refusal and in relay_status.
  world.engine.busyChains.add(world.chain.chainId, 'cleaning up merged groups')
  assert.equal(world.engine.status().find(item => item.chainId === world.chain.chainId).busy, 'cleaning up merged groups')
  assert.match(world.engine.busyChains.heldNote(world.chain.chainId), /\(cleaning up merged groups\)/)
  world.engine.busyChains.delete(world.chain.chainId)
  assert.equal(world.engine.status().find(item => item.chainId === world.chain.chainId).busy, null)
})

check('K35: a head waiting for the panel is not stalled, and says what it waits for; a later leg shows as head, a delegated worker as worker', () => {
  const world = fakeWorld({ stallMinutes: 10, pluginVerify: true, requireCommandApproval: true })
  world.oldAgent.status = 'running'
  world.local.writeFeatures(world.chain.chainId, { version: 1, objective: 'o', features: [{ id: 'F001', title: 'first', verify: 'npm test' }] })
  const record = world.local.readChain(world.chain.chainId)
  record.updatedAt = new Date(Date.now() - 40 * 60000).toISOString()
  record.sessions.push({ sessionId: 'session-leg2', role: 'worker', index: 1, joinedAt: record.updatedAt, parentSessionId: null })
  record.sessions.push({ sessionId: 'session-w', role: 'worker', index: 2, joinedAt: record.updatedAt, parentSessionId: 'session-leg2' })
  world.local.writeChain(record)
  const summary = world.engine.status().find(item => item.chainId === world.chain.chainId)
  assert.equal(summary.stall, null)
  assert.deepEqual(summary.waitingOn, ['commands'])
  const roles = Object.fromEntries(summary.sessionsDetail.map(session => [session.sessionId, session.role]))
  assert.equal(roles['session-leg2'], 'head')
  assert.equal(roles['session-w'], 'worker')
  assert.equal(displayRole({ role: 'initializer' }), 'initializer')
  assert.equal(displayRole({ role: 'reviewer', parentSessionId: 'x' }), 'reviewer')
})

check('GitHub #82 C10: an unmerged finished group alone does not hide a stalled head', () => {
  const world = fakeWorld({ stallMinutes: 10 })
  world.oldAgent.status = 'running'
  const record = world.local.readChain(world.chain.chainId)
  record.updatedAt = new Date(Date.now() - 40 * 60000).toISOString()
  world.local.writeChain(record)
  assert.ok(world.engine.stallOf(world.local.readChain(world.chain.chainId), undefined, ['merge']) !== null)
  assert.equal(world.engine.stallOf(world.local.readChain(world.chain.chainId), undefined, ['merge', 'commands']), null)
})

check('a running head that writes nothing reports a stall, and a write clears it', () => {
  // `update()` stamps updatedAt, so a quiet session is aged by leaving the file
  // alone; the report has to follow that age, not the last time the engine looked.
  // Written through the store: a hand edit of relay.json is tampering now.
  const ageRecord = (world, minutes) => {
    const record = world.local.readChain(world.chain.chainId)
    record.updatedAt = new Date(Date.now() - minutes * 60000).toISOString()
    world.local.writeChain(record)
  }
  const summaryOf = world => world.engine.status().find(item => item.chainId === world.chain.chainId)

  const running = fakeWorld({ stallMinutes: 10 })
  running.oldAgent.status = 'running'
  ageRecord(running, 40)
  const stalled = summaryOf(running)
  assert.ok(stalled.stall !== null, 'a running head with an old record must report a stall')
  assert.ok(stalled.stall.minutes >= 39 && stalled.stall.minutes <= 41, `stall minutes follow the record age, got ${JSON.stringify(stalled.stall)}`)
  // The detail and the session tab read the same field.
  assert.ok(running.engine.detail(running.chain.chainId).chain.stall.minutes >= 39, 'detail must carry the stall')
  assert.ok(running.engine.sessionView('session-old').chain.stall.minutes >= 39, 'the session view must carry the stall')
  // Any write to the record is progress.
  running.local.update(running.chain.chainId, () => {})
  assert.equal(summaryOf(running).stall, null, 'a fresh write must clear the stall')

  // A head that is not running never stalls, however old the record.
  const idle = fakeWorld({ stallMinutes: 10 })
  ageRecord(idle, 40)
  assert.equal(summaryOf(idle).stall, null, 'an idle head is never stalled')

  // The threshold decides, not the age alone.
  const tolerant = fakeWorld({ stallMinutes: 120 })
  tolerant.oldAgent.status = 'running'
  ageRecord(tolerant, 40)
  assert.equal(summaryOf(tolerant).stall, null, 'a longer threshold must keep a 40 minute head out of the report')
})

// Two chains can share one workspace. Feature scopes are file-level, so the
// panel and the checkpoint result have to name the other chain and the paths.
check('two chains in one workspace report the paths they share', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.local.appendFeatures(chainId, [{ id: 'F002', title: 'mine', files: ['src/a'] }], 'test fixture')
  const other = world.local.create({ objective: 'other chain', cwd: world.local.cwd, maxHandoffs: 4 })
  world.local.writeFeatures(other.chainId, {
    version: 1,
    objective: 'other chain',
    features: [{ id: 'G001', title: 'theirs', files: ['src/a/deep'] }],
  })
  world.local.update(other.chainId, record => { record.status = 'active' })

  const summary = () => world.engine.status().find(item => item.chainId === chainId)
  const conflicts = summary().conflicts
  assert.equal(conflicts.length, 1, 'the overlap must be reported once per other chain')
  assert.equal(conflicts[0].chainId, other.chainId)
  assert.deepEqual(conflicts[0].paths, ['src/a'], 'the covering path is the one a human has to look at')
  assert.deepEqual(conflicts[0].features, { mine: ['F002'], other: ['G001'] })
  // The other side sees it too, and the checkpoint result carries it.
  assert.equal(world.engine.status().find(item => item.chainId === other.chainId).conflicts[0].chainId, chainId)
  assert.ok(world.engine.detail(chainId).chain.conflicts.length === 1, 'detail must carry the conflict')
  assert.ok(world.engine.checkpoint({ agent: world.oldAgent }).conflicts.length === 1, 'a checkpoint must report it')

  // Passing work stops claiming, and a finished chain is not building anything.
  world.local.writeFeatures(other.chainId, {
    version: 1,
    objective: 'other chain',
    features: [{ id: 'G001', title: 'theirs', files: ['src/a/deep'], passes: true, evidence: 'ran it' }],
  })
  assert.equal(summary().conflicts.length, 0, 'a passing feature no longer claims its paths')
  world.local.writeFeatures(other.chainId, {
    version: 1,
    objective: 'other chain',
    features: [{ id: 'G001', title: 'theirs', files: ['src/a/deep'] }],
  })
  world.local.update(other.chainId, record => { record.status = 'done' })
  assert.equal(summary().conflicts.length, 0, 'a done chain is not building anything')

  // A chain in another workspace is never compared, even with the same scope.
  world.local.update(other.chainId, record => { record.status = 'active' })
  const elsewhere = ChainStore.forCwd(mkdtempSync(join(tmpdir(), 'relay-other-')))
  const remote = elsewhere.create({ objective: 'elsewhere', cwd: elsewhere.cwd, maxHandoffs: 4 })
  elsewhere.writeFeatures(remote.chainId, {
    version: 1,
    objective: 'elsewhere',
    features: [{ id: 'H001', title: 'remote', files: ['src/a'] }],
  })
  elsewhere.update(remote.chainId, record => { record.status = 'active' })
  world.engine.remember(elsewhere.readChain(remote.chainId), elsewhere)
  const after = summary().conflicts
  assert.equal(after.length, 1, 'a chain in another workspace must stay out of the comparison')
  assert.equal(after[0].chainId, other.chainId)
})

// A session that hands a long command to a background job ends its turn: the
// agent is idle while the job keeps working, so `idle` alone reads as "stopped".
check('a head that ended its turn with a live background job is not idle', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const summary = () => world.engine.status().find(item => item.chainId === chainId)
  const running = { id: 'pwsh-1', kind: 'pwsh', label: 'full rig', status: 'running', startedAt: Date.now() }
  const jobs = {
    list: caller => (caller === 'session-old'
      ? [running, { id: 'pwsh-0', kind: 'pwsh', label: 'previous', status: 'completed', startedAt: Date.now() - 1000 }]
      // An unowned job is listed for every caller; it must still count once.
      : [{ id: 'pwsh-9', kind: 'pwsh', label: 'unowned tool', status: 'running', startedAt: Date.now() }]),
  }
  const original = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'jobs' ? jobs : original(name))
  // A job may outlive the session that started it, so every session of the chain counts.
  world.local.update(chainId, record => {
    record.sessions.push({ sessionId: 'session-worker', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  const reported = summary()
  assert.deepEqual(reported.jobs, { running: 2, labels: ['full rig', 'unowned tool'] }, 'live jobs must be reported once each, with their labels')
  assert.equal(world.engine.detail(chainId).chain.jobs.running, 2, 'detail must carry the jobs')
  assert.equal(world.engine.sessionView('session-old').chain.jobs.running, 2, 'the session view must carry the jobs')
  // A settled record stays listed by the registry, but it is not work in flight.
  world.local.update(chainId, () => {})
  jobs.list = () => [{ id: 'pwsh-1', kind: 'pwsh', label: 'full rig', status: 'completed', startedAt: Date.now() }]
  assert.equal(summary().jobs, null, 'a completed job must not count as running')
  // A Host without the registry is not an error.
  world.local.update(chainId, () => {})
  world.engine.ctx.get = original
  assert.equal(summary().jobs, null, 'a Host without a jobs registry reports none')
})

check('starting a chain clears the negative locate cache', () => {
  const world = fakeWorld()
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-later-'))
  const outsider = {
    id: 'session-later',
    session: { id: 'session-later', header: { cwd: workspaceDir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  assert.equal(world.engine.locate(outsider.session), undefined)
  assert.equal(world.engine.misses.has('session-later'), true)
  world.engine.start({ agent: outsider, objective: 'later' })
  assert.equal(world.engine.misses.has('session-later'), false)
  assert.ok(world.engine.locate(outsider.session) !== undefined)
})

check('a compaction before the first evaluation starts from the durable count', () => {
  const world = fakeWorld()
  world.engine.noteCompaction('session-old')
  const restarted = world.rebuild()
  restarted.members.set('session-old', { chainId: world.chain.chainId, truthDir: world.local.truthDir })
  restarted.noteCompaction('session-old')
  assert.equal(world.local.readChain(world.chain.chainId).sessions
    .find(session => session.sessionId === 'session-old').compactions, 2)
})

check('handoff steps are numbered without gaps', () => {
  const base = {
    chain: { chainId: 'chain-x', objective: 'o', cwd: '/w' },
    features: { statusCheck: '', features: [{ id: 'F001', title: 'a', passes: false }] },
    handoff: '<!-- relay:state -->\n- x\n<!-- /relay:state -->',
    handoffNo: 1,
    previousSessionId: 'session-old',
    truthDir: '/w/.relay/chain-x',
  }
  const plain = renderHandoffPrompt(base)
  const plainNumbers = [...plain.matchAll(/^(\d+)\. /gm)].map(match => Number(match[1]))
  assert.deepEqual(plainNumbers, [1, 2, 3, 4])
  const withStatus = renderHandoffPrompt({
    ...base,
    features: { statusCheck: 'npm test', features: base.features.features },
  })
  const statusNumbers = [...withStatus.matchAll(/^(\d+)\. /gm)].map(match => Number(match[1]))
  assert.deepEqual(statusNumbers, [1, 2, 3, 4, 5])
})

check('a cluster handoff names the workers and the verification rule', () => {
  const base = {
    chain: {
      chainId: 'chain-c', objective: 'parallel work', cwd: '/w', mode: 'cluster', blocker: null,
      sessions: [
        { sessionId: 'session-old', parentSessionId: null },
        { sessionId: 'session-w1', parentSessionId: 'session-old' },
        { sessionId: 'session-w2', parentSessionId: 'session-old' },
      ],
    },
    features: {
      statusCheck: '',
      features: [
        { id: 'F001', title: 'one', passes: true, assignedSessionId: 'session-w1', verify: 'true' },
        { id: 'F002', title: 'two', passes: false, assignedSessionId: 'session-w1', verify: 'node two' },
        { id: 'F003', title: 'three', passes: false, assignedSessionId: 'session-w2', verify: 'node three' },
        { id: 'F004', title: 'four', passes: false, verify: 'node four' },
      ],
    },
    handoff: '<!-- relay:state -->\n- x\n<!-- /relay:state -->',
    handoffNo: 1,
    previousSessionId: 'session-old',
    truthDir: join(tmpdir(), 'relay-cluster-prompt'),
  }
  const prompt = renderHandoffPrompt(base)
  assert.match(prompt, /<relay_handoff>/)
  assert.match(prompt, /Cluster rules/)
  assert.ok(prompt.includes('- session-w1:') && prompt.includes('- session-w2:'), 'workers must be listed')
  assert.ok(prompt.includes('F002') && prompt.includes('F003'), 'unfinished worker features must be named')
  assert.match(prompt, /verified by the plugin running its verify command/i)
  // The single-session relay keeps the old prompt: no worker section.
  const relay = renderHandoffPrompt({ ...base, chain: { ...base.chain, mode: 'relay' } })
  assert.ok(!relay.includes('Cluster rules'))
})

check('the handoff prompt lists pending features and points at recall instead of full ledgers', () => {
  const prompt = renderHandoffPrompt({
    chain: { chainId: 'chain-x', objective: 'o', cwd: '/w' },
    features: {
      statusCheck: '',
      features: [
        { id: 'F001', title: 'one', passes: false, verify: 'node one.mjs', files: ['src/a'], dependsOn: [] },
        { id: 'F002', title: 'two', passes: false, verify: 'node two.mjs' },
        { id: 'F003', title: 'done', passes: true, verify: 'true' },
      ],
    },
    handoff: '<!-- relay:state -->\n- x\n<!-- /relay:state -->',
    handoffNo: 1,
    previousSessionId: 'session-old',
    truthDir: '/w/.relay/chain-x',
  })
  assert.match(prompt, /Pending features/)
  assert.ok(prompt.includes('F001') && prompt.includes('F002') && prompt.includes('node one.mjs'))
  assert.ok(!/^- F003/m.test(prompt), 'a passing feature is not in the pending list')
  assert.match(prompt, /relay_recall/)
  assert.match(prompt, /last ~?\d+ lines/i)
  assert.match(prompt, /do not read .*in full/i)
})

check('a nested truthDir still resolves the workspace cwd', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-nested-home-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-nested-ws-'))
  const store = ChainStore.forCwd(workspaceDir, 'docs/relay')
  const chain = store.create({ objective: 'nested', cwd: workspaceDir })
  const engine = new RelayEngine(
    { logger: { warn: () => {} }, get: () => undefined },
    resolveConfig({ truthDir: 'docs/relay' }),
    { chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home) },
  )
  const normalized = engine.normalizeLocation({ ...chain, cwd: '/wrong', truthDir: '/wrong' }, store)
  assert.equal(normalized.cwd, workspaceDir)
  assert.equal(normalized.truthDir, store.truthDir)
  engine.dispose()
})

check('package metadata exposes the test script and version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // A semver, not one pinned release: the market index records the exact version
  // a build belongs to, and this check must not fail on every bump.
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u)
  assert.match(pkg.scripts.test, /node test\/smoke\.mjs/)
})

// --- goal and plan mode carried across sessions ---

/** One goal view as the Host's goal service reports it. */
function goalView(overrides = {}) {
  return {
    id: 'goal-old',
    revision: 1,
    objective: 'old objective',
    phase: 'active',
    activation: 'armed',
    maxGoalRounds: 10,
    roundsStarted: 3,
    ...overrides,
  }
}

/** Mount a per-session stand-in for the Host's goal service on a fake world. */
function withGoals(world, initial = {}) {
  const views = new Map(Object.entries(initial))
  const log = []
  const original = world.engine.ctx.get
  const service = {
    get: agent => views.get(agent.id),
    create(agent, request) {
      const view = goalView({ id: `goal-for-${agent.id}`, objective: request.objective, maxGoalRounds: request.maxGoalRounds, roundsStarted: 0 })
      views.set(agent.id, view)
      log.push({ op: 'create', agentId: agent.id, objective: request.objective, maxGoalRounds: request.maxGoalRounds })
      return view
    },
    disarm(agent) { views.get(agent.id).activation = 'disarmed'; log.push({ op: 'disarm', agentId: agent.id }) },
    pause(agent, ref) { Object.assign(views.get(agent.id), { phase: 'paused' }); log.push({ op: 'pause', agentId: agent.id, ...ref }) },
    block(agent, ref, reason) { Object.assign(views.get(agent.id), { phase: 'blocked', activation: 'disarmed', blockedReason: reason }); log.push({ op: 'block', agentId: agent.id, ...ref, reason }) },
    resume(agent, ref) { Object.assign(views.get(agent.id), { phase: 'active', activation: 'armed' }); log.push({ op: 'resume', agentId: agent.id, ...ref }) },
    complete(agent, ref) { Object.assign(views.get(agent.id), { phase: 'complete' }); log.push({ op: 'complete', agentId: agent.id, ...ref }) },
  }
  world.engine.ctx.get = name => (name === 'goals' ? service : original(name))
  return { views, log, ops: op => log.filter(entry => entry.op === op) }
}

/** Mount a stand-in for the Host's plan mode service on a fake world. */
function withPlanMode(world, initial = {}) {
  const states = new Map(Object.entries(initial))
  const sets = []
  const original = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'planMode'
    ? {
      get: agent => states.get(agent.id) ?? { active: false },
      set: (agent, active) => { states.set(agent.id, { active }); sets.push({ sessionId: agent.id, active }); return 'committed' },
    }
    : original(name))
  return { states, sets }
}

/** Audit records of one kind. */
function auditOf(world, kind) {
  return world.engine.audit(world.chain.chainId, 200).filter(entry => entry.kind === kind)
}

/** Record a goal id on the chain's current session, as a handoff does for a goal it created. */
function markGoal(world, goalId) {
  world.local.update(world.chain.chainId, record => {
    record.sessions.find(session => session.sessionId === 'session-old').goalId = goalId
  })
}

await checkAsync('a wrap-up holds an armed active goal and leaves any other goal alone', async () => {
  const armed = fakeWorld()
  const held = withGoals(armed, { 'session-old': goalView() })
  armed.setRatio(0.7)
  await armed.engine.evaluate(armed.oldAgent)
  assert.deepEqual(held.ops('disarm'), [{ op: 'disarm', agentId: 'session-old' }])
  assert.equal(held.views.get('session-old').phase, 'active', 'only the continuation is removed')
  assert.deepEqual(auditOf(armed, 'goal.held')[0].detail, { sessionId: 'session-old', goalId: 'goal-old', why: 'wrapup' })

  const idle = fakeWorld()
  const untouched = withGoals(idle, { 'session-old': goalView({ activation: 'disarmed' }) })
  idle.setRatio(0.7)
  await idle.engine.evaluate(idle.oldAgent)
  assert.equal(idle.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
  assert.equal(untouched.ops('disarm').length, 0)
  const paused = fakeWorld()
  const pausedGoals = withGoals(paused, { 'session-old': goalView({ phase: 'paused' }) })
  paused.setRatio(0.7)
  await paused.engine.evaluate(paused.oldAgent)
  assert.equal(pausedGoals.ops('disarm').length, 0)
  assert.equal(auditOf(paused, 'goal.held').length, 0)
})

await checkAsync('a handoff carries the goal with its remaining rounds to the successor', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  await handOffOnce(world)
  assert.deepEqual(goals.ops('create'), [{ op: 'create', agentId: 'session-new', objective: 'old objective', maxGoalRounds: 7 }])
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(entry.goalId, 'goal-for-session-new')
  assert.deepEqual(auditOf(world, 'goal.inherited')[0].detail, { goalId: 'goal-for-session-new', from: 'goal-old', rounds: 7 })
  assert.equal(goals.views.get('session-old').activation, 'disarmed', 'the retiring goal must not run another round')
})

await checkAsync('a goal with no rounds left is not inherited and is not replaced by a seeded one', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true })
  const goals = withGoals(world, { 'session-old': goalView({ roundsStarted: 10 }) })
  await handOffOnce(world)
  assert.equal(goals.ops('create').length, 0)
  assert.deepEqual(auditOf(world, 'goal.inherit-skipped')[0].detail, { from: 'goal-old', reason: 'no rounds left' })
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(entry.goalId, undefined)
})

await checkAsync('inheritGoal=false inherits nothing and seeds a fresh chain goal for the successor', async () => {
  const off = fakeWorld({ inheritGoal: false })
  const offGoals = withGoals(off, { 'session-old': goalView() })
  await handOffOnce(off)
  assert.equal(offGoals.ops('create').length, 1)
  assert.match(offGoals.ops('create')[0].objective, /engine objective — relay chain/)
  assert.equal(offGoals.ops('create')[0].maxGoalRounds, 16)
  assert.equal(auditOf(off, 'goal.inherited').length, 0)

  const seeded = fakeWorld({ inheritGoal: false, seedGoalOnHandoff: true })
  const seededGoals = withGoals(seeded, { 'session-old': goalView() })
  await handOffOnce(seeded)
  const created = seededGoals.ops('create')
  assert.equal(created.length, 1)
  assert.match(created[0].objective, /engine objective — relay chain/)
  assert.equal(created[0].maxGoalRounds, 16)
  assert.equal(auditOf(seeded, 'goal.seeded').length, 1)
  const entry = seeded.local.readChain(seeded.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(entry.goalId, 'goal-for-session-new')
})

check('native goals own automatic continuation: the plugin fallback stands aside whenever the goals service exists', () => {
  const run = (activation, goalService = true) => {
    const world = fakeWorld({ goalService, autoContinue: true })
    if (goalService) withGoals(world, { 'session-old': goalView({ activation }) })
    const chain = world.local.readChain(world.chain.chainId)
    world.engine.maybeAutoContinue(chain, world.local, world.oldAgent, world.engine.statsFor('session-old'))
    return world.calls.filter(call => /<relay_continue>/.test(call.text ?? '')).length
  }
  assert.equal(run('armed'), 0, 'an armed goal is driven natively')
  assert.equal(run('disarmed'), 0, 'even a disarmed goal means the native driver owns the loop; the plugin does not double-run')
  assert.equal(run(undefined, false), 1, 'only a host without the goals service falls back to the legacy nudge')
})

await checkAsync('a plugin-created goal is re-armed after a reload and nothing else is', async () => {
  const setup = (view, entryGoalId, chainPatch) => {
    const world = fakeWorld()
    const goals = withGoals(world, { 'session-old': view })
    if (entryGoalId !== undefined) markGoal(world, entryGoalId)
    if (chainPatch !== undefined) world.local.update(world.chain.chainId, chainPatch)
    const chain = world.local.readChain(world.chain.chainId)
    world.engine.rearmGoal(chain, world.local, world.oldAgent, chain.sessions[0])
    return { world, goals }
  }
  const rearmed = setup(goalView({ activation: 'disarmed' }), 'goal-old')
  assert.deepEqual(rearmed.goals.ops('resume'), [{ op: 'resume', agentId: 'session-old', id: 'goal-old', revision: 1 }])
  assert.deepEqual(auditOf(rearmed.world, 'goal.rearmed')[0].detail, { sessionId: 'session-old', goalId: 'goal-old' })
  assert.equal(setup(goalView({ activation: 'disarmed' }), 'goal-someone-else').goals.ops('resume').length, 0, 'a user goal is left alone')
  assert.equal(setup(goalView({ activation: 'disarmed' }), undefined).goals.ops('resume').length, 0, 'no recorded goal id')
  assert.equal(
    setup(goalView({ activation: 'disarmed' }), 'goal-old', record => { record.wrapupAt = new Date().toISOString() }).goals.ops('resume').length,
    0,
    'no re-arm during a wrap-up',
  )
  assert.equal(setup(goalView({ activation: 'disarmed', roundsStarted: 10 }), 'goal-old').goals.ops('resume').length, 0, 'no rounds left')
  assert.equal(setup(goalView({ activation: 'armed' }), 'goal-old').goals.ops('resume').length, 0, 'already armed')
})

await checkAsync('evaluating the chain head re-arms its plugin-created goal', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView({ activation: 'disarmed' }) })
  markGoal(world, 'goal-old')
  world.setRatio(0.3)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(goals.ops('resume').length, 1)
})

await checkAsync('finish completes the goal the plugin created', async () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  const goals = withGoals(world, { 'session-old': goalView() })
  markGoal(world, 'goal-old')
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(result.ok, true)
  assert.deepEqual(goals.ops('complete'), [{ op: 'complete', agentId: 'session-old', id: 'goal-old', revision: 1 }])
  assert.deepEqual(auditOf(world, 'goal.completed')[0].detail, { sessionId: 'session-old', goalId: 'goal-old' })

  const foreign = fakeWorld()
  freezeList(foreign)
  const foreignGoals = withGoals(foreign, { 'session-old': goalView() })
  foreign.local.patchFeatures(foreign.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  assert.equal(foreign.engine.finish({ agent: foreign.oldAgent, evidence: 'done' }).ok, true)
  assert.equal(foreignGoals.ops('complete').length, 0, 'a goal the user created is not completed')
})

await checkAsync('a running head is stopped when the chain finishes; a user-created goal stays paused', async () => {
  const world = fakeWorld()
  freezeList(world)
  const goals = withGoals(world, { 'session-old': goalView() })
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  const cancelled = []
  world.oldAgent.status = 'running'
  world.oldAgent.cancel = (options, extra) => { cancelled.push({ options, extra }); return true }
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'done' })
  assert.equal(result.ok, true)
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0].options.kind, 'hook')
  assert.match(cancelled[0].options.reason, /chain finished/)
  assert.equal(cancelled[0].extra.keepInbox, false)
  assert.notEqual(goals.views.get('session-old').phase, 'complete', 'the plugin still does not complete a user-created goal')
  assert.equal(goals.views.get('session-old').activation, 'disarmed', 'a goal the plugin does not own is disarmed so it cannot start another round')
  assert.equal(goals.ops('complete').length, 0)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'done')
  assert.equal(auditOf(world, 'chain.head-stopped').length, 1)
  assert.equal(auditOf(world, 'chain.head-stopped')[0].detail.sessionId, 'session-old')
  world.engine.dispose()

  const idle = fakeWorld()
  freezeList(idle)
  withGoals(idle, { 'session-old': goalView() })
  idle.local.patchFeatures(idle.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  let idleCancelled = 0
  idle.oldAgent.cancel = () => { idleCancelled += 1; return true }
  assert.equal(idle.engine.finish({ agent: idle.oldAgent, evidence: 'done' }).ok, true)
  assert.equal(idleCancelled, 0, 'an idle head has no active turn to cancel')
  assert.equal(auditOf(idle, 'chain.head-stopped').length, 0)
  idle.engine.dispose()
})

await checkAsync('a Host pause pauses the goal and a resume restores it', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.ops('pause').length, 1)
  assert.deepEqual(world.local.readChain(chainId).goalPausedByRelay, { sessionId: 'session-old', goalId: 'goal-old' })
  assert.equal(auditOf(world, 'goal.paused').length, 1)
  world.engine.setPaused({ chainId, paused: false })
  assert.equal(goals.ops('resume').length, 1)
  assert.equal(goals.views.get('session-old').phase, 'active')
  assert.equal(world.local.readChain(chainId).goalPausedByRelay, null)
  assert.equal(auditOf(world, 'goal.resumed').length, 1)
  world.engine.dispose()
})

await checkAsync('a pause the session asks for leaves its goal alone, and a resume does not touch a goal the user paused', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  world.engine.setPaused({ agent: world.oldAgent, chainId, paused: true, reason: 'waiting on a deploy' })
  assert.equal(goals.ops('pause').length, 0)
  assert.equal(world.local.readChain(chainId).goalPausedByRelay ?? null, null)
  goals.views.get('session-old').phase = 'paused'
  world.engine.setPaused({ agent: world.oldAgent, chainId, paused: false })
  assert.equal(goals.ops('resume').length, 0, 'the plugin did not pause this goal')
  world.engine.dispose()
})

await checkAsync('the retired session ends with a paused goal even though the handoff disarmed it first', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  await handOffOnce(world)
  assert.equal(goals.ops('pause').filter(entry => entry.agentId === 'session-old').length, 1, 'the retired goal stayed active')
  assert.equal(goals.views.get('session-old').phase, 'paused')
})

await checkAsync('resuming a chain that was wrapping up does not hand the goal rounds back', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  world.local.update(chainId, record => { record.wrapupAt = new Date().toISOString() })
  world.engine.setPaused({ chainId, paused: true })
  world.engine.setPaused({ chainId, paused: false })
  assert.equal(goals.ops('resume').length, 1)
  assert.equal(goals.views.get('session-old').phase, 'active')
  assert.equal(goals.views.get('session-old').activation, 'disarmed', 'a session waiting for its handoff got its goal rounds back')
  world.engine.dispose()
})

await checkAsync('a goal is not re-armed while a handoff of its chain is in flight', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView({ activation: 'disarmed' }) })
  markGoal(world, 'goal-old')
  const chain = world.local.readChain(world.chain.chainId)
  world.engine.busyChains.add(chain.chainId)
  world.engine.rearmGoal(chain, world.local, world.oldAgent, chain.sessions[0])
  assert.equal(goals.ops('resume').length, 0, 'the goal was re-armed in the middle of a handoff')
  world.engine.busyChains.delete(chain.chainId)
  // A reload is what forgets that this session was already checked.
  world.engine.stats.delete('session-old')
  world.engine.rearmGoal(chain, world.local, world.oldAgent, chain.sessions[0])
  assert.equal(goals.ops('resume').length, 1)
})

await checkAsync('a goal the user disarmed after the handoff is not re-armed on a later idle', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  await handOffOnce(world)
  assert.equal(goals.views.get('session-new').activation, 'armed')
  goals.views.get('session-new').activation = 'disarmed'
  world.setRatio(0.3)
  await world.engine.evaluate(world.newAgent)
  assert.equal(goals.views.get('session-new').activation, 'disarmed', 'a goal disarmed on purpose was re-armed')
  assert.equal(auditOf(world, 'goal.rearmed').length, 0)
})

/** Hand the chain head off a second time, to a third session. */
async function handOffAgain(world) {
  const third = {
    id: 'session-third',
    session: { id: 'session-third', header: world.newAgent.session.header, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  world.engine.ctx.get('sessionController').create = async () => ({ sessionId: 'session-third' })
  const agents = world.engine.ctx.get('agents')
  const original = agents.get
  agents.get = id => (id === 'session-third' ? third : original(id))
  world.setRatio(0.7)
  await world.engine.evaluate(world.newAgent)
  world.engine.statsFor('session-new').ready = true
  await world.engine.evaluate(world.newAgent)
  return third
}

await checkAsync('a goal the plugin seeded is not inherited; each handoff seeds a fresh one', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true, inheritGoal: true })
  const goals = withGoals(world, { 'session-old': goalView({ phase: 'complete' }) })
  await handOffOnce(world)
  assert.equal(auditOf(world, 'goal.seeded').length, 1)
  goals.views.get('session-new').roundsStarted = 5
  await handOffAgain(world)
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-third')
  assert.equal(goals.views.get('session-third').maxGoalRounds, world.engine.config.goalRoundsPerHandoff)
  assert.equal(auditOf(world, 'goal.seeded').length, 2)
  assert.equal(auditOf(world, 'goal.inherited').length, 0, 'a seeded goal was inherited')
})

await checkAsync('a user goal with no rounds left is not replaced and the chain waits for a human', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true })
  const goals = withGoals(world, { 'session-old': goalView({ roundsStarted: 10 }) })
  await handOffOnce(world)
  assert.equal(goals.ops('create').length, 0)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.blocker?.kind, 'external', 'nothing tells the human the goal ran out')
  assert.match(chain.blocker.action, /ran out of rounds/)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'blocker')
})

await checkAsync('a blocked user goal is not replaced by a seeded one', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true, pauseOnExternalBlocker: false })
  const goals = withGoals(world, { 'session-old': goalView({ phase: 'blocked' }) })
  await handOffOnce(world)
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-new')
  assert.equal(goals.ops('create').length, 0, 'a goal was created over a blocked user goal')
})

await checkAsync('a session loaded again gets one more goal re-arm attempt', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  await handOffOnce(world)
  goals.views.get('session-new').activation = 'disarmed'
  world.engine.sessionLoaded('session-new')
  world.setRatio(0.3)
  await world.engine.evaluate(world.newAgent)
  assert.equal(goals.views.get('session-new').activation, 'armed', 'the reopened session kept its disarmed goal')
  assert.equal(auditOf(world, 'goal.rearmed').length, 1)
})

await checkAsync('with autoHandoff off a ready report without a wrap-up does not hand off', async () => {
  const world = fakeWorld({ autoHandoff: false })
  const chainId = world.chain.chainId
  assert.notEqual(world.engine.checkpoint({ agent: world.oldAgent, ready: true }).ok, false)
  world.setRatio(0.7)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.local.readChain(chainId).handoffCount, 0, 'a ready report re-enabled the automatic handoff')
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 0)
  world.engine.dispose()
})

await checkAsync('a user goal blocked at the handoff leaves a blocker that survives the next evaluation', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true, pauseOnExternalBlocker: false })
  withGoals(world, { 'session-old': goalView({ phase: 'blocked' }) })
  await handOffOnce(world)
  const blocker = world.local.readChain(world.chain.chainId).blocker
  assert.equal(blocker?.kind, 'external', 'nothing tells the human the goal was blocked')
  assert.match(blocker.action, /was blocked/)
  world.setRatio(0.3)
  await world.engine.evaluate(world.newAgent)
  assert.match(world.local.readChain(world.chain.chainId).blocker?.action ?? '', /was blocked/, 'the next evaluation cleared the blocker')
})

await checkAsync('a failing blocker write cannot fail a finished handoff', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true })
  withGoals(world, { 'session-old': goalView({ roundsStarted: 10 }) })
  const original = world.local.writeProgress.bind(world.local)
  world.local.writeProgress = (chainId, text) => {
    if (text.includes('blocked (external')) throw new Error('progress write failed')
    return original(chainId, text)
  }
  await handOffOnce(world)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.currentSessionId, 'session-new')
  assert.notEqual(chain.pausedBy, 'handoff-failed')
  assert.equal(auditOf(world, 'handoff.completed').length, 1)
})

await checkAsync('handoffNow on a paused chain says it is paused', async () => {
  const stale = '# HANDOFF\n\nnothing yet\n'
  const paused = fakeWorld()
  paused.local.writeHandoff(paused.chain.chainId, stale)
  paused.engine.setPaused({ chainId: paused.chain.chainId, paused: true })
  const pausedResult = await paused.engine.handoffNow({ chainId: paused.chain.chainId })
  assert.equal(pausedResult.code, 'handoff_not_ready')
  assert.match(pausedResult.message, /The chain is paused, so hand off again once the session is idle/)
  const active = fakeWorld()
  active.local.writeHandoff(active.chain.chainId, stale)
  const activeResult = await active.engine.handoffNow({ chainId: active.chain.chainId })
  assert.match(activeResult.message, /the handoff follows when it reports ready/)
  assert.doesNotMatch(activeResult.message, /paused/)
  paused.engine.dispose()
  active.engine.dispose()
})

await checkAsync('a seeded goal recorded by 1.3.0 without the flag is still told apart by the audit', async () => {
  const world = fakeWorld({ seedGoalOnHandoff: true, inheritGoal: true })
  const goals = withGoals(world, { 'session-old': goalView({ phase: 'complete' }) })
  await handOffOnce(world)
  assert.equal(auditOf(world, 'goal.seeded').length, 1)
  world.local.update(world.chain.chainId, record => {
    delete record.sessions.find(session => session.sessionId === 'session-new').goalSeeded
  })
  goals.views.get('session-new').roundsStarted = 5
  await handOffAgain(world)
  assert.equal(goals.views.get('session-third').maxGoalRounds, world.engine.config.goalRoundsPerHandoff)
  assert.equal(auditOf(world, 'goal.inherited').length, 0, 'a seeded goal was inherited')
})

await checkAsync('a finished chain cannot be paused or resumed', async () => {
  const world = fakeWorld()
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  const chainId = world.chain.chainId
  world.local.patchFeatures(chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
  assert.equal(world.engine.finish({ agent: world.oldAgent, evidence: 'done', chainId }).ok, true)
  assert.throws(
    () => world.engine.setPaused({ chainId, paused: true }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid && /cannot be paused or resumed/.test(error.message),
  )
  assert.equal(world.local.readChain(chainId).status, 'done')
})

await checkAsync('a panel pause then a manual handoff still carries the user goal', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.views.get('session-old').phase, 'paused')
  const result = await world.engine.handoffNow({ chainId })
  assert.equal(result.newSessionId, 'session-new')
  assert.deepEqual(goals.ops('create'), [{ op: 'create', agentId: 'session-new', objective: 'old objective', maxGoalRounds: 7 }])
  assert.equal(world.local.readChain(chainId).goalPausedByRelay ?? null, null)
  world.engine.dispose()
})

await checkAsync('the pause marker waits for the session when the head is not loaded', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  const agents = world.engine.ctx.get('agents')
  const original = agents.get
  agents.get = () => undefined
  world.engine.setPaused({ chainId, paused: false })
  assert.deepEqual(world.local.readChain(chainId).goalPausedByRelay, { sessionId: 'session-old', goalId: 'goal-old' })
  agents.get = original
  world.setRatio(0.3)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(goals.views.get('session-old').phase, 'active')
  assert.equal(world.local.readChain(chainId).goalPausedByRelay, null)
  assert.equal(auditOf(world, 'goal.resumed').length, 1)
  world.engine.dispose()
})

await checkAsync('a handoff that fails without a wrap-up gives the goal rounds back', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.ctx.get('sessionController').prompt = async () => { throw new Error('flush failed') }
  await assert.rejects(() => world.engine.handoffNow({ chainId: world.chain.chainId }))
  assert.equal(auditOf(world, 'goal.held').length, 1)
  assert.equal(goals.views.get('session-old').activation, 'armed', 'the goal stayed disarmed after the failed handoff')
  assert.deepEqual(auditOf(world, 'goal.released')[0].detail, { sessionId: 'session-old', goalId: 'goal-old', why: 'handoff-failed' })
})

await checkAsync('a handoff that fails after a wrap-up keeps the goal held', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.local.update(world.chain.chainId, record => { record.wrapupAt = new Date().toISOString() })
  world.engine.ctx.get('sessionController').prompt = async () => { throw new Error('flush failed') }
  await assert.rejects(() => world.engine.handoffNow({ chainId: world.chain.chainId }))
  assert.equal(goals.views.get('session-old').activation, 'disarmed')
  assert.equal(auditOf(world, 'goal.released').length, 0)
})

await checkAsync('a handoff that fails after the successor took over does not restart the retired session', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  world.engine.remember = () => { throw new Error('index write failed') }
  await assert.rejects(() => world.engine.handoffNow({ chainId: world.chain.chainId }))
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-new')
  assert.equal(goals.views.get('session-old').activation, 'disarmed', 'the retired session got its goal rounds back')
  assert.equal(auditOf(world, 'goal.released').length, 0)
})

await checkAsync('with autoHandoff off a manual wrap-up still ends in its handoff', async () => {
  const world = fakeWorld({ autoHandoff: false })
  const chainId = world.chain.chainId
  world.local.writeHandoff(chainId, '# HANDOFF\n\nnothing yet\n')
  const refused = await world.engine.handoffNow({ chainId })
  assert.equal(refused.code, 'handoff_not_ready')
  assert.match(refused.message, /the handoff follows when it reports ready/)
  world.local.writeHandoff(chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: F001 done\n<!-- /relay:state -->\n')
  assert.notEqual(world.engine.checkpoint({ agent: world.oldAgent, ready: true }).ok, false)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.local.readChain(chainId).handoffCount, 1, 'the wrap-up never reached its handoff')
  world.engine.dispose()
})

await checkAsync('a custom session falls back to the recorded preset only for the plugin approval override', async () => {
  const run = (recorded, overrides) => {
    const world = fakeWorld(overrides)
    const presets = withPresets(world, { 'session-old': 'custom' })
    world.local.update(world.chain.chainId, record => {
      record.sessions.find(session => session.sessionId === 'session-old').permissionPreset = recorded
    })
    const chain = world.local.readChain(world.chain.chainId)
    const third = { id: 'session-third', session: { id: 'session-third' } }
    return { carried: world.engine.inheritPermission(chain, world.local, world.oldAgent, third), presets }
  }
  const inherit = run('read-only', { workerApproval: 'inherit' })
  assert.equal(inherit.carried, undefined, 'the user custom combination was undone under workerApproval=inherit')
  assert.deepEqual(inherit.presets.switches, [])
  const same = run('danger-full-access', { workerApproval: 'never' })
  assert.equal(same.carried, undefined, 'the override changes nothing for this preset, so custom is the user choice')
  assert.deepEqual(same.presets.switches, [])
  const overridden = run('workspace-write', { workerApproval: 'never' })
  assert.equal(overridden.carried, 'workspace-write')
})

await checkAsync('plan mode is carried to the successor on handoff', async () => {
  const world = fakeWorld()
  const plan = withPlanMode(world, { 'session-old': { active: false, pending: true } })
  await handOffOnce(world)
  assert.deepEqual(plan.sets, [{ sessionId: 'session-new', active: true }])
  assert.deepEqual(auditOf(world, 'plan.inherited')[0].detail, { sessionId: 'session-new', from: 'session-old' })

  const outside = fakeWorld()
  const outsidePlan = withPlanMode(outside, { 'session-old': { active: false } })
  await handOffOnce(outside)
  assert.equal(outsidePlan.sets.length, 0, 'the source is not in plan mode')

  const off = fakeWorld({ inheritPlanMode: false })
  const offPlan = withPlanMode(off, { 'session-old': { active: true } })
  await handOffOnce(off)
  assert.equal(offPlan.sets.length, 0, 'inheritPlanMode is off')
})

await checkAsync('plan mode is carried to a spawned child', async () => {
  const world = spawnWorld()
  const plan = withPlanMode(world, { 'session-parent': { active: true } })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  assert.deepEqual(plan.sets, [{ sessionId: 'session-child', active: true }])

  const quiet = spawnWorld()
  const quietPlan = withPlanMode(quiet, { 'session-parent': { active: false } })
  await quiet.engine.spawn({ agent: quiet.parent, features: ['F002'] })
  assert.equal(quietPlan.sets.length, 0)
})

/** A session in a fresh workspace that belongs to no chain yet. */
function outsiderIn(world, id) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-plan-'))
  const agent = {
    id,
    session: { id, header: { cwd: dir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  return { agent, dir }
}

check('relay_start is refused in plan mode and writes nothing', () => {
  const world = fakeWorld()
  withPlanMode(world, { 'session-planner': { active: false, pending: true } })
  const { agent, dir } = outsiderIn(world, 'session-planner')
  assert.throws(
    () => world.engine.start({ agent, objective: 'planned work' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.invalid && /plan mode is active/.test(error.message),
  )
  assert.equal(existsSync(join(dir, '.relay')), false, 'nothing may be written before the plan is approved')
})

check('start writes PLAN.md, doc reads it and recall searches it', () => {
  const world = fakeWorld()
  withPlanMode(world, { 'session-planner': { active: false } })
  const { agent } = outsiderIn(world, 'session-planner')
  const started = world.engine.start({ agent, objective: 'planned work' })
  const store = world.engine.storeFor(world.engine.members.get('session-planner').truthDir)
  const planFile = store.paths(started.chainId).plan
  assert.match(readFileSync(planFile, 'utf8'), /^# PLAN/)
  assert.match(world.engine.doc(started.chainId, 'plan').text, /^# PLAN/)
  writeFileSync(planFile, '# PLAN\n\nmigrate the zebrafish table first\n')
  const found = world.engine.recall({ agent, query: 'zebrafish' })
  assert.deepEqual(found.matches.map(match => match.file), ['PLAN.md'])
})

check('detail reports the head goal, plan mode, and a held goal only during a wrap-up', () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView({ activation: 'disarmed' }) })
  const plan = withPlanMode(world, { 'session-old': { active: false } })
  const chainId = world.chain.chainId
  const before = world.engine.detail(chainId).head
  assert.deepEqual(before.goal, {
    phase: 'active',
    activation: 'disarmed',
    roundsStarted: 3,
    maxGoalRounds: 10,
    blockedCode: null,
    blockedMessage: null,
  })
  assert.equal(before.planMode, false)
  assert.equal(before.goalHeld, false, 'a disarmed goal outside a wrap-up is not held by the plugin')
  assert.equal(before.goalPausedByRelay, false)
  plan.states.set('session-old', { active: false, pending: true })
  assert.equal(world.engine.detail(chainId).head.planMode, true)
  world.local.update(chainId, record => { record.wrapupAt = new Date().toISOString() })
  assert.equal(world.engine.detail(chainId).head.goalHeld, true)
  world.local.update(chainId, record => { record.wrapupAt = null; record.readyAt = new Date().toISOString() })
  assert.equal(world.engine.detail(chainId).head.goalHeld, true, 'a ready session is waiting for its handoff too')
  goals.views.get('session-old').activation = 'armed'
  assert.equal(world.engine.detail(chainId).head.goalHeld, false, 'an armed goal is not held')
  goals.views.get('session-old').activation = 'disarmed'
  goals.views.get('session-old').phase = 'paused'
  assert.equal(world.engine.detail(chainId).head.goalHeld, false, 'only an active goal counts as held')
})

check('status carries the head and notices a Host pause of the goal', () => {
  const world = fakeWorld()
  withGoals(world, { 'session-old': goalView() })
  const chainId = world.chain.chainId
  const first = world.engine.status()[0]
  assert.ok(first.head !== undefined, 'status items need a head')
  assert.equal(first.head.goal.roundsStarted, 3)
  assert.equal(first.head.goalPausedByRelay, false)
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(world.engine.status()[0].head.goalPausedByRelay, true)
  world.engine.setPaused({ chainId, paused: false })
  assert.equal(world.engine.status()[0].head.goalPausedByRelay, false)
  world.engine.dispose()
})

await checkAsync('sessionView carries the head and each session plan mode', async () => {
  const world = spawnWorld()
  const states = new Map([['session-parent', { active: true }], ['session-child', { active: false }]])
  const original = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'planMode' ? { get: agent => states.get(agent.id) } : original(name))
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const parentView = world.engine.sessionView('session-parent')
  assert.equal(parentView.head.planMode, true)
  assert.equal(parentView.self.planMode, true)
  assert.equal(parentView.children[0].planMode, false)
  states.set('session-child', { pending: true })
  const childView = world.engine.sessionView('session-child')
  assert.equal(childView.self.planMode, true)
  assert.equal(childView.parent.planMode, true)
  assert.equal(parentView.head.goal, null, 'no goal service view: no goal')
  assert.equal(world.engine.sessionView('session-parent').children[0].planMode, true)
})

check('headState survives a chain whose current session is not loaded', () => {
  const world = fakeWorld()
  withGoals(world, { 'session-old': goalView() })
  withPlanMode(world, { 'session-old': { active: true } })
  world.local.update(world.chain.chainId, record => { record.currentSessionId = 'session-gone' })
  const chain = world.local.readChain(world.chain.chainId)
  assert.deepEqual(world.engine.headState(chain), { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false })
  assert.equal(world.engine.detail(world.chain.chainId).head.planMode, false)
})


// --- cluster mode: host half ---

check('cluster config: maxClusterSessions and clusterGoals defaults and validation', () => {
  const defaults = resolveConfig({})
  assert.equal(defaults.maxClusterSessions, 4)
  assert.equal(defaults.clusterGoals, true)
  assert.equal(resolveConfig({ maxClusterSessions: 12 }).maxClusterSessions, 12)
  assert.equal(resolveConfig({ clusterGoals: false }).clusterGoals, false)
  assert.throws(() => resolveConfig({ maxClusterSessions: 0 }), /maxClusterSessions must be an integer from 1 to 12/)
  assert.throws(() => resolveConfig({ maxClusterSessions: 13 }), /maxClusterSessions must be an integer from 1 to 12/)
  assert.throws(() => resolveConfig({ maxClusterSessions: 2.5 }), /maxClusterSessions/)
  assert.throws(() => resolveConfig({ clusterGoals: 'yes' }), /clusterGoals must be a boolean/)
})

check('store: files and dependsOn survive write, read and appendFeatures; malformed ones are dropped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-cluster-store-'))
  const local = ChainStore.forCwd(dir)
  const chain = local.create({ objective: 'scope', cwd: dir })
  local.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'scope',
    features: [
      { id: 'F001', title: 'one', files: ['src/a', 'lib/b.js'], dependsOn: ['F002'] },
      { id: 'F002', title: 'two' },
      { id: 'F003', title: 'three', files: 'src/a', dependsOn: ['F001', ''] },
      { id: 'F004', title: 'four', files: ['ok', 3], dependsOn: [] },
    ],
  })
  const read = local.readFeatures(chain.chainId).features
  assert.deepEqual(read[0].files, ['src/a', 'lib/b.js'])
  assert.deepEqual(read[0].dependsOn, ['F002'])
  assert.equal('files' in read[1], false, 'an absent field must stay absent')
  assert.equal('dependsOn' in read[1], false)
  assert.deepEqual(read[2].files, ['src/a'], 'a single string becomes a one-item list')
  assert.deepEqual(read[2].dependsOn, ['F001'], 'an empty string inside an array is dropped')
  assert.deepEqual(read[3].files, ['ok'], 'a non-string inside an array is dropped')
  assert.equal('dependsOn' in read[3], false, 'an empty array leaves nothing usable, so no field')
  local.appendFeatures(chain.chainId, [{ id: 'F005', title: 'five', files: ['docs'], dependsOn: ['F001'] }, { id: 'F006', title: 'six', files: [''] }], 'found later')
  const appended = local.readFeatures(chain.chainId).features
  assert.deepEqual(appended[4].files, ['docs'])
  assert.deepEqual(appended[4].dependsOn, ['F001'])
  assert.equal('files' in appended[5], false)
  // The frozen fingerprint hashes only id and title.
  const home = mkdtempSync(join(tmpdir(), 'relay-cluster-fp-'))
  const prints = new ChainFingerprints(home)
  prints.set(chain.chainId, appended)
  assert.deepEqual(prints.get(chain.chainId).features[0], { id: 'F001', title: 'one' })
  assert.equal(local.paths(chain.chainId).spec, join(local.paths(chain.chainId).dir, 'SPEC.md'))
  assert.match(skeletonTruth('obj').spec, /^# SPEC[\s\S]*obj[\s\S]*planning session/)
})

check('cluster prompts: planning, launched notice and the delegation subagent rule', () => {
  const truthDir = '/work/.relay/chain-x'
  assert.ok(truthPaths({ truthDir }).spec.endsWith('SPEC.md'))
  const planning = renderClusterPlanningPrompt({ truthDir, objective: 'build it', maxSessions: 3 })
  assert.match(planning, /^<relay_cluster_planning>/)
  assert.match(planning, /<\/relay_cluster_planning>$/)
  for (const needle of ['exit_plan_mode', 'SPEC.md', 'PLAN.md', 'features.json', 'relay_propose', 'worktree', '"dependsOn"', '"files"', 'relay_spawn', 'at most 3']) {
    assert.ok(planning.includes(needle), `planning prompt lacks ${needle}`)
  }
  // 3700: the code-map step, weak-acceptance rules and the DSH plan-review wording add to the list schema.
  // 4050: #120 4.1 added the size of a feature (9+ acceptance items split, keepWhole) to the schema.
  assert.ok(planning.length < 4900, `planning prompt is ${planning.length} chars`)
  const notice = renderClusterLaunchedNotice({
    chainId: 'chain-x',
    truthDir,
    groups: [{ id: 'G1', launched: true, sessionId: 'session-w1', features: ['F002', 'F003'] }],
    kept: [{ id: 'F004', why: 'group G2 uses worktree isolation, which is not available yet' }],
  })
  assert.match(notice, /^<relay_cluster_launched>/)
  assert.ok(notice.includes('session-w1') && notice.includes('F002, F003'))
  assert.ok(notice.includes('F004') && notice.includes('worktree'))
  assert.ok(notice.includes('relay_finish'))
  const base = { chain: { objective: 'o', chainId: 'chain-x' }, truthDir, parentSessionId: 'p', features: [{ id: 'F002', title: 't' }], note: '' }
  const plain = renderDelegationPrompt(base)
  assert.equal(renderDelegationPrompt({ ...base, cluster: false }), plain, 'cluster:false must not change the prompt')
  assert.ok(plain.includes('Do not start a chain, spawn sessions, or hand off; the parent owns that.'))
  const clustered = renderDelegationPrompt({ ...base, cluster: true })
  assert.ok(clustered.includes('relay_spawn') && clustered.includes('subagent'))
  assert.ok(!clustered.includes('spawn sessions, or hand off; the parent owns that.'))
})

check('panel approvals wake sessions by themselves: every work prompt forbids holding an ask_user_question popup for a panel click', () => {
  const truthDir = '/work/.relay/chain-x'
  const feature = { id: 'F001', title: 't', passes: false, verify: 'npm test' }
  const handoff = renderHandoffPrompt({
    chain: { chainId: 'c', objective: 'o', cwd: '/w' },
    features: { statusCheck: '', features: [feature] },
    handoff: '', historyEntries: 0, handoffNo: 1, previousSessionId: 'old', truthDir,
  })
  const delegation = renderDelegationPrompt({
    chain: { chainId: 'c', objective: 'o' }, truthDir, parentSessionId: 'p', features: [feature], note: '',
  })
  const prompts = {
    initializer: renderInitializerPrompt({ truthDir, objective: 'o' }),
    handoff,
    delegation,
    planning: renderClusterPlanningPrompt({ truthDir, objective: 'o', maxSessions: 3 }),
  }
  for (const [name, text] of Object.entries(prompts)) {
    assert.ok(text.includes('ask_user_question'), `${name} prompt lacks the panel-wait rule`)
    assert.match(text, /wakes you/i, `${name} prompt does not say the panel action wakes the session`)
  }
})

/** A planning session in a fresh workspace; `sent` collects the follow-up prompts it receives. */
function plannerIn(world, id = 'session-planner') {
  const { dir } = outsiderIn(world, id)
  const sent = []
  const agent = {
    id,
    session: { id, header: { cwd: dir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) { sent.push(message.content[0].text) },
    inject() {},
  }
  return { agent, dir, sent }
}

await checkAsync('startCluster opens a planning chain, switches plan mode on and sends the planning prompt', async () => {
  const world = fakeWorld()
  const plan = withPlanMode(world, { 'session-planner': { active: false } })
  const { agent, dir, sent } = plannerIn(world)
  const started = world.engine.startCluster({ agent, objective: 'cluster work' })
  assert.equal(started.mode, 'cluster')
  const store = world.engine.storeFor(world.engine.members.get('session-planner').truthDir)
  const chain = store.readChain(started.chainId)
  assert.equal(chain.status, 'planning')
  assert.equal(chain.mode, 'cluster')
  assert.match(readFileSync(store.paths(started.chainId).spec, 'utf8'), /^# SPEC/)
  assert.deepEqual(plan.sets, [{ sessionId: 'session-planner', active: true }])
  assert.equal(sent.length, 1)
  assert.match(sent[0], /<relay_cluster_planning>/)
  assert.ok(sent[0].includes('at most 4'), 'the prompt must carry maxClusterSessions')
  assert.ok(!sent.some(text => /<relay_start>/.test(text)), 'the initializer prompt must not be sent')
  assert.deepEqual(world.engine.audit(started.chainId, 10).find(record => record.kind === 'chain.started').detail, { objective: 'cluster work', maxHandoffs: 32, mode: 'cluster' })
  assert.equal(existsSync(join(dir, '.relay')), true)
  // GitHub #108: a planning session at high pressure is wrapped up like any other head.
  world.setRatio(0.9)
  await world.engine.evaluate(agent)
  assert.equal(sent.length, 2, 'a planning chain at high pressure receives a planning wrap-up')
  assert.match(sent[1], /<relay_wrapup>/)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0)
  // The status label survives a round trip through the validator.
  assert.equal(world.engine.status().find(item => item.chainId === started.chainId).status, 'planning')
})

await checkAsync('startCluster without a plan mode service still starts, and does not touch a session already in plan mode', async () => {
  const bare = fakeWorld()
  const first = plannerIn(bare)
  const started = bare.engine.startCluster({ agent: first.agent, objective: 'no service' })
  assert.equal(started.mode, 'cluster')
  const world = fakeWorld()
  const plan = withPlanMode(world, { 'session-planner': { active: true } })
  const second = plannerIn(world)
  world.engine.startCluster({ agent: second.agent, objective: 'already planning' })
  assert.equal(plan.sets.length, 0, 'plan mode was already on')
  // A plan mode service whose set throws only warns.
  const failing = fakeWorld()
  const original = failing.engine.ctx.get
  failing.engine.ctx.get = name => (name === 'planMode' ? { get: () => ({ active: false }), set: () => { throw new Error('nope') } } : original(name))
  const third = plannerIn(failing)
  assert.equal(failing.engine.startCluster({ agent: third.agent, objective: 'set throws' }).mode, 'cluster')
})

check('start still refuses in plan mode when the cluster entry exists', () => {
  const world = fakeWorld()
  withPlanMode(world, { 'session-planner': { active: true } })
  const { agent } = plannerIn(world)
  assert.throws(
    () => world.engine.start({ agent, objective: 'plain start' }),
    error => error instanceof RelayError && /plan mode is active/.test(error.message),
  )
  const normal = plannerIn(fakeWorld(), 'session-other')
  const started = world.engine.start({ agent: normal.agent, objective: 'plain start' })
  assert.equal(started.mode, undefined, 'start keeps its old result shape')
  const store = world.engine.storeFor(world.engine.members.get('session-other').truthDir)
  assert.equal(store.readChain(started.chainId).status, 'initializing')
  assert.equal(store.readChain(started.chainId).mode, undefined)
})

/**
 * A planning chain with a loaded head session, a registry of live agents, and a controller that
 * mints one distinct worker id per create (`session-w1`, `session-w2`, ...).
 * `failCreate` lists the 1-based create calls that must throw.
 */
function clusterWorld({ failCreate = [], failPrompt = false, ...overrides } = {}) {
  const config = resolveConfig({ ...LEGACY_GATES, cooldownMs: 0, ...overrides })
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-cluster-'))
  const indexHome = mkdtempSync(join(tmpdir(), 'relay-cluster-home-'))
  const local = ChainStore.forCwd(workspaceDir)
  const chain = local.create({ objective: 'cluster objective', cwd: workspaceDir, maxHandoffs: 4 })
  local.writeFeatures(chain.chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [
      { id: 'F001', title: 'done already', passes: true, evidence: 'ran true', verify: 'true', files: ['src/a'] },
      { id: 'F002', title: 'second', verify: 'node two.mjs', files: ['src/a'] },
      { id: 'F003', title: 'third', verify: 'node three.mjs', files: ['src/b'] },
      { id: 'F004', title: 'fourth', verify: 'node four.mjs', files: ['src/a/deep'], dependsOn: ['F002'] },
      { id: 'F005', title: 'fifth' },
      { id: 'F006', title: 'sixth', files: ['docs'], dependsOn: ['F003'] },
    ],
  })
  local.update(chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-head', role: 'initializer', index: 0, joinedAt: new Date().toISOString(), parentSessionId: null })
    record.currentSessionId = 'session-head'
    record.status = 'planning'
    record.mode = 'cluster'
  })
  const calls = []
  const agents = new Map()
  const makeAgent = id => {
    const agent = {
      id,
      session: { id, header: { cwd: workspaceDir } },
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      followup(message) { calls.push({ kind: 'followup', sessionId: id, text: message.content[0].text }) },
      inject() {},
    }
    agents.set(id, agent)
    return agent
  }
  const head = makeAgent('session-head')
  let created = 0
  const services = {
    agents: { get: id => agents.get(id) },
    sessionController: {
      async create(request) {
        created += 1
        calls.push({ kind: 'create', cwd: request.cwd })
        if (failCreate.includes(created)) throw new Error(`create ${created} refused`)
        const id = `session-w${created}`
        makeAgent(id)
        return { sessionId: id }
      },
      async prompt(request) {
        calls.push({ kind: 'prompt', sessionId: request.sessionId, text: request.content[0].text })
        if (failPrompt) throw new Error('prompt refused')
        return { accepted: true }
      },
      discard(sessionId) {
        calls.push({ kind: 'discard', sessionId })
      },
    },
    sessions: { flush: async () => true },
  }
  const ctx = { logger: { warn: () => {} }, get: name => services[name] }
  const engine = new RelayEngine(ctx, config, { chainIndex: new ChainIndex(indexHome), trashIndex: new ChainTrashIndex(indexHome), fingerprints: new ChainFingerprints(indexHome), seals: new SealStore(indexHome) })
  engine.attach(local)
  engine.members.set('session-head', { chainId: chain.chainId, truthDir: local.truthDir })
  engine.remember(local.readChain(chain.chainId), local)
  return { engine, local, chain, head, agents, makeAgent, calls }
}

/** One launch group as the model submits it. */
const clusterGroup = (title, features, isolation = 'shared', reason = `because ${title}`) => ({ title, features, isolation, reason })

/** Propose the standard two-group plan on a cluster world. */
function proposeTwoGroups(world) {
  return world.engine.proposeCluster({
    agent: world.head,
    groups: [clusterGroup('left', ['F002', 'F004']), clusterGroup('right', ['F003', 'F006'])],
    note: 'ready',
  })
}

/** Assert a RelayError with the given code and a message matching `pattern`. */
const refusal = (pattern, code = RELAY_CODES.invalid) => error => error instanceof RelayError && error.code === code && pattern.test(error.message)

check('proposeCluster refuses every malformed or unsafe proposal', () => {
  const world = clusterWorld()
  const propose = (groups, agent = world.head) => () => world.engine.proposeCluster({ agent, groups })
  const outsider = outsiderIn(world, 'session-outsider').agent
  assert.throws(propose([clusterGroup('a', ['F002'])], outsider), refusal(/does not belong to a chain/))
  world.local.update(world.chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-other', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-head' })
  })
  const other = world.makeAgent('session-other')
  assert.throws(propose([clusterGroup('a', ['F002'])], other), refusal(/only the chain's current session/))
  // groups shape
  assert.throws(propose(undefined), refusal(/groups must be a non-empty array/))
  assert.throws(propose([]), refusal(/groups must be a non-empty array/))
  assert.throws(propose([1, 2, 3, 4, 5].map(n => clusterGroup(`g${n}`, ['F002']))), refusal(/at most 4 groups/))
  assert.throws(propose([clusterGroup('', ['F002'])]), refusal(/groups\[0\]\.title/))
  assert.throws(propose([clusterGroup('a', [])]), refusal(/groups\[0\]\.features/))
  assert.throws(propose([clusterGroup('a', [7])]), refusal(/groups\[0\]\.features/))
  assert.throws(propose([clusterGroup('a', ['F002'], 'copy')]), refusal(/groups\[0\]\.isolation/))
  assert.throws(propose([clusterGroup('a', ['F002'], 'shared', '  ')]), refusal(/groups\[0\]\.reason/))
  // feature state
  assert.throws(propose([clusterGroup('a', ['F404'])]), refusal(/feature F404 does not exist/))
  assert.throws(propose([clusterGroup('a', ['F001'])]), refusal(/feature F001 already passes/))
  assert.throws(propose([clusterGroup('a', ['F002']), clusterGroup('b', ['F002'])]), refusal(/feature F002 appears in more than one group \(G1 and G2\)/))
  assert.throws(propose([clusterGroup('a', ['F002', 'F004']), clusterGroup('b', ['F004'])]), refusal(/feature F004 appears in more than one group/))
  assert.throws(propose([clusterGroup('a', ['F002']), clusterGroup('b', ['F004'])]), refusal(/F004 \(group G2\) depends on F002 \(group G1\); put both in the same group/))
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F003', assignedSessionId: 'session-other' }])
  assert.throws(propose([clusterGroup('a', ['F003'])]), refusal(/feature F003 is already delegated to session-other/))
  // chain state
  const plan = withPlanMode(world, { 'session-head': { active: true } })
  assert.throws(propose([clusterGroup('a', ['F002'])]), refusal(/plan is not approved yet; present it through exit_plan_mode first/))
  plan.states.set('session-head', { active: false })
  world.local.update(world.chain.chainId, record => { record.status = 'active' })
  assert.throws(propose([clusterGroup('a', ['F002'])]), refusal(/is active; only a planning chain/))
  assert.equal(world.local.readChain(world.chain.chainId).launchPlan, undefined, 'a refusal must write nothing')
  assert.equal(world.engine.fingerprints.get(world.chain.chainId), undefined, 'a refusal must not freeze the list')
})

check('proposeCluster stores the launch plan, leaves the list unfrozen, audits, and status shows launchPending', () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  const before = world.engine.status().find(item => item.chainId === chainId)
  assert.equal(before.launchPending, false)
  assert.equal(before.mode, 'cluster')
  const result = proposeTwoGroups(world)
  assert.equal(result.waitingFor, 'nothing: the plugin launches the plan now')
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.groups.map(group => group.id), ['G1', 'G2'])
  assert.deepEqual(result.groups[0], { id: 'G1', title: 'left', features: ['F002', 'F004'], isolation: 'shared', reason: 'because left' })
  const record = world.local.readChain(chainId)
  assert.equal(record.status, 'planning')
  assert.equal(record.launchPlan.proposedBy, 'session-head')
  assert.equal(record.launchPlan.note, 'ready')
  assert.equal(typeof record.launchPlan.proposedAt, 'string')
  assert.deepEqual(record.launchPlan.groups, result.groups)
  assert.equal(world.engine.fingerprints.get(chainId), undefined, 'the list is frozen at launch, not by a proposal')
  assert.equal(auditOf(world, 'features.frozen').length, 0)
  assert.deepEqual(auditOf(world, 'cluster.proposed')[0].detail, { groups: 2, conflicts: 0 })
  const after = world.engine.status().find(item => item.chainId === chainId)
  assert.equal(after.launchPending, true, 'the status cache must notice the new launch plan')
  // A second proposal overwrites the first.
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('only', ['F002'])] })
  const second = world.local.readChain(chainId).launchPlan
  assert.equal(second.groups.length, 1)
  assert.equal(second.note, '')
  assert.equal(auditOf(world, 'features.frozen').length, 0)
  assert.equal(auditOf(world, 'cluster.proposed').length, 2)
})

check('clusterConflicts: exact path, directory prefix, sibling that is not a prefix, worktree compared as main, unknown scope', () => {
  const doc = features => ({ features: features.map(([id, files]) => ({ id, title: id, ...(files === undefined ? {} : { files }) })) })
  const shared = (id, features) => ({ id, isolation: 'shared', features })
  const exact = clusterConflicts(doc([['A', ['src\\x.js']], ['B', ['src/x.js']]]), [shared('G1', ['A']), shared('G2', ['B'])])
  assert.deepEqual(exact, [{ kind: 'overlap', groups: ['G1', 'G2'], features: ['A', 'B'], path: 'src/x.js' }])
  const prefix = clusterConflicts(doc([['A', ['a/b/']], ['B', ['a/b/c.js']]]), [shared('G1', ['A']), shared('G2', ['B'])])
  assert.equal(prefix.length, 1)
  assert.equal(prefix[0].kind, 'overlap')
  assert.equal(prefix[0].path, 'a/b', 'the covering directory is reported')
  const reversed = clusterConflicts(doc([['A', ['a/b/c.js']], ['B', ['a/b']]]), [shared('G1', ['A']), shared('G2', ['B'])])
  assert.equal(reversed.length, 1, 'the prefix may sit on either side')
  const sibling = clusterConflicts(doc([['A', ['a/b']], ['B', ['a/bc.js']]]), [shared('G1', ['A']), shared('G2', ['B'])])
  assert.deepEqual(sibling, [], 'a/b is not a prefix of a/bc.js')
  const worktree = clusterConflicts(doc([['A', ['a']], ['B', ['a']]]), [shared('G1', ['A']), { id: 'G2', isolation: 'worktree', features: ['B'] }])
  assert.deepEqual(worktree, [{ kind: 'overlap', groups: ['G1', 'main'], features: ['A', 'B'], path: 'a' }], 'a worktree group stays with the planning session, which is compared as main')
  const same = clusterConflicts(doc([['A', ['a']], ['B', ['a']]]), [shared('G1', ['A', 'B'])])
  assert.deepEqual(same, [], 'features in one group run in order and cannot collide')
  const unknown = clusterConflicts(doc([['A', undefined], ['B', ['x']], ['C', undefined]]), [shared('G1', ['A', 'B']), { id: 'G2', isolation: 'worktree', features: ['C'] }])
  assert.deepEqual(unknown, [{ kind: 'unknown-scope', groups: ['G1'], features: ['A'] }])
})

check('EFF2: the head chooses its workers\' MCP servers with the proposal; the detail shows it; a bad value is refused', () => {
  const world = clusterWorld()
  assert.equal(world.local.readChain(world.chain.chainId).workerMcp, undefined)
  assert.throws(() => world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('a', ['F002'])], workerMcp: 'some' }), refusal(/workerMcp must be relay or all/))
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('a', ['F002'])], workerMcp: 'relay' })
  assert.equal(world.local.readChain(world.chain.chainId).workerMcp, 'relay')
  assert.equal(world.engine.detail(world.chain.chainId).workerMcp, 'relay')
  // A later proposal without it keeps the choice.
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('a', ['F002'])] })
  assert.equal(world.local.readChain(world.chain.chainId).workerMcp, 'relay')
})

check('proposeCluster reports overlap and unknown scope as conflicts without refusing', () => {
  const world = clusterWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [
      { id: 'F002', title: 'second', files: ['src/a'] },
      { id: 'F003', title: 'third', files: ['src/a/deep'] },
      { id: 'F005', title: 'fifth' },
    ],
  })
  const result = world.engine.proposeCluster({
    agent: world.head,
    groups: [clusterGroup('a', ['F002']), clusterGroup('b', ['F003']), clusterGroup('c', ['F005'])],
  })
  assert.deepEqual(result.conflicts.map(item => item.kind).sort(), ['overlap', 'unknown-scope'])
  const overlap = result.conflicts.find(item => item.kind === 'overlap')
  assert.deepEqual(overlap, { kind: 'overlap', groups: ['G1', 'G2'], features: ['F002', 'F003'], path: 'src/a' })
  assert.deepEqual(world.local.readChain(world.chain.chainId).launchPlan.conflicts, result.conflicts)
  assert.deepEqual(auditOf(world, 'cluster.proposed')[0].detail, { groups: 3, conflicts: 2 })
})

await checkAsync('launchCluster opens one worker per shared group and activates the chain', async () => {
  const world = clusterWorld()
  const goals = withGoals(world)
  const plan = withPlanMode(world, { 'session-head': { active: false } })
  proposeTwoGroups(world)
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(result.status, 'active')
  assert.deepEqual(result.results, [
    { id: 'G1', launched: true, sessionId: 'session-w1' },
    { id: 'G2', launched: true, sessionId: 'session-w2' },
  ])
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'active')
  assert.equal(typeof chain.launchedAt, 'string')
  assert.equal(chain.lastError, null)
  assert.deepEqual(chain.launchPlan.results, result.results)
  assert.equal(typeof chain.launchPlan.launchedAt, 'string')
  assert.equal(chain.launchPlan.groups.length, 2, 'the plan stays for the panel to show')
  const owner = id => world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === id).assignedSessionId
  assert.deepEqual(['F002', 'F004', 'F003', 'F006', 'F005'].map(owner), ['session-w1', 'session-w1', 'session-w2', 'session-w2', null])
  const worker = chain.sessions.find(session => session.sessionId === 'session-w1')
  assert.equal(worker.role, 'worker')
  assert.equal(worker.parentSessionId, 'session-head')
  const prompts = world.calls.filter(call => call.kind === 'prompt')
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].text, /<relay_delegation>/)
  assert.ok(prompts[0].text.includes('subagent') && prompts[0].text.includes('relay_spawn'))
  assert.ok(prompts[0].text.includes('Cluster group G1: left. because left'), 'the group note reaches the worker')
  assert.equal(auditOf(world, 'cluster.launched').length, 1)
  assert.deepEqual(auditOf(world, 'cluster.launched')[0].detail, { results: result.results })
  assert.equal(auditOf(world, 'delegation.created')[0].actor, 'host')
  const notice = world.calls.find(call => call.kind === 'followup' && call.sessionId === 'session-head')
  assert.match(notice.text, /<relay_cluster_launched>/)
  assert.ok(notice.text.includes('session-w1') && notice.text.includes('F002, F004') && notice.text.includes('F005'))
  // goals: one for the head and one per worker, each recorded as the plugin's own
  assert.deepEqual(goals.ops('create').map(op => op.agentId), ['session-w1', 'session-w2', 'session-head'])
  assert.equal(goals.ops('create')[0].objective, 'cluster objective — cluster group left: features F002, F004')
  assert.equal(goals.ops('create')[0].maxGoalRounds, 16)
  const entry = id => chain.sessions.find(session => session.sessionId === id)
  assert.equal(entry('session-w1').goalId, 'goal-for-session-w1')
  assert.equal(entry('session-w1').goalSeeded, true)
  assert.equal(entry('session-head').goalId, 'goal-for-session-head')
  assert.equal(entry('session-head').goalSeeded, true)
  assert.equal(plan.sets.length, 0)
})

await checkAsync('launchCluster seeds native goals regardless of the deprecated clusterGoals switch, and keeps an existing head goal', async () => {
  const off = clusterWorld({ clusterGoals: false })
  const offGoals = withGoals(off)
  proposeTwoGroups(off)
  await off.engine.launchCluster({ chainId: off.chain.chainId })
  assert.deepEqual(offGoals.ops('create').map(op => op.agentId), ['session-w1', 'session-w2', 'session-head'], 'workers and the head get native goals even with the legacy switch off')
  const kept = clusterWorld()
  const keptGoals = withGoals(kept, { 'session-head': goalView() })
  proposeTwoGroups(kept)
  await kept.engine.launchCluster({ chainId: kept.chain.chainId })
  assert.deepEqual(keptGoals.ops('create').map(op => op.agentId), ['session-w1', 'session-w2'], 'the head already had a goal')
  assert.equal(kept.local.readChain(kept.chain.chainId).sessions[0].goalId, undefined)
  // A head session reused from a finished chain carries a completed goal: the new
  // cluster launch replaces it with a fresh chain goal so the head can auto-continue.
  const reused = clusterWorld()
  const reusedGoals = withGoals(reused, { 'session-head': goalView({ id: 'goal-previous-chain', phase: 'complete', activation: 'disarmed' }) })
  proposeTwoGroups(reused)
  await reused.engine.launchCluster({ chainId: reused.chain.chainId })
  assert.deepEqual(reusedGoals.ops('create').map(op => op.agentId), ['session-w1', 'session-w2', 'session-head'], 'the completed goal is replaced for the reused head')
  assert.equal(reused.local.readChain(reused.chain.chainId).sessions.find(session => session.sessionId === 'session-head').goalId, 'goal-for-session-head')
  assert.equal(reusedGoals.views.get('session-head').phase, 'active')
  assert.equal(reusedGoals.views.get('session-head').activation, 'armed')
  assert.ok(auditOf(reused, 'goal.seeded').some(record => record.detail?.goalId === 'goal-for-session-head'))
  // A missing goals service is not an error.
  const bare = clusterWorld()
  proposeTwoGroups(bare)
  assert.equal((await bare.engine.launchCluster({ chainId: bare.chain.chainId })).status, 'active')
})

await checkAsync('launchCluster leaves a worktree group to the planning session', async () => {
  const world = clusterWorld()
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('fast', ['F002']), clusterGroup('heavy', ['F003'], 'worktree')] })
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(result.results[0].launched, true)
  assert.equal(result.results[1].launched, false)
  assert.match(result.results[1].reason, /not a git repository/)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.equal(features.find(feature => feature.id === 'F003').assignedSessionId, null)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
  assert.equal(world.local.readChain(world.chain.chainId).lastError, 'cluster groups not launched: G2', 'a worktree group that could not be isolated is a failed group now')
  const notice = world.calls.find(call => call.kind === 'followup' && call.sessionId === 'session-head').text
  assert.ok(notice.includes('F003') && /worktree/.test(notice))
})

await checkAsync('Fable review P17: a spawn whose first prompt fails closes the session it opened and releases the features', async () => {
  const world = clusterWorld({ failPrompt: true })
  world.local.update(world.chain.chainId, record => { record.status = 'active' })
  world.engine.remember(world.local.readChain(world.chain.chainId), world.local)
  await assert.rejects(world.engine.spawn({ agent: world.head, features: ['F003'] }), /prompt refused/)
  assert.deepEqual(world.calls.filter(call => call.kind === 'discard'), [{ kind: 'discard', sessionId: 'session-w1' }])
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === 'F003').assignedSessionId, null)
})

await checkAsync('launchCluster keeps going when one group fails and records which', async () => {
  const world = clusterWorld({ failCreate: [1] })
  proposeTwoGroups(world)
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.deepEqual(result.results[0], { id: 'G1', launched: false, reason: 'spawn failed: create 1 refused' })
  assert.deepEqual(result.results[1], { id: 'G2', launched: true, sessionId: 'session-w2' })
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'active')
  assert.equal(chain.lastError, 'cluster groups not launched: G1')
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.equal(features.find(feature => feature.id === 'F002').assignedSessionId, null, 'the failed group keeps its features')
  assert.equal(features.find(feature => feature.id === 'F003').assignedSessionId, 'session-w2')
  assert.equal(auditOf(world, 'cluster.launched').length, 1)
})

await checkAsync('launchCluster keeps the plan when every shared group fails', async () => {
  const world = clusterWorld({ failCreate: [1, 2] })
  proposeTwoGroups(world)
  await assert.rejects(() => world.engine.launchCluster({ chainId: world.chain.chainId }), refusal(/create 1 refused/, RELAY_CODES.io))
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'planning')
  assert.equal(chain.launchPlan.launchedAt, undefined)
  assert.equal(auditOf(world, 'cluster.launched').length, 0)
  assert.equal(world.engine.busyChains.has(world.chain.chainId), false, 'the busy mark must be released')
})

await checkAsync('GitHub #82 C8: a launch cut short keeps the groups it opened; the next launch opens only the rest', async () => {
  const world = clusterWorld()
  proposeTwoGroups(world)
  const chainId = world.chain.chainId
  const unmet = world.engine.unmetDependencies
  let calls = 0
  world.engine.unmetDependencies = function (...args) { calls += 1; if (calls === 2) throw new Error('relayd stopped'); return unmet.apply(this, args) }
  await assert.rejects(() => world.engine.launchCluster({ chainId }), /relayd stopped/)
  world.engine.unmetDependencies = unmet
  const cut = world.local.readChain(chainId)
  assert.equal(cut.status, 'planning')
  assert.deepEqual(cut.launchPlan.partial, [{ id: 'G1', launched: true, sessionId: 'session-w1' }])
  assert.deepEqual(world.engine.launchIssues(cut, world.local), [], 'its own worker does not count as delegated elsewhere')
  // A relayd that stopped while launching by itself left 'running': the next relayd tries it again when it loads the chains.
  world.engine.maybeAutoLaunch = autoLaunch
  world.local.update(chainId, record => { record.launchPlan = { ...record.launchPlan, auto: { status: 'running', at: 'x' }, partial: [...record.launchPlan.partial, { id: 'G9', launched: true, sessionId: 'session-gone' }] } })
  world.engine.resumeEvaluations()
  for (let i = 0; i < 500 && world.local.readChain(chainId).status === 'planning'; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  const chain = world.local.readChain(chainId)
  assert.equal(chain.status, 'active')
  assert.deepEqual(chain.launchPlan.results, [{ id: 'G1', launched: true, sessionId: 'session-w1' }, { id: 'G2', launched: true, sessionId: 'session-w2' }])
  assert.equal(chain.launchPlan.partial, undefined)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 2, 'G1 was not opened twice')
})

/** Wait until the plugin's own launch of a plan has ended. */
async function autoLaunchSettled(world) {
  for (let i = 0; i < 2000 && world.local.readChain(world.chain.chainId).launchPlan?.auto?.status === 'running'; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  return world.local.readChain(world.chain.chainId)
}

await checkAsync('a plan nothing stands in the way of launches by itself; nobody is asked while it runs', async () => {
  const world = clusterWorld()
  world.engine.maybeAutoLaunch = autoLaunch
  const chainId = world.chain.chainId
  const result = proposeTwoGroups(world)
  assert.equal(result.waitingFor, 'nothing: the plugin launches the plan now')
  assert.equal(world.local.readChain(chainId).launchPlan.auto.status, 'running')
  world.engine.statusCache = null
  assert.equal(world.engine.status().find(item => item.chainId === chainId).launchPending, false, 'no launch card while it runs')
  const chain = await autoLaunchSettled(world)
  assert.equal(chain.status, 'active')
  assert.equal(chain.launchPlan.auto.status, 'launched')
  assert.equal(typeof chain.launchPlan.launchedAt, 'string')
  assert.equal(auditOf(world, 'cluster.auto-launch').length, 1)
  assert.equal(auditOf(world, 'cluster.launched').length, 1)
  assert.equal(await autoLaunch.call(world.engine, chainId), false, 'a launched plan is not launched again')
})

await checkAsync('a plan the plugin could not launch by itself goes to the human, with why', async () => {
  const world = clusterWorld({ failCreate: [1, 2] })
  world.engine.maybeAutoLaunch = autoLaunch
  const chainId = world.chain.chainId
  proposeTwoGroups(world)
  const chain = await autoLaunchSettled(world)
  assert.equal(chain.status, 'planning')
  assert.equal(chain.launchPlan.auto.status, 'failed')
  assert.match(chain.launchPlan.auto.message, /create 1 refused/)
  assert.equal(auditOf(world, 'cluster.auto-launch-failed').length, 1)
  world.engine.statusCache = null
  assert.equal(world.engine.status().find(item => item.chainId === chainId).launchPending, true, 'the launch card is back')
  // DSH has no relayd inbox: the panel's launch card reads the same failed-auto record from chainDetail.
  const detail = world.engine.detail(chainId)
  assert.equal(detail.launchPlan.auto.status, 'failed')
  assert.match(detail.launchPlan.auto.message, /create 1 refused/)
})

await checkAsync('a plan with something in its way is not launched by itself: the proposal says what it waits for', async () => {
  const world = clusterWorld()
  let called = 0
  world.engine.maybeAutoLaunch = async () => { called += 1; return false }
  world.local.update(world.chain.chainId, (record) => { record.blocker = { kind: 'decision', who: 'human', action: 'which first', since: 'now' } })
  const result = proposeTwoGroups(world)
  assert.equal(result.waitingFor, 'a human to launch it in the relay panel')
  assert.match(result.launchIssues[0], /open blocker/)
  assert.equal(called, 0)
  // Called anyway (a mapping review passing while a blocker is open), it launches nothing and marks nothing.
  assert.equal(await autoLaunch.call(world.engine, world.chain.chainId), false)
  const chain = world.local.readChain(world.chain.chainId)
  assert.deepEqual([chain.status, chain.launchPlan.auto], ['planning', undefined])
})

await checkAsync('a launch where every group fails freezes nothing; a successful one freezes once and then refuses a rename', async () => {
  const failed = clusterWorld({ failCreate: [1, 2] })
  proposeTwoGroups(failed)
  await assert.rejects(() => failed.engine.launchCluster({ chainId: failed.chain.chainId }), refusal(/create 1 refused/, RELAY_CODES.io))
  assert.equal(failed.engine.fingerprints.get(failed.chain.chainId), undefined, 'a failed launch must not leave a fingerprint')
  assert.equal(auditOf(failed, 'features.frozen').length, 0, 'a failed launch must not record the freeze')
  const world = clusterWorld()
  proposeTwoGroups(world)
  await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(auditOf(world, 'features.frozen').length, 1)
  assert.notEqual(world.engine.fingerprints.get(world.chain.chainId), undefined)
  const later = world.local.readFeatures(world.chain.chainId)
  later.features.find(feature => feature.id === 'F005').title = 'renamed after the launch'
  world.local.writeFeatures(world.chain.chainId, later)
  assert.throws(() => world.engine.checkpoint({ agent: world.head, note: 'x' }), refusal(/no longer matches the frozen list/, RELAY_CODES.drift))
})

await checkAsync('the launch freezes the list that was validated, so a rename while the groups open is drift', async () => {
  const world = clusterWorld()
  proposeTwoGroups(world)
  const original = world.engine.ctx.get
  const controller = original('sessionController')
  world.engine.ctx.get = name => (name === 'sessionController'
    ? {
        ...controller,
        async create(request) {
          const during = world.local.readFeatures(world.chain.chainId)
          during.features.find(feature => feature.id === 'F005').title = 'renamed while the groups open'
          world.local.writeFeatures(world.chain.chainId, during)
          return controller.create(request)
        },
      }
    : original(name))
  await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(world.engine.fingerprints.get(world.chain.chainId).features.find(feature => feature.id === 'F005').title, 'fifth')
  assert.deepEqual(auditOf(world, 'features.frozen')[0].detail, { features: 6 })
  assert.throws(() => world.engine.checkpoint({ agent: world.head, note: 'x' }), refusal(/renamed: F005/, RELAY_CODES.drift))
})

await checkAsync('a fingerprint that cannot be written does not fail the launch', async () => {
  const world = clusterWorld()
  proposeTwoGroups(world)
  world.engine.fingerprints.set = () => { throw new Error('disk full') }
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(result.status, 'active')
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 2)
})

/** Write a brief that is newer than the one the current head received. */
function writeFreshBrief(world) {
  world.local.writeHandoff(world.chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: pass the chain on\n<!-- /relay:state -->\n')
}

await checkAsync('a cluster handoff re-seeds the head goal, keeps the workers visible, and forwards reports', async () => {
  const world = clusterWorld()
  const goals = withGoals(world)
  proposeTwoGroups(world)
  await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.ok(goals.ops('create').some(op => op.agentId === 'session-head'), 'the launch seeds the head goal')

  writeFreshBrief(world)
  const handed = await world.engine.handoff(world.local.readChain(world.chain.chainId), world.head, 'manual', world.local)
  const newHead = handed.newSessionId
  assert.ok(typeof newHead === 'string' && newHead !== 'session-head')

  // The cluster head keeps driving after the handoff even though seedGoalOnHandoff is off.
  assert.equal(goals.ops('create').filter(op => op.agentId === newHead).length, 1)
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === newHead)
  assert.equal(entry.goalId, `goal-for-${newHead}`)
  assert.equal(entry.goalSeeded, true)

  // The handoff prompt must tell the new head that it is running a cluster.
  const prompt = world.calls.filter(call => call.kind === 'prompt').at(-1).text
  assert.match(prompt, /<relay_handoff>/)
  assert.match(prompt, /Cluster rules/)
  assert.ok(prompt.includes('session-w1') && prompt.includes('session-w2'), 'the workers must be named')

  // The new head's downstream view inherits the workers the previous head launched.
  const view = world.engine.sessionView(newHead)
  assert.equal(view.chain.mode, 'cluster')
  assert.deepEqual(view.children.map(child => child.sessionId).sort(), ['session-w1', 'session-w2'])

  // A worker reporting a passing feature wakes the new head; a progress-only note does not.
  const worker = world.agents.get('session-w1')
  const owned = world.local.readFeatures(world.chain.chainId).features
    .find(feature => feature.assignedSessionId === 'session-w1' && !feature.passes)
  world.calls.length = 0
  world.engine.checkpoint({ agent: worker, features: [{ id: owned.id, passes: true, evidence: 'ran it', coverage: 'full' }] })
  const notice = world.calls.find(call => call.kind === 'followup' && call.sessionId === newHead)
  assert.ok(notice, 'the worker report must wake the new head')
  assert.match(notice.text, /<relay_worker_report>/)
  assert.ok(notice.text.includes(owned.id))
  // UI18: what the worker still owns is counted from features.json (it was always "no unfinished features left").
  const left = world.local.readFeatures(world.chain.chainId).features.filter(feature => feature.assignedSessionId === 'session-w1' && !feature.passes).map(feature => feature.id)
  assert.ok(left.length > 0, 'the fixture leaves the worker another feature')
  assert.ok(notice.text.includes(`Its unfinished features: ${left.join(', ')}`), notice.text)

  world.calls.length = 0
  world.engine.checkpoint({ agent: worker, note: 'still working' })
  assert.equal(world.calls.filter(call => call.kind === 'followup' && call.sessionId === newHead).length, 0)
})

await checkAsync('a cluster handoff seeds a fresh native head goal regardless of the deprecated clusterGoals switch', async () => {
  const world = clusterWorld({ clusterGoals: false })
  const goals = withGoals(world)
  proposeTwoGroups(world)
  await world.engine.launchCluster({ chainId: world.chain.chainId })
  const before = goals.ops('create').length
  assert.equal(before, 3, 'workers and head already have native goals')
  writeFreshBrief(world)
  const handed = await world.engine.handoff(world.local.readChain(world.chain.chainId), world.head, 'manual', world.local)
  const creates = goals.ops('create')
  assert.equal(creates.length, before + 1)
  assert.equal(creates.at(-1).agentId, handed.newSessionId)
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === handed.newSessionId)
  assert.equal(entry.goalId, `goal-for-${handed.newSessionId}`)
})

await checkAsync('previewCluster reports conflicts with group positions and waiting groups, and writes nothing', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  const stored = proposeTwoGroups(world)
  const before = world.local.readChain(chainId)
  const auditBefore = world.engine.audit(chainId, 200).length
  const preview = (await world.engine.previewCluster({ chainId, groups: [clusterGroup('late', ['F004']), clusterGroup('now', ['F003'])] }))
  assert.deepEqual(preview, {
    issues: [],
    conflicts: [{ kind: 'overlap', groups: ['G1', 'main'], features: ['F004', 'F002'], path: 'src/a' }],
    waiting: [{ index: 0, waitsFor: ['F002'] }],
  })
  const unknown = (await world.engine.previewCluster({ chainId, groups: [clusterGroup('x', ['F002']), clusterGroup('y', ['F005'])] }))
  assert.deepEqual(unknown.conflicts.find(item => item.kind === 'unknown-scope'), { kind: 'unknown-scope', groups: ['G2'], features: ['F005'] })
  assert.deepEqual(world.local.readChain(chainId), before, 'a preview must not change the chain record')
  assert.equal(world.local.readChain(chainId).launchPlan.groups.length, stored.groups.length)
  assert.equal(world.engine.audit(chainId, 200).length, auditBefore, 'a preview must not audit')
  // Without groups the stored plan is read.
  assert.deepEqual((await world.engine.previewCluster({ chainId })).conflicts, [])
  assert.deepEqual((await world.engine.previewCluster({ chainId })).waiting, [])
  assert.deepEqual((await world.engine.previewCluster({ chainId })).issues, [])
})

await checkAsync('previewCluster lists every launch issue instead of throwing, and refuses a chain that is not planning', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  const preview = async groups => (await world.engine.previewCluster({ chainId, groups }))
  // Preconditions first: without a stored plan nothing else is looked at.
  const bare = await preview([clusterGroup('a', ['F404'])])
  assert.deepEqual(bare, {
    issues: [{ code: 'no-plan', message: `chain ${chainId} has no launch plan yet; the planning session must call relay_propose first` }],
    conflicts: [],
    waiting: [],
  })
  proposeTwoGroups(world)
  const cross = await preview([clusterGroup('a', ['F002']), clusterGroup('b', ['F004'])])
  assert.deepEqual(cross.issues, [{
    code: 'cross-group-dependency',
    message: 'feature F004 (group G2) depends on F002 (group G1); put both in the same group',
    feature: 'F004',
    dependency: 'F002',
    index: 1,
    dependencyIndex: 0,
  }])
  assert.deepEqual([cross.conflicts, cross.waiting], [[], []])
  assert.deepEqual((await preview([clusterGroup('a', ['F404'])])).issues, [{ code: 'unknown-feature', message: 'feature F404 does not exist', feature: 'F404', index: 0 }])
  assert.deepEqual((await preview([])).issues.map(issue => issue.code), ['invalid-groups'])
  world.engine.checkpoint({ agent: world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  const blocked = await preview([clusterGroup('a', ['F404'])])
  assert.deepEqual(blocked.issues, [{
    code: 'blocker',
    message: `chain ${chainId} has an open blocker ("supply the API key"); clear it before launching`,
    action: 'supply the API key',
  }], 'a precondition issue skips the group checks')
  assert.deepEqual([blocked.conflicts, blocked.waiting], [[], []])
  world.local.update(chainId, record => { record.status = 'active' })
  await assert.rejects(() => preview([clusterGroup('a', ['F002'])]), refusal(/is active; only a planning chain/))
})

await checkAsync('every launch precondition is a previewCluster issue and makes launchCluster refuse with the same message', async () => {
  const launchOf = world => () => world.engine.launchCluster({ chainId: world.chain.chainId })
  const issueOf = async (world, code) => {
    const issues = (await world.engine.previewCluster({ chainId: world.chain.chainId })).issues
    assert.deepEqual(issues.map(issue => issue.code), [code])
    return issues[0]
  }
  const noPlan = clusterWorld()
  const noPlanIssue = await issueOf(noPlan, 'no-plan')
  await assert.rejects(launchOf(noPlan), error => error instanceof RelayError && error.code === RELAY_CODES.invalid && error.message === noPlanIssue.message)

  const busy = clusterWorld()
  proposeTwoGroups(busy)
  busy.engine.busyChains.add(busy.chain.chainId)
  const busyIssue = await issueOf(busy, 'busy')
  await assert.rejects(launchOf(busy), error => error instanceof RelayError && error.code === RELAY_CODES.invalid && error.message === busyIssue.message)

  const unloaded = clusterWorld()
  proposeTwoGroups(unloaded)
  unloaded.agents.delete('session-head')
  const unloadedIssue = await issueOf(unloaded, 'not-loaded')
  await assert.rejects(launchOf(unloaded), error => error instanceof RelayError && error.code === RELAY_CODES.notFound && error.message === unloadedIssue.message)

  const pending = clusterWorld()
  proposeTwoGroups(pending)
  withPlanMode(pending, { 'session-head': { active: true } })
  const pendingIssue = await issueOf(pending, 'plan-pending')
  await assert.rejects(launchOf(pending), error => error instanceof RelayError && error.code === RELAY_CODES.invalid && error.message === pendingIssue.message)

  const blocked = clusterWorld()
  proposeTwoGroups(blocked)
  blocked.engine.checkpoint({ agent: blocked.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  const blockedIssue = await issueOf(blocked, 'blocker')
  assert.equal(blockedIssue.action, 'supply the API key')
  await assert.rejects(launchOf(blocked), error => error instanceof RelayError && error.code === RELAY_CODES.invalid && error.message === blockedIssue.message)

  const several = clusterWorld()
  proposeTwoGroups(several)
  several.engine.busyChains.add(several.chain.chainId)
  several.agents.delete('session-head')
  assert.deepEqual((await several.engine.previewCluster({ chainId: several.chain.chainId })).issues.map(issue => issue.code), ['busy', 'not-loaded'], 'all preconditions are listed, in order')
  for (const world of [noPlan, busy, unloaded, pending, blocked]) assert.equal(world.calls.filter(call => call.kind === 'create').length, 0)
})

await checkAsync('previewCluster returns every group issue with its position', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  world.local.writeFeatures(chainId, { version: 1, objective: 'cluster objective', features: [{ id: 'F002', title: 'second' }] })
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('seed', ['F002'])] })
  world.local.writeFeatures(chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [
      { id: 'F002', title: 'second' },
      { id: 'F003', title: 'third', dependsOn: ['F002', 'F09'] },
      { id: 'F004', title: 'fourth', dependsOn: ['F002'] },
      { id: 'F005', title: 'fifth', dependsOn: ['F003'] },
      { id: 'F006', title: 'sixth', passes: true, evidence: 'ran' },
      { id: 'F007', title: 'seventh', assignedSessionId: 'session-w9' },
    ],
  })
  const issues = (await world.engine.previewCluster({
    chainId,
    groups: [clusterGroup('a', ['F002']), clusterGroup('b', ['F003', 'F004']), clusterGroup('c', ['F005'])],
  })).issues
  assert.deepEqual(issues.map(({ code, feature, dependency, index, dependencyIndex }) => ({ code, feature, dependency, index, dependencyIndex })), [
    { code: 'cross-group-dependency', feature: 'F003', dependency: 'F002', index: 1, dependencyIndex: 0 },
    { code: 'missing-dependency', feature: 'F003', dependency: 'F09', index: 1, dependencyIndex: undefined },
    { code: 'cross-group-dependency', feature: 'F004', dependency: 'F002', index: 1, dependencyIndex: 0 },
    { code: 'cross-group-dependency', feature: 'F005', dependency: 'F003', index: 2, dependencyIndex: 1 },
  ])
  assert.equal(issues[1].message, 'feature F003 depends on F09, which is not in features.json')
  const mixed = (await world.engine.previewCluster({
    chainId,
    groups: [clusterGroup('a', ['F002', 'F006', 'F007']), clusterGroup('b', ['F002', 'F404']), { title: 'bad' }],
  })).issues
  assert.deepEqual(mixed.map(({ code, feature, index }) => ({ code, feature, index })), [
    { code: 'feature-passes', feature: 'F006', index: 0 },
    { code: 'feature-delegated', feature: 'F007', index: 0 },
    { code: 'duplicate-feature', feature: 'F002', index: 1 },
    { code: 'unknown-feature', feature: 'F404', index: 1 },
    { code: 'invalid-groups', feature: undefined, index: 2 },
    { code: 'invalid-groups', feature: undefined, index: 2 },
    { code: 'invalid-groups', feature: undefined, index: 2 },
    { code: 'missing-dependency', feature: 'F003', index: undefined },
  ])
  assert.equal((await world.engine.previewCluster({ chainId, groups: [1, 2, 3, 4, 5].map(n => clusterGroup(`g${n}`, ['F002'])) })).issues[0].code, 'invalid-groups')
})

await checkAsync('launchCluster refuses unsafe states', async () => {
  const world = clusterWorld()
  const launch = groups => () => world.engine.launchCluster({ chainId: world.chain.chainId, groups })
  await assert.rejects(launch(), refusal(/has no launch plan/))
  proposeTwoGroups(world)
  const plan = withPlanMode(world, { 'session-head': { active: true } })
  await assert.rejects(launch(), refusal(/plan is not approved yet/))
  plan.states.set('session-head', { active: false })
  world.engine.busyChains.add(world.chain.chainId)
  await assert.rejects(launch(), refusal(/busy/))
  world.engine.busyChains.delete(world.chain.chainId)
  world.agents.delete('session-head')
  await assert.rejects(launch(), refusal(/open the planning session first/, RELAY_CODES.notFound))
  world.agents.set('session-head', world.head)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'nothing may be created by a refused launch')
  world.local.update(world.chain.chainId, record => { record.status = 'active' })
  await assert.rejects(launch(), refusal(/is active; only a planning chain/))
})

await checkAsync('launchCluster validates groups edited by the human and launches them as edited', async () => {
  const world = clusterWorld()
  proposeTwoGroups(world)
  const launch = groups => () => world.engine.launchCluster({ chainId: world.chain.chainId, groups })
  await assert.rejects(launch([clusterGroup('a', ['F002']), clusterGroup('b', ['F002'])]), refusal(/appears in more than one group/))
  await assert.rejects(launch([clusterGroup('a', ['F002']), clusterGroup('b', ['F004'])]), refusal(/put both in the same group/))
  await assert.rejects(launch([1, 2, 3, 4, 5].map(n => clusterGroup(`g${n}`, ['F002']))), refusal(/at most 4 groups/))
  assert.equal(world.local.readChain(world.chain.chainId).status, 'planning')
  const edited = [clusterGroup('solo', ['F003', 'F002', 'F004'], 'shared', 'human merged them')]
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId, groups: edited })
  assert.equal(result.results.length, 1)
  const stored = world.local.readChain(world.chain.chainId).launchPlan
  assert.deepEqual(stored.groups.map(group => group.features), [['F003', 'F002', 'F004']])
  assert.equal(world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === 'F006').assignedSessionId, null)
})

await checkAsync('spawnWorker skips plan mode inheritance for a cluster worker only', async () => {
  const world = clusterWorld()
  const plan = withPlanMode(world, { 'session-head': { active: true } })
  const chain = world.local.readChain(world.chain.chainId)
  const features = world.local.readFeatures(world.chain.chainId).features
  await world.engine.spawnWorker(chain, world.local, world.head, [features[1]], { actor: 'host', cluster: true })
  assert.equal(plan.sets.length, 0)
  await world.engine.spawnWorker(chain, world.local, world.head, [features[2]], { actor: 'host' })
  assert.deepEqual(plan.sets, [{ sessionId: 'session-w2', active: true }])
})

check('a planning chain cannot be paused or resumed but can be deleted', () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  assert.throws(() => world.engine.setPaused({ chainId, paused: true }), refusal(/is planning; launch it or delete it/))
  assert.throws(() => world.engine.setPaused({ chainId, paused: false }), refusal(/is planning; launch it or delete it/))
  assert.equal(world.local.readChain(chainId).status, 'planning')
  const deleted = world.engine.deleteChain(chainId)
  assert.equal(deleted.status, 'planning')
  assert.equal(existsSync(world.local.paths(chainId).dir), false)
  assert.equal(existsSync(world.local.trashPaths(chainId).dir), true)
  assert.deepEqual(world.engine.chainIndex.entries(), [])
  assert.equal(world.engine.listDeleted()[0].status, 'planning')
})

check('detail, doc and the session view carry the cluster fields', () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  world.local.writeText(world.local.paths(chainId).spec, '# SPEC\n\nacceptance: it works\n')
  assert.match(world.engine.doc(chainId, 'spec').text, /acceptance: it works/)
  const empty = world.engine.detail(chainId)
  assert.equal(empty.mode, 'cluster')
  assert.equal(empty.launchPlan, null)
  assert.equal(empty.maxClusterSessions, 4)
  assert.deepEqual(empty.features.find(feature => feature.id === 'F004').files, ['src/a/deep'])
  assert.deepEqual(empty.features.find(feature => feature.id === 'F004').dependsOn, ['F002'])
  assert.deepEqual(empty.features.find(feature => feature.id === 'F005').files, [])
  assert.deepEqual(empty.features.find(feature => feature.id === 'F005').dependsOn, [])
  proposeTwoGroups(world)
  assert.equal(world.engine.detail(chainId).launchPlan.groups.length, 2)
  const view = world.engine.sessionView('session-head')
  assert.equal(view.chain.mode, 'cluster')
  assert.equal(view.chain.launchPending, true)
  const plain = fakeWorld()
  assert.equal(plain.engine.status()[0].mode, 'relay')
  assert.equal(plain.engine.status()[0].launchPending, false)
})

check('relay_start with mode cluster starts a planning chain', () => {
  const world = fakeWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const start = registered.get('relay_start')
  assert.deepEqual(start.parameters.properties.mode.enum, ['relay', 'cluster'])
  const { agent, sent } = plannerIn(world)
  assert.equal(start.execute({ objective: 'x', mode: 'bogus' }, { agent }).code, 'invalid_arguments')
  const result = start.execute({ objective: 'planned together', mode: 'cluster' }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'cluster')
  assert.match(sent[0], /<relay_cluster_planning>/)
  const plain = plannerIn(world, 'session-plain')
  const normal = start.execute({ objective: 'plain', mode: 'relay' }, { agent: plain.agent })
  assert.equal(normal.ok, true)
  assert.equal(normal.mode, undefined)
  assert.match(plain.sent[0], /<relay_start>/)
})

check('relay_propose records a proposal, and refuses bad input and bad state', () => {
  const world = clusterWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const propose = registered.get('relay_propose')
  assert.equal(propose.presentCall({}).title, 'Propose the cluster launch')
  const exec = { agent: world.head }
  assert.equal(propose.execute({}, exec).code, 'invalid_arguments')
  assert.equal(propose.execute({ groups: 'all' }, exec).code, 'invalid_arguments')
  assert.equal(propose.execute({ groups: [clusterGroup('a', 'F002')] }, exec).code, 'invalid_arguments')
  assert.equal(propose.execute({ groups: [{ ...clusterGroup('a', ['F002']), isolation: 3 }] }, exec).code, 'invalid_arguments')
  assert.equal(propose.execute({ groups: [clusterGroup('a', ['F002'])], note: 4 }, exec).code, 'invalid_arguments')
  assert.equal(propose.execute({ groups: [clusterGroup('a', ['F002'])] }, {}).code, 'no_agent')
  const refused = propose.execute({ groups: [clusterGroup('a', ['F404'])] }, exec)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, RELAY_CODES.invalid)
  assert.match(refused.message, /F404 does not exist/)
  const ok = propose.execute({ groups: [clusterGroup('left', ['F002']), clusterGroup('right', ['F003'])], note: 'n' }, exec)
  assert.equal(ok.ok, true)
  assert.equal(ok.waitingFor, 'nothing: the plugin launches the plan now')
  assert.equal(ok.groups.length, 2)
  assert.match(ok.message, /do not spawn sessions yourself/)
  assert.equal(world.local.readChain(world.chain.chainId).launchPlan.note, 'n')
})

await checkAsync('the remote exposes launchCluster and forwards the human edit', async () => {
  const world = clusterWorld()
  const remote = new RelayRemote(world.engine)
  await assert.rejects(() => remote.launchCluster(''), error => error instanceof RelayError && /chainId is required/.test(error.message))
  await assert.rejects(() => remote.launchCluster(world.chain.chainId), refusal(/has no launch plan/))
  proposeTwoGroups(world)
  const edited = [clusterGroup('merged', ['F002', 'F003', 'F004', 'F006'])]
  const result = await remote.launchCluster(world.chain.chainId, edited)
  assert.equal(result.status, 'active')
  assert.equal(result.results.length, 1, 'the edited groups, not the stored ones, were launched')
  const plain = clusterWorld()
  proposeTwoGroups(plain)
  const stored = await new RelayRemote(plain.engine).launchCluster(plain.chain.chainId, 'not an array')
  assert.equal(stored.results.length, 2, 'a non-array groups argument falls back to the stored plan')
})

await checkAsync('the remote exposes previewCluster and forwards the edited groups', async () => {
  const world = clusterWorld()
  const remote = new RelayRemote(world.engine)
  assert.throws(() => remote.previewCluster(''), error => error instanceof RelayError && /chainId is required/.test(error.message))
  assert.deepEqual((await remote.previewCluster(world.chain.chainId)).issues.map(issue => issue.code), ['no-plan'])
  proposeTwoGroups(world)
  assert.deepEqual((await remote.previewCluster(world.chain.chainId)), { issues: [], conflicts: [], waiting: [] })
  const edited = [clusterGroup('late', ['F004']), clusterGroup('now', ['F003'])]
  assert.deepEqual((await remote.previewCluster(world.chain.chainId, edited)), (await world.engine.previewCluster({ chainId: world.chain.chainId, groups: edited })))
  assert.equal((await remote.previewCluster(world.chain.chainId, edited)).waiting.length, 1, 'the edited groups, not the stored ones, were checked')
  assert.equal((await remote.previewCluster(world.chain.chainId, 'not an array')).waiting.length, 0, 'a non-array groups argument falls back to the stored plan')
})

// --- cluster mode: staged launch ---

/** The head's follow-up messages, newest last. */
const headTexts = world => world.calls.filter(call => call.kind === 'followup' && call.sessionId === 'session-head').map(call => call.text)

/** Pass F002 through a checkpoint from the head, as a session would. */
const passF002 = world => world.engine.checkpoint({
  agent: world.head,
  features: [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3/3 passed' }],
})

/** A planning world with a waiting group G1 (F004 needs the ungrouped F002) and a ready group G2. */
async function waitingWorld(overrides = {}) {
  const world = clusterWorld(overrides)
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('late', ['F004']), clusterGroup('now', ['F003'])] })
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  return { world, result }
}

await checkAsync('launchCluster holds back a group whose dependency is outside every group and unfinished', async () => {
  const { world, result } = await waitingWorld()
  assert.deepEqual(result.results[0], { id: 'G1', launched: false, waiting: true, waitsFor: ['F002'], reason: 'waits for F002 to pass' })
  assert.equal(result.results[1].launched, true)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'active')
  assert.equal(chain.lastError, null, 'a waiting group is not a failure')
  const owner = id => world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === id).assignedSessionId
  assert.equal(owner('F004'), null)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
  const notice = headTexts(world)[0]
  assert.ok(notice.includes('F002'), 'the dependency stays with the planning session')
  assert.match(notice, /group G1.*waits for F002/)
  assert.match(notice, /opened automatically/)
  assert.ok(!/- F004:/.test(notice), 'a waiting feature is not kept by the planning session')
  const summary = world.engine.status().find(item => item.chainId === world.chain.chainId)
  assert.equal('launchWaiting' in summary, false, 'nothing reads launchWaiting, so the summary must not carry it')
})

await checkAsync('launchCluster still activates the chain when every shared group waits', async () => {
  const world = clusterWorld()
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('a', ['F004']), clusterGroup('b', ['F006'])] })
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.deepEqual(result.results.map(item => item.waiting), [true, true])
  assert.deepEqual(result.results[1].waitsFor, ['F003'])
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
  assert.equal(world.local.readChain(world.chain.chainId).lastError, null)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0)
})

await checkAsync('a dependency that already passes does not make a group wait', async () => {
  const world = clusterWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [
      { id: 'F001', title: 'done', passes: true, evidence: 'ran true', files: ['x'] },
      { id: 'F002', title: 'second', files: ['a'], dependsOn: ['F001'] },
      { id: 'F003', title: 'third', files: ['b'], dependsOn: ['F001'] },
    ],
  })
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('a', ['F002']), clusterGroup('b', ['F003'])] })
  const result = await world.engine.launchCluster({ chainId: world.chain.chainId })
  assert.equal(result.results[0].launched, true, 'F001 passes, so G1 opens')
  assert.equal(result.results[1].launched, true, 'F001 passes, so G2 opens')
  // A plan can no longer name a missing dependency, but the check stays defensive for a list edited later.
  assert.deepEqual(world.engine.unmetDependencies({ features: [{ id: 'F003', dependsOn: ['F404'] }] }, { features: ['F003'] }), ['F404'])
})

await checkAsync('launchWaitingGroups opens the group once its dependency passes, and checkpoint triggers it', async () => {
  const { world } = await waitingWorld()
  const chainId = world.chain.chainId
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1, 'nothing opens while the dependency is open')
  const original = world.engine.launchWaitingGroups.bind(world.engine)
  const triggered = []
  world.engine.launchWaitingGroups = id => { triggered.push(id); return Promise.resolve() }
  passF002(world)
  assert.deepEqual(triggered, [chainId], 'checkpoint must trigger the release')
  world.engine.launchWaitingGroups = original
  await world.engine.launchWaitingGroups(chainId)
  const chain = world.local.readChain(chainId)
  const late = chain.launchPlan.results.find(item => item.id === 'G1')
  assert.equal(late.launched, true)
  assert.equal(late.waiting, undefined)
  assert.ok(world.agents.has(late.sessionId))
  const owner = world.local.readFeatures(chainId).features.find(feature => feature.id === 'F004').assignedSessionId
  assert.equal(owner, late.sessionId)
  assert.equal(chain.sessions.find(session => session.sessionId === late.sessionId).parentSessionId, 'session-head')
  assert.deepEqual(auditOf(world, 'cluster.group-launched')[0].detail, { id: 'G1', sessionId: late.sessionId })
  const notice = headTexts(world).at(-1)
  assert.match(notice, /<relay_cluster_group_opened>/)
  assert.ok(notice.includes(late.sessionId) && notice.includes('F004'))
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 2, 'an opened group is not opened twice')
  // A relay-mode checkpoint never reaches it.
  const plain = fakeWorld()
  let touched = false
  plain.engine.launchWaitingGroups = () => { touched = true; return Promise.resolve() }
  plain.engine.checkpoint({ agent: plain.oldAgent, note: 'x' })
  assert.equal(touched, false)
})

await checkAsync('GitHub #86: a group released onto a dirty workspace waits for a commit (the head told once) and opens once clean, without a failure', async () => {
  const { world } = await waitingWorld()
  const chainId = world.chain.chainId
  world.engine.featureReviewRetryMs = 20
  const open = world.engine.openClusterGroup.bind(world.engine)
  let dirty = 3
  world.engine.openClusterGroup = async (...args) => {
    if (dirty > 0) {
      dirty -= 1
      throw Object.assign(new Error('the workspace has uncommitted changes to tracked files (src/x.js); commit or stash them so the group starts from them'), { code: 'workspace_dirty', files: ['src/x.js'] })
    }
    return open(...args)
  }
  passF002(world)
  const g1 = () => world.local.readChain(chainId).launchPlan.results.find(item => item.id === 'G1')
  for (let i = 0; i < 100 && g1().waitsForClean !== true; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(g1().waiting, true, JSON.stringify(g1()))
  assert.deepEqual(g1().files, ['src/x.js'])
  assert.equal(world.local.readChain(chainId).lastError, null, 'no error card')
  await assert.rejects(() => world.engine.spawn({ agent: world.head, features: ['F004'] }), /once the workspace's uncommitted changes/)
  for (let i = 0; i < 300 && g1().launched !== true; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(dirty, 0)
  assert.equal(g1().launched, true, 'opened by itself once the workspace was clean')
  const texts = headTexts(world)
  assert.equal(texts.filter(text => text.includes('<relay_group_waits_for_commit>')).length, 1, 'told once, not at every retry')
  assert.match(texts.find(text => text.includes('<relay_group_waits_for_commit>')), /group G1 \(F004\).*src\/x\.js/)
  assert.ok(texts.some(text => text.includes('<relay_cluster_group_opened>')))
  assert.deepEqual([auditOf(world, 'cluster.group-waiting').length, auditOf(world, 'cluster.group-failed').length], [1, 0])
})

await checkAsync('GitHub #86: a waiting group that fails to open is told to the head with its features; a human can reopen it while its features are free', async () => {
  const { world } = await waitingWorld()
  const chainId = world.chain.chainId
  const open = world.engine.openClusterGroup.bind(world.engine)
  world.engine.openClusterGroup = async () => { throw new Error('git worktree add failed: disk full') }
  passF002(world)
  const g1 = () => world.local.readChain(chainId).launchPlan.results.find(item => item.id === 'G1')
  for (let i = 0; i < 100 && g1().waiting === true; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(g1().launched, false)
  assert.equal(g1().waiting, undefined)
  const told = headTexts(world).find(text => text.includes('<relay_cluster_group_not_opened>'))
  assert.ok(told, headTexts(world).join('\n---\n'))
  assert.match(told, /group G1 \(F004\): git worktree add failed: disk full/)
  assert.match(told, /yours now/)
  world.engine.openClusterGroup = open
  const reopened = await world.engine.relaunchGroup({ chainId, groupId: 'G1' })
  assert.equal(reopened.launched, true, JSON.stringify(reopened))
  assert.equal(world.local.readChain(chainId).lastError, null)
  assert.equal(auditOf(world, 'cluster.group-reopened')[0].actor, 'human')
  await assert.rejects(() => world.engine.relaunchGroup({ chainId, groupId: 'G1' }), /is open/)

  // Not once the head took one of its features.
  const other = (await waitingWorld()).world
  other.engine.openClusterGroup = async () => { throw new Error('boom') }
  passF002(other)
  const failedG1 = () => other.local.readChain(other.chain.chainId).launchPlan.results.find(item => item.id === 'G1')
  for (let i = 0; i < 100 && failedG1().waiting === true; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  other.local.patchFeatures(other.chain.chainId, [{ id: 'F004', assignedSessionId: 'relay-someone' }])
  await assert.rejects(() => other.engine.relaunchGroup({ chainId: other.chain.chainId, groupId: 'G1' }), /F004 already pass or are delegated/)
})

await checkAsync('evaluate also releases waiting groups for the chain head', async () => {
  const { world } = await waitingWorld()
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3/3 passed' }])
  const opened = []
  const original = world.engine.launchWaitingGroups.bind(world.engine)
  world.engine.launchWaitingGroups = id => { opened.push(id); return original(id) }
  await world.engine.evaluate(world.head)
  assert.deepEqual(opened, [world.chain.chainId])
})

await checkAsync('a waiting group whose open fails becomes a plain failure and is not retried', async () => {
  const { world } = await waitingWorld({ failCreate: [2] })
  const chainId = world.chain.chainId
  world.local.patchFeatures(chainId, [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3/3 passed' }])
  await world.engine.launchWaitingGroups(chainId)
  const chain = world.local.readChain(chainId)
  assert.deepEqual(chain.launchPlan.results.find(item => item.id === 'G1'), { id: 'G1', launched: false, reason: 'spawn failed: create 2 refused' })
  assert.match(chain.lastError, /cluster groups not launched: G1/)
  assert.match(auditOf(world, 'cluster.group-failed')[0].detail.error, /create 2 refused/)
  assert.equal(world.engine.busyChains.has(chainId), false)
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 2, 'no retry')
})

await checkAsync('launchWaitingGroups does nothing for relay chains, paused chains, a busy chain, or an unloaded head', async () => {
  const relay = fakeWorld()
  await relay.engine.launchWaitingGroups(relay.chain.chainId)
  assert.equal(relay.calls.filter(call => call.kind === 'create').length, 0)
  await relay.engine.launchWaitingGroups('chain-00000000-0000-4000-8000-000000000000')

  const { world } = await waitingWorld()
  const chainId = world.chain.chainId
  world.local.patchFeatures(chainId, [{ id: 'F002', passes: true, evidence: 'node two.mjs -> exit 0, 3/3 passed' }])
  const creates = () => world.calls.filter(call => call.kind === 'create').length
  world.engine.setPaused({ chainId, paused: true })
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(creates(), 1, 'a paused chain opens nothing')
  world.local.update(chainId, record => { record.status = 'active' })
  world.engine.busyChains.add(chainId)
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(creates(), 1, 'a busy chain opens nothing')
  world.engine.busyChains.delete(chainId)
  world.agents.delete('session-head')
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(creates(), 1, 'an unloaded head opens nothing')
  world.agents.set('session-head', world.head)
  await world.engine.launchWaitingGroups(chainId)
  assert.equal(creates(), 2)
})

function planningBrief(world, text = 'plan approved in chat; SPEC.md written, PLAN.md not yet. next: write PLAN.md and features.json, then relay_propose') {
  writeFileSync(world.local.paths(world.chain.chainId).handoff, `<!-- relay:state -->\n${text}\n<!-- /relay:state -->\n`)
  world.local.update(world.chain.chainId, (record) => {
    record.sessions[0].joinedAt = new Date(Date.now() - 60_000).toISOString()
    record.sessions[0].handoffHashAtJoin = 'the skeleton brief'
  })
}

await checkAsync('handoffNow hands a planning chain to a fresh planning session', async () => {
  const world = clusterWorld()
  planningBrief(world)
  const result = await world.engine.handoffNow({ chainId: world.chain.chainId })
  assert.ok(result.newSessionId)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'planning')
  const prompt = world.calls.find(call => call.kind === 'prompt' && call.sessionId === result.newSessionId)?.text ?? ''
  assert.match(prompt, /<relay_planning_handoff>/)
  assert.match(prompt, /<relay_cluster_planning>/)
  assert.doesNotMatch(prompt, /<relay_handoff>/)
})

// --- cluster mode: review fixes ---

/** Mount a context meter that reports one fixed pressure ratio for every session. */
function withPressure(world, ratio) {
  const original = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'tokenMeter'
    ? { contextPressure: () => ({ pressureTokens: Math.round(ratio * 1000), contextWindow: 1000 }), measure: () => ({ totalTokens: 0 }) }
    : original(name))
}

/** A launched two-group cluster whose head and both workers have plugin-created goals. */
async function launchedWithGoals(overrides = {}) {
  const world = clusterWorld(overrides)
  const goals = withGoals(world)
  proposeTwoGroups(world)
  await world.engine.launchCluster({ chainId: world.chain.chainId })
  return { world, goals }
}

/** Mark features as passing the way a session would, with evidence strong enough for finish. */
const passFeatures = (world, ids) => world.local.patchFeatures(
  world.chain.chainId,
  ids.map(id => ({ id, passes: true, evidence: 'node x.mjs -> exit 0, 3/3 passed' })),
)

await checkAsync('the list is frozen at launch: renames and additions made while planning are accepted', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  proposeTwoGroups(world)
  const edited = world.local.readFeatures(chainId)
  edited.features.find(feature => feature.id === 'F005').title = 'fifth, renamed'
  edited.features.push({ id: 'F007', title: 'seventh', verify: 'node seven.mjs', files: ['src/c'] })
  world.local.writeFeatures(chainId, edited)
  world.engine.proposeCluster({
    agent: world.head,
    groups: [clusterGroup('left', ['F002', 'F004']), clusterGroup('right', ['F003', 'F006']), clusterGroup('extra', ['F007'])],
  })
  assert.equal(world.engine.fingerprints.get(chainId), undefined)
  await world.engine.launchCluster({ chainId })
  assert.equal(auditOf(world, 'features.frozen').length, 1)
  assert.equal(auditOf(world, 'features.frozen')[0].actor, 'host')
  assert.deepEqual(auditOf(world, 'features.frozen')[0].detail, { features: 7 })
  assert.doesNotThrow(() => world.engine.checkpoint({ agent: world.head, note: 'after the launch' }))
  const later = world.local.readFeatures(chainId)
  later.features.find(feature => feature.id === 'F005').title = 'renamed by hand'
  world.local.writeFeatures(chainId, later)
  assert.throws(() => world.engine.checkpoint({ agent: world.head, note: 'x' }), refusal(/no longer matches the frozen list/, RELAY_CODES.drift))
})

check('a checkpoint during planning does not freeze the list', () => {
  const world = clusterWorld()
  world.engine.checkpoint({ agent: world.head, note: 'planning notes' })
  assert.equal(world.engine.fingerprints.get(world.chain.chainId), undefined)
  assert.equal(auditOf(world, 'features.frozen').length, 0)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'planning')
})

await checkAsync('blockers and blocked reports never move a planning chain out of planning', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  const chain = () => world.local.readChain(chainId)
  const first = world.engine.checkpoint({ agent: world.head, blocked: true, note: 'need a decision' })
  assert.equal(first.status, 'planning')
  assert.equal(first.paused, false)
  assert.equal(chain().status, 'planning')
  assert.equal(chain().pausedBy ?? null, null)
  assert.equal(chain().lastError, 'need a decision', 'the note stays visible')
  world.engine.checkpoint({ agent: world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  assert.equal(chain().status, 'planning')
  assert.equal(chain().pausedBy ?? null, null)
  assert.equal(chain().blocker.action, 'supply the API key', 'the blocker is still recorded')
  const cleared = world.engine.clearBlocker({ chainId })
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.status, 'planning')
  assert.equal(chain().blocker, null)
  proposeTwoGroups(world)
  assert.equal((await world.engine.launchCluster({ chainId })).status, 'active')
})

await checkAsync('a blocked goal on the planning head records the blocker but keeps the chain planning; the launch waits for it', async () => {
  const world = clusterWorld()
  const goals = withGoals(world, { 'session-head': goalView({ phase: 'blocked', blockedReason: { code: 'stuck', message: 'needs a human' } }) })
  await world.engine.evaluate(world.head)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'planning')
  assert.match(chain.blocker.action, /needs a human/)
  proposeTwoGroups(world)
  const launch = () => world.engine.launchCluster({ chainId: world.chain.chainId })
  await assert.rejects(launch, refusal(/has an open blocker \("goal blocked: needs a human/))
  assert.throws(() => world.engine.clearBlocker({ chainId: world.chain.chainId }), refusal(/follows a blocked goal/))
  goals.views.get('session-head').phase = 'active'
  await world.engine.evaluate(world.head)
  assert.equal(world.local.readChain(world.chain.chainId).blocker, null, 'the goal letting go releases the blocker')
  assert.equal((await launch()).status, 'active')
})

await checkAsync('a goal blocker whose goal no longer blocks stops refusing the launch without any evaluation; preview leaves it alone and launch clears it', async () => {
  for (const release of [
    goals => { goals.views.get('session-head').phase = 'active' },
    goals => { goals.views.delete('session-head') },
  ]) {
    const world = clusterWorld()
    const chainId = world.chain.chainId
    const goals = withGoals(world, { 'session-head': goalView({ phase: 'blocked', blockedReason: { code: 'stuck', message: 'needs a human' } }) })
    await world.engine.evaluate(world.head)
    proposeTwoGroups(world)
    assert.match(world.local.readChain(chainId).blocker.action, /^goal blocked: needs a human/)
    const blocked = (await world.engine.previewCluster({ chainId }))
    assert.deepEqual(blocked.issues.map(issue => issue.code), ['blocker'], 'the goal still blocks')
    assert.match(blocked.issues[0].action, /^goal blocked: needs a human/)
    await assert.rejects(() => world.engine.launchCluster({ chainId }), refusal(/has an open blocker \("goal blocked: needs a human/))
    release(goals)
    const stored = world.local.readChain(chainId)
    assert.deepEqual((await world.engine.previewCluster({ chainId })), { issues: [], conflicts: [], waiting: [] })
    assert.deepEqual(world.local.readChain(chainId).blocker, stored.blocker, 'a preview writes nothing')
    assert.equal((await world.engine.launchCluster({ chainId })).status, 'active')
    assert.equal(world.local.readChain(chainId).blocker, null, 'the launch cleared the blocker the goal no longer owns')
  }
  // A blocker somebody else recorded is never judged by the goal.
  const world = clusterWorld()
  withGoals(world, { 'session-head': goalView() })
  world.engine.checkpoint({ agent: world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  proposeTwoGroups(world)
  assert.deepEqual((await world.engine.previewCluster({ chainId: world.chain.chainId })).issues.map(issue => issue.code), ['blocker'])
})

await checkAsync('a blocker recorded by the supervisor itself pauses the worker goals at once', async () => {
  const { world, goals } = await launchedWithGoals()
  const { engine, local, chain } = world
  engine.recordBlocker(local, chain.chainId, { kind: 'external', who: 'human', action: 'continue limit reached' })
  assert.equal(local.readChain(chain.chainId).status, 'paused')
  assert.equal(goals.views.get('session-head').phase, 'blocked', 'the head goal is blocked with the chain instead of running')
  assert.equal(goals.views.get('session-w1').phase, 'paused', 'the worker goal kept running under a blocker pause')
  engine.recordBlocker(local, chain.chainId, null)
  assert.equal(goals.views.get('session-head').phase, 'active')
  assert.equal(goals.views.get('session-w1').phase, 'active')
})

await checkAsync('launchCluster refuses while an external blocker is open and works after it is cleared', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  world.engine.checkpoint({ agent: world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  proposeTwoGroups(world)
  await assert.rejects(
    () => world.engine.launchCluster({ chainId }),
    refusal(new RegExp(`chain ${chainId} has an open blocker \\("supply the API key"\\); clear it before launching`)),
  )
  assert.equal(world.local.readChain(chainId).status, 'planning')
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0, 'nothing may be created by a refused launch')
  world.engine.clearBlocker({ chainId })
  assert.equal((await world.engine.launchCluster({ chainId })).status, 'active')
})

check('a normal checkpoint ends the stale blocked note of a planning chain; proposing does too', () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  world.engine.checkpoint({ agent: world.head, blocked: true, note: 'need a decision' })
  assert.equal(world.local.readChain(chainId).lastError, 'need a decision')
  world.engine.checkpoint({ agent: world.head, note: 'decided' })
  assert.equal(world.local.readChain(chainId).lastError, null)
  world.engine.checkpoint({ agent: world.head, blocked: true, note: 'blocked again' })
  assert.equal(world.local.readChain(chainId).lastError, 'blocked again')
  proposeTwoGroups(world)
  assert.equal(world.local.readChain(chainId).lastError, null)
})

check('a planning chain cannot be finished, even when every feature already passes', () => {
  const world = clusterWorld({ requireStrongEvidence: false })
  passFeatures(world, ['F002', 'F003', 'F004', 'F005', 'F006'])
  assert.throws(() => world.engine.finish({ agent: world.head, evidence: 'done' }), refusal(/is planning; launch it or delete it/))
  assert.equal(world.local.readChain(world.chain.chainId).status, 'planning')
})

check('clusterConflicts also compares shared groups with the work the planning session keeps', () => {
  const feature = (id, files, extra = {}) => ({ id, title: id, passes: false, assignedSessionId: null, ...(files === undefined ? {} : { files }), ...extra })
  const shared = (id, features) => ({ id, isolation: 'shared', features })
  const worktree = (id, features) => ({ id, isolation: 'worktree', features })
  const wt = clusterConflicts({ features: [feature('A', ['src/api']), feature('B', ['src/api/user.js'])] }, [shared('G1', ['A']), worktree('G2', ['B'])])
  assert.deepEqual(wt, [{ kind: 'overlap', groups: ['G1', 'main'], features: ['A', 'B'], path: 'src/api' }])
  const doc = {
    features: [
      feature('A', ['src/api']),
      feature('C', ['src/api/x.js']),
      feature('D', ['src/api'], { passes: true }),
      feature('E', ['src/api'], { assignedSessionId: 'session-w9' }),
      feature('F'),
    ],
  }
  assert.deepEqual(
    clusterConflicts(doc, [shared('G1', ['A'])]),
    [{ kind: 'overlap', groups: ['G1', 'main'], features: ['A', 'C'], path: 'src/api' }],
    'a passing or delegated feature is not the planning session\'s work, and a scopeless one adds no unknown-scope',
  )
})

check('clusterConflicts normalises ./, case, trailing slashes and the working directory', () => {
  const feature = (id, files) => ({ id, title: id, passes: false, files: [files] })
  const pair = (left, right, cwd) => clusterConflicts(
    { features: [feature('A', left), feature('B', right)] },
    [{ id: 'G1', isolation: 'shared', features: ['A'] }, { id: 'G2', isolation: 'shared', features: ['B'] }],
    cwd,
  )
  assert.deepEqual(pair('./src/api', 'src/api/user.js').map(item => item.path), ['src/api'])
  assert.deepEqual(pair('././src/api/', 'src/api/user.js').map(item => item.path), ['src/api'])
  assert.deepEqual(pair('Src/Api', 'src/api').map(item => item.path), ['src/api'])
  assert.deepEqual(pair('D:\\Work\\Proj\\src\\api\\user.js', 'src/api', 'd:/work/proj/').map(item => item.path), ['src/api'])
  assert.deepEqual(pair('D:\\Work\\Proj\\src\\api', 'src/api/user.js', 'D:\\Work\\Proj').map(item => item.path), ['src/api'])
  assert.deepEqual(pair('D:/work/proj2/src/api', 'src/api', 'D:/work/proj'), [], 'a sibling directory that merely starts with the cwd is not under it')
  assert.deepEqual(pair('src/api', 'src/apis'), [], 'a name prefix is not a directory prefix')
})

check('clusterConflicts resolves ., .., empty and doubled segments', () => {
  const feature = (id, files) => ({ id, title: id, passes: false, files: [files] })
  const pair = (left, right, cwd) => clusterConflicts(
    { features: [feature('A', left), feature('B', right)] },
    [{ id: 'G1', isolation: 'shared', features: ['A'] }, { id: 'G2', isolation: 'shared', features: ['B'] }],
    cwd,
  )
  assert.deepEqual(pair('.', 'src/api').map(item => item.path), [''], '. is the whole working directory')
  assert.deepEqual(pair('./', 'src/api').map(item => item.path), [''], './ is the whole working directory')
  assert.deepEqual(pair('D:/work/proj', 'src/api', 'D:/work/proj').map(item => item.path), [''], 'the working directory itself is the whole working directory')
  assert.deepEqual(pair('a/./b', 'a/b').map(item => item.path), ['a/b'])
  assert.deepEqual(pair('a//b', 'a/b/c.js').map(item => item.path), ['a/b'])
  assert.deepEqual(pair('a/b/../c', 'a/c/x.js').map(item => item.path), ['a/c'])
  assert.deepEqual(pair('../x', 'x'), [], 'a leading .. stays and is not the working directory')
  assert.deepEqual(pair('../x', '../x').map(item => item.path), ['../x'])
  assert.deepEqual(pair('a/..', 'src/api').map(item => item.path), [''], 'a/.. resolves to the working directory')
})

check('clusterConflicts resolves a relative path against the working directory and keeps outside locations apart', () => {
  const feature = (id, files) => ({ id, title: id, passes: false, files: [files] })
  const pair = (left, right, cwd) => clusterConflicts(
    { features: [feature('A', left), feature('B', right)] },
    [{ id: 'G1', isolation: 'shared', features: ['A'] }, { id: 'G2', isolation: 'shared', features: ['B'] }],
    cwd,
  )
  const cwd = 'D:/work/proj'
  assert.deepEqual(pair('../proj/src/a', 'src/a', cwd).map(item => item.path), ['src/a'], '../proj/ comes back into the working directory')
  assert.deepEqual(pair('D:/work/x/../proj/src/a', 'src/a', cwd).map(item => item.path), ['src/a'], '.. inside an absolute path is resolved')
  assert.deepEqual(pair('/src/api', 'src/api', cwd), [], 'a root-relative path is outside the working directory')
  assert.deepEqual(pair('.', 'src/api', cwd).map(item => item.path), [''], '. under a cwd is the working directory')
  assert.deepEqual(pair('d:\\WORK\\Proj\\Src\\a', 'src/a', 'D:\\work\\proj\\').map(item => item.path), ['src/a'], 'trailing slash and mixed case on the cwd')
  assert.deepEqual(pair('../x', 'x', cwd), [], 'a path above the working directory is not inside it')
  assert.deepEqual(pair('../x', '../x').map(item => item.path), ['../x'], 'without a cwd a relative path stays relative')
  assert.deepEqual(pair('/src/api', 'src/api'), [], 'without a cwd an absolute path is still not a relative one')
})

check('a feature scoped to . overlaps a feature of another shared group', () => {
  const doc = { features: [
    { id: 'A', title: 'a', passes: false, files: ['.'] },
    { id: 'B', title: 'b', passes: false, files: ['src/api'] },
  ] }
  const result = clusterConflicts(doc, [{ id: 'G1', isolation: 'shared', features: ['A'] }, { id: 'G2', isolation: 'shared', features: ['B'] }])
  assert.deepEqual(result, [{ kind: 'overlap', groups: ['G1', 'G2'], features: ['A', 'B'], path: '' }])
})

check('proposeCluster refuses a dependsOn id that is not in features.json', () => {
  const world = clusterWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [{ id: 'F002', title: 'second', dependsOn: ['F01'] }, { id: 'F003', title: 'third' }],
  })
  const propose = groups => () => world.engine.proposeCluster({ agent: world.head, groups })
  assert.throws(propose([clusterGroup('a', ['F002'])]), refusal(/feature F002 depends on F01, which is not in features\.json/))
  assert.equal(world.local.readChain(world.chain.chainId).launchPlan, undefined)
  assert.throws(propose([clusterGroup('b', ['F003'])]), /F002 depends on F01, which is not in the list/, 'GitHub #124 2.6: nor is it left to the head, which could never start it')
})

check('scope fields are read leniently: a single string, mixed arrays, nothing usable', () => {
  const world = clusterWorld()
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'cluster objective',
    features: [
      { id: 'F001', title: 'a', dependsOn: 'F002' },
      { id: 'F002', title: 'b', dependsOn: ['F001', '', 3], files: ['  src/x  ', ' '] },
      { id: 'F003', title: 'c', dependsOn: 42, files: [] },
    ],
  })
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.deepEqual(features[0].dependsOn, ['F002'])
  assert.deepEqual(features[1].dependsOn, ['F001'])
  assert.deepEqual(features[1].files, ['src/x'])
  assert.equal('dependsOn' in features[2], false)
  assert.equal('files' in features[2], false)
})

await checkAsync('relay_checkpoint addFeatures accepts files and dependsOn and stores them', async () => {
  const world = clusterWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const checkpoint = registered.get('relay_checkpoint')
  const item = checkpoint.parameters.properties.addFeatures.items.properties
  assert.deepEqual({ type: item.files.type, items: item.files.items }, { type: 'array', items: { type: 'string' } })
  assert.equal(item.noCode.type, 'boolean')
  assert.deepEqual(item.dependsOn, { type: 'array', items: { type: 'string' } })
  const result = await checkpoint.execute({
    addFeatures: [{ id: 'F007', title: 'seventh', files: ['src/z'], dependsOn: ['F002'] }],
    reason: 'found while planning',
  }, { agent: world.head })
  assert.equal(result.ok, true, result.message)
  const added = world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === 'F007')
  assert.deepEqual(added.files, ['src/z'])
  assert.deepEqual(added.dependsOn, ['F002'])
})

/** The worker entry's record of a goal pause the plugin made. */
const pausedFlag = (world, sessionId) => world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === sessionId).goalPausedByRelay

await checkAsync('a worker whose features are returned for pressure has its seeded goal paused and flagged', async () => {
  const { world, goals } = await launchedWithGoals()
  withPressure(world, 0.9)
  await world.engine.evaluate(world.agents.get('session-w1'))
  assert.deepEqual(goals.ops('pause'), [{ op: 'pause', agentId: 'session-w1', id: 'goal-for-session-w1', revision: 1 }])
  assert.deepEqual(auditOf(world, 'goal.paused')[0].detail, { sessionId: 'session-w1', goalId: 'goal-for-session-w1', why: 'no-work' })
  assert.equal(auditOf(world, 'goal.paused')[0].actor, 'system')
  assert.equal(pausedFlag(world, 'session-w1'), true)
  assert.equal(pausedFlag(world, 'session-w2'), undefined)
  assert.equal(goals.views.get('session-w2').phase, 'active')
})

await checkAsync('reclaiming a worker pauses its seeded goal and flags it', async () => {
  const { world, goals } = await launchedWithGoals()
  world.engine.reclaimDelegation({ agent: world.head, sessionId: 'session-w2' })
  assert.deepEqual(goals.ops('pause').map(op => op.agentId), ['session-w2'])
  assert.equal(auditOf(world, 'goal.paused')[0].detail.why, 'no-work')
  assert.equal(pausedFlag(world, 'session-w2'), true)
  assert.equal(goals.views.get('session-w1').phase, 'active')
})

await checkAsync('the chain pausing, by the panel, by a session itself or by an external blocker, pauses the head and worker goals it drives', async () => {
  const panel = await launchedWithGoals()
  panel.world.engine.setPaused({ chainId: panel.world.chain.chainId, paused: true })
  assert.deepEqual(panel.goals.ops('pause').map(op => op.agentId).sort(), ['session-head', 'session-w1', 'session-w2'])
  assert.deepEqual(auditOf(panel.world, 'goal.paused').filter(record => record.detail.sessionId !== 'session-head').map(record => record.detail.why), ['chain-paused', 'chain-paused'])
  assert.equal(pausedFlag(panel.world, 'session-w1'), true)

  const own = await launchedWithGoals()
  own.world.engine.setPaused({ agent: own.world.head, chainId: own.world.chain.chainId, paused: true, reason: 'waiting on a deploy' })
  assert.deepEqual(own.goals.ops('pause').map(op => op.agentId).sort(), ['session-w1', 'session-w2'], 'a session pausing its own chain leaves its own goal alone')

  const blocked = await launchedWithGoals()
  blocked.world.engine.checkpoint({ agent: blocked.world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  assert.equal(blocked.world.local.readChain(blocked.world.chain.chainId).status, 'paused')
  assert.deepEqual(blocked.goals.ops('block').map(op => op.agentId), ['session-head'], 'the head goal is blocked with the chain')
  assert.deepEqual(blocked.goals.ops('pause').map(op => op.agentId).sort(), ['session-w1', 'session-w2'], 'worker goals keep pausing')
})

await checkAsync('resuming through setPaused or clearBlocker resumes the worker goals that still own work, and only those the plugin paused', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  goals.views.get('session-w2').phase = 'paused'
  world.engine.setPaused({ chainId, paused: true })
  assert.deepEqual(goals.ops('pause').map(op => op.agentId).sort(), ['session-head', 'session-w1'])
  world.engine.setPaused({ chainId, paused: false })
  assert.deepEqual(goals.ops('resume').map(op => op.agentId).sort(), ['session-head', 'session-w1'])
  assert.equal(goals.views.get('session-w2').phase, 'paused', 'a pause a human made stays')
  assert.equal(pausedFlag(world, 'session-w1'), undefined, 'the flag is spent by the resume')
  assert.ok(auditOf(world, 'goal.resumed').some(record => record.detail.sessionId === 'session-w1' && record.actor === 'system'))

  const finished = await launchedWithGoals()
  finished.world.engine.setPaused({ chainId: finished.world.chain.chainId, paused: true })
  passFeatures(finished.world, ['F002', 'F004'])
  finished.world.engine.setPaused({ chainId: finished.world.chain.chainId, paused: false })
  assert.deepEqual(finished.goals.ops('resume').map(op => op.agentId), ['session-head', 'session-w2'], 'w1 has nothing left to do and stays paused; w2 still owns work')

  const blocked = await launchedWithGoals()
  const blockedId = blocked.world.chain.chainId
  blocked.world.engine.checkpoint({ agent: blocked.world.head, blocker: { kind: 'external', who: 'human', action: 'supply the API key' } })
  passFeatures(blocked.world, ['F002', 'F004'])
  assert.equal(blocked.goals.views.get('session-head').phase, 'blocked', 'an external blocker blocks the head goal too')
  blocked.world.engine.clearBlocker({ chainId: blockedId })
  assert.equal(blocked.world.local.readChain(blockedId).status, 'active')
  assert.deepEqual(blocked.goals.ops('resume').map(op => op.agentId).sort(), ['session-head', 'session-w2'], 'the blocker paused the head goal, so clearing it resumes it; w1 owns nothing now')
})

await checkAsync('kadda eddde125: a worker\'s own blocker pauses its goal alone; clearing it, or answering it, resumes that goal', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  const w1 = world.agents.get('session-w1')
  world.engine.checkpoint({ agent: w1, blocker: { kind: 'external', who: 'human', action: 'log in' }, blocked: true })
  assert.equal(world.local.readChain(chainId).status, 'active', 'a worker\'s blocker does not pause the chain')
  assert.deepEqual(goals.ops('pause').map(op => op.agentId), ['session-w1'], 'only its own goal stops')
  assert.ok(auditOf(world, 'goal.paused').some(record => record.detail.sessionId === 'session-w1' && record.detail.why === 'blocked'))
  world.engine.clearBlocker({ chainId, sessionId: 'session-w1' })
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-w1'])
  assert.equal(pausedFlag(world, 'session-w1'), undefined)

  world.engine.checkpoint({ agent: w1, blocker: { kind: 'decision', action: 'which queue', options: ['redis', 'sqs'], recommend: { option: 1, why: 'already running' } } })
  assert.deepEqual(goals.ops('pause').map(op => op.agentId), ['session-w1', 'session-w1'])
  world.engine.answerBlocker({ chainId, sessionId: 'session-w1', choice: 0 })
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-w1', 'session-w1'])
  assert.equal(goals.views.get('session-w2').phase, 'active', 'the other worker was never touched')
})

await checkAsync('a goal a human resumed by hand drops the pause flag, so a later human pause is never undone', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  assert.equal(pausedFlag(world, 'session-w1'), true)
  goals.views.get('session-w1').phase = 'active'
  world.engine.setPaused({ chainId, paused: false })
  assert.equal(pausedFlag(world, 'session-w1'), undefined, 'a human took the goal over: the flag is dropped')
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-head', 'session-w2'], 'the plugin resumed nobody it had not paused')
  goals.views.get('session-w1').phase = 'paused'
  world.engine.checkpoint({ agent: world.head, note: 'any session reports in' })
  world.engine.checkpoint({ agent: world.agents.get('session-w2'), note: 'a worker reports in' })
  assert.equal(goals.views.get('session-w1').phase, 'paused', 'a pause a human made after that stays')
  assert.ok(!goals.ops('resume').some(op => op.agentId === 'session-w1'))
})

await checkAsync('workers paused by a failed handoff get their goals back when the retry succeeds', async () => {
  const { world, goals } = await launchedWithGoals({ failCreate: [3] })
  const chainId = world.chain.chainId
  await assert.rejects(() => world.engine.handoff(world.local.readChain(chainId), world.head, 'manual'), refusal(/create 3 refused/, RELAY_CODES.io))
  assert.equal(world.local.readChain(chainId).status, 'paused')
  assert.deepEqual(goals.ops('pause').map(op => op.agentId).sort(), ['session-w1', 'session-w2'])
  assert.equal(pausedFlag(world, 'session-w1'), true)
  await world.engine.handoff(world.local.readChain(chainId), world.head, 'manual')
  assert.equal(world.local.readChain(chainId).status, 'active')
  assert.deepEqual(goals.ops('resume').map(op => op.agentId).filter(id => id !== 'session-head').sort(), ['session-w1', 'session-w2'])
  assert.equal(goals.views.get('session-w1').phase, 'active')
  assert.equal(pausedFlag(world, 'session-w1'), undefined)
})

await checkAsync('a recovered pending handoff gives the worker goals back', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  world.makeAgent('session-w9')
  world.local.update(chainId, record => {
    record.sessions.push({ sessionId: 'session-w9', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: null })
    record.pendingHandoff = { sessionId: 'session-w9', createdAt: new Date().toISOString(), reason: 'failed: x' }
  })
  world.engine.reconcilePendingHandoff(world.local.readChain(chainId), world.local)
  assert.equal(auditOf(world, 'handoff.recovered').length, 1)
  // Recover ownership, not permission to start a new turn: a manual pause survives.
  assert.equal(world.local.readChain(chainId).status, 'paused')
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), [])
  assert.equal(goals.views.get('session-w2').phase, 'paused')
})

await checkAsync('evaluating the head of an active cluster chain gives back the worker goals the plugin paused', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  // Whatever path moved the chain back to active, without a sync of its own.
  world.local.update(chainId, record => { record.status = 'active'; record.pausedBy = null })
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  await world.engine.evaluate(world.head)
  assert.equal(goals.views.get('session-w1').phase, 'active')
  assert.equal(goals.views.get('session-w2').phase, 'active')
  assert.equal(pausedFlag(world, 'session-w1'), undefined)
})

await checkAsync('a worker that is not loaded when the chain resumes gets its goal back once it is loaded and idle', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  const worker = world.agents.get('session-w1')
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  world.agents.delete('session-w1')
  world.engine.setPaused({ chainId, paused: false })
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-head', 'session-w2'], 'an unloaded worker cannot be resumed')
  assert.equal(pausedFlag(world, 'session-w1'), true, 'the flag waits for the session')
  world.agents.set('session-w1', worker)
  world.engine.sessionLoaded('session-w1')
  await world.engine.evaluate(worker)
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-head', 'session-w2', 'session-w1'])
  assert.equal(goals.views.get('session-w1').phase, 'active')
  assert.equal(pausedFlag(world, 'session-w1'), undefined)
})

await checkAsync('finish completes the seeded goals of workers whose goal is active or paused, and of a worker loaded only afterwards', async () => {
  const { world, goals } = await launchedWithGoals({ requireStrongEvidence: false })
  const late = world.agents.get('session-w1')
  goals.views.get('session-w2').phase = 'paused'
  world.agents.delete('session-w1')
  passFeatures(world, ['F002', 'F003', 'F004', 'F005', 'F006'])
  const result = world.engine.finish({ agent: world.head, evidence: 'everything passes' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(goals.ops('complete').map(op => op.agentId).sort(), ['session-head', 'session-w2'], 'an unloaded worker is not reachable yet')
  assert.equal(auditOf(world, 'goal.completed').length, 2)
  world.agents.set('session-w1', late)
  await world.engine.evaluate(late)
  assert.deepEqual(goals.ops('complete').map(op => op.agentId).sort(), ['session-head', 'session-w1', 'session-w2'])
  assert.equal(goals.views.get('session-w1').phase, 'complete')
  assert.equal(auditOf(world, 'goal.completed').length, 3)
})

await checkAsync('a goal a human paused on a worker, and a goal the user created, are never touched', async () => {
  const { world, goals } = await launchedWithGoals()
  const chainId = world.chain.chainId
  goals.views.get('session-w1').phase = 'paused'
  world.engine.setPaused({ chainId, paused: true })
  world.engine.setPaused({ chainId, paused: false })
  await world.engine.evaluate(world.agents.get('session-w1'))
  assert.equal(goals.views.get('session-w1').phase, 'paused')
  assert.ok(!goals.ops('pause').concat(goals.ops('resume')).some(op => op.agentId === 'session-w1'))
})

await checkAsync('a disarmed seeded worker goal is re-armed once per session load', async () => {
  const { world, goals } = await launchedWithGoals()
  const worker = world.agents.get('session-w1')
  goals.views.get('session-w1').activation = 'disarmed'
  await world.engine.evaluate(worker)
  assert.equal(goals.ops('resume').length, 0, 'the goal was created in this process, so the load has nothing to re-arm')
  world.engine.sessionLoaded('session-w1')
  await world.engine.evaluate(worker)
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-w1'])
  assert.deepEqual(auditOf(world, 'goal.rearmed')[0].detail, { sessionId: 'session-w1', goalId: 'goal-for-session-w1' })
  goals.views.get('session-w1').activation = 'disarmed'
  await world.engine.evaluate(worker)
  assert.equal(goals.ops('resume').length, 1, 'a goal disarmed later is somebody\'s decision')
})

await checkAsync('a goal the user created on a worker is never paused, completed or re-armed', async () => {
  const world = clusterWorld({ clusterGoals: false, requireStrongEvidence: false })
  const chainId = world.chain.chainId
  const goals = withGoals(world, { 'session-w1': goalView({ id: 'goal-user', roundsStarted: 0, activation: 'disarmed' }), 'session-w2': goalView({ id: 'goal-user-2', roundsStarted: 0 }) })
  proposeTwoGroups(world)
  await world.engine.launchCluster({ chainId })
  // A goal id on the entry without `goalSeeded` is not the plugin's either.
  world.local.update(chainId, record => { record.sessions.find(session => session.sessionId === 'session-w1').goalId = 'goal-user' })
  world.engine.sessionLoaded('session-w1')
  await world.engine.evaluate(world.agents.get('session-w1'))
  withPressure(world, 0.9)
  await world.engine.evaluate(world.agents.get('session-w2'))
  world.engine.setPaused({ chainId, paused: true })
  world.engine.setPaused({ chainId, paused: false })
  world.engine.reclaimDelegation({ agent: world.head, sessionId: 'session-w1' })
  passFeatures(world, ['F002', 'F003', 'F004', 'F005', 'F006'])
  assert.equal(world.engine.finish({ agent: world.head, evidence: 'all pass' }).ok, true)
  for (const op of ['pause', 'resume', 'complete']) {
    assert.ok(goals.ops(op).every(entry => entry.agentId === 'session-head'), `${op} must not touch a user goal: ${JSON.stringify(goals.ops(op))}`)
  }
})

await checkAsync('one evaluation re-arms the head goal and still opens a releasable waiting group', async () => {
  const world = clusterWorld()
  const chainId = world.chain.chainId
  const goals = withGoals(world)
  world.engine.proposeCluster({ agent: world.head, groups: [clusterGroup('late', ['F004']), clusterGroup('now', ['F003'])] })
  await world.engine.launchCluster({ chainId })
  passFeatures(world, ['F002'])
  goals.views.get('session-head').activation = 'disarmed'
  world.engine.sessionLoaded('session-head')
  const opened = []
  const original = world.engine.launchWaitingGroups.bind(world.engine)
  world.engine.launchWaitingGroups = id => { const settled = original(id); opened.push(settled); return settled }
  await world.engine.evaluate(world.head)
  await Promise.all(opened)
  assert.deepEqual(goals.ops('resume').map(op => op.agentId), ['session-head'])
  assert.equal(auditOf(world, 'goal.rearmed').length, 1)
  assert.equal(opened.length, 1)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 2, 'the waiting group was opened')
})

await checkAsync('a busy chain does not spend the head\'s re-arm attempt', async () => {
  const { world } = await launchedWithGoals()
  const chainId = world.chain.chainId
  world.engine.sessionLoaded('session-head')
  const chain = world.local.readChain(chainId)
  world.engine.busyChains.add(chainId)
  world.engine.rearmGoal(chain, world.local, world.head, chain.sessions.find(session => session.sessionId === 'session-head'))
  world.engine.busyChains.delete(chainId)
  assert.equal(world.engine.statsFor('session-head').rearmChecked, false)
})

// --- bulk coverage acceptance and plugin self-update ---

await checkAsync('many partial features are accepted in one write', async () => {
  const world = fakeWorld()
  world.local.patchFeatures(world.chain.chainId, [
    { id: 'F001', passes: true, evidence: 'ran it, exit 0', coverage: 'partial' },
  ])
  const result = world.engine.acceptCoverageMany({ chainId: world.chain.chainId })
  assert.equal(result.accepted, 1)
  assert.equal(world.local.readFeatures(world.chain.chainId).features[0].acceptedBy, 'human')
  const again = world.engine.acceptCoverageMany({ chainId: world.chain.chainId })
  assert.equal(again.accepted, 0, 'an accepted feature must not be accepted twice')
})

await checkAsync('finish succeeds after partial coverage is accepted', async () => {
  const world = fakeWorld({ requireHumanAcceptedCoverage: true })
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.patchFeatures(world.chain.chainId, [
    { id: 'F001', passes: true, evidence: 'npm test exit 0: 42/42 passed', coverage: 'partial' },
  ])
  const refused = world.engine.finish({ agent: world.oldAgent, evidence: 'npm test exit 0: 42/42 passed' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, RELAY_CODES.incomplete)
  world.engine.acceptCoverageMany({ chainId: world.chain.chainId })
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'npm test exit 0: 42/42 passed' })
  assert.equal(result.ok, true)
})

/** Build a git working tree whose upstream holds one newer commit. */
async function updateFixture() {
  const base = mkdtempSync(join(tmpdir(), 'relay-update-'))
  const remoteDir = join(base, 'origin.git')
  const workDir = join(base, 'work')
  const peerDir = join(base, 'peer')
  const pkgRel = 'dsh-longtask-relay-1.1.0/package'
  const pkgDir = join(workDir, pkgRel)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-longtask-relay', version: '1.0.0' }))
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true })
  mkdirSync(remoteDir)
  git(remoteDir, 'init', '--bare', '-b', 'main')
  git(workDir, 'init', '-b', 'main')
  git(workDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A')
  git(workDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'v1.0.0')
  git(workDir, 'remote', 'add', 'origin', remoteDir)
  git(workDir, 'push', '-u', 'origin', 'main')
  git(base, 'clone', remoteDir, peerDir)
  writeFileSync(join(peerDir, pkgRel, 'package.json'), JSON.stringify({ name: 'dsh-longtask-relay', version: '1.1.0' }))
  git(peerDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A')
  git(peerDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'v1.1.0')
  git(peerDir, 'push')
  return { base, pkgDir }
}

await checkAsync('a hand-edited acceptedBy does not release the coverage gate', async () => {
  const world = fakeWorld({ requireHumanAcceptedCoverage: true })
  freezeList(world) // GitHub #82 V1: a finish needs the frozen list a working chain has
  world.local.patchFeatures(world.chain.chainId, [
    {
      id: 'F001',
      passes: true,
      evidence: 'npm test exit 0: 42/42 passed',
      coverage: 'partial',
      acceptedBy: 'human',
    },
  ])
  const refused = world.engine.finish({ agent: world.oldAgent, evidence: 'npm test exit 0: 42/42 passed' })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /partial coverage/)
  const retried = world.engine.acceptCoverageMany({ chainId: world.chain.chainId })
  assert.equal(retried.accepted, 1, 'the panel acceptance must re-stamp a hand-written human value')
  const result = world.engine.finish({ agent: world.oldAgent, evidence: 'npm test exit 0: 42/42 passed' })
  assert.equal(result.ok, true)
})

await checkAsync('a session that wraps itself up hands off without the supervisor prompt', async () => {
  const world = fakeWorld()
  // The model sets ready itself: no wrap-up was ever requested, pressure is low.
  world.setRatio(0.2)
  world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  await world.engine.evaluate(world.oldAgent)
  assert.ok(world.calls.some(call => call.kind === 'create'), 'a self-reported ready must hand off')
  assert.equal(world.local.readChain(world.chain.chainId).currentSessionId, 'session-new')
})

check('a reload re-evaluates live chain heads', () => {
  const world = fakeWorld()
  world.engine.resumeEvaluations()
  assert.ok(world.engine.timers.has('session-old'), 'an idle chain head must be re-checked after a reload')
  world.engine.dispose()
})

// ---- Seals: a sealed truth file changed outside the plugin ----

/** A fake world whose feature list is frozen and sealed. */
function sealedWorld(overrides = {}) {
  const world = fakeWorld(overrides)
  world.local.writeText(world.local.paths(world.chain.chainId).plan, '# PLAN\n\n1. do F001\n')
  world.engine.checkpoint({ agent: world.oldAgent, note: 'list ready' })
  assert.ok(world.engine.guard.armed(world.chain.chainId), 'the first accepted checkpoint must arm the seal')
  const paths = world.local.paths(world.chain.chainId)
  return { ...world, paths }
}

/** Rewrite features.json by hand, the way a session with a file tool would. */
function handEditFeatures(world, edit) {
  const document = JSON.parse(readFileSync(world.paths.features, 'utf8'))
  edit(document)
  writeFileSync(world.paths.features, JSON.stringify(document, null, 2))
}

check('a hand-edited pass is tampering: reads keep the sealed list and every write is refused', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => {
    document.features[0].passes = true
    document.features[0].evidence = 'npm test exit 0: 12/12 passed'
  })
  const read = world.local.readFeatures(world.chain.chainId)
  assert.equal(read.features[0].passes, false, 'the sealed list must win over the hand edit')
  const tamper = world.engine.guard.tamperOf(world.chain.chainId)
  assert.deepEqual(tamper.files, ['features.json'])
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, note: 'carry on' }),
    error => error instanceof RelayError && error.code === RELAY_CODES.tampered,
  )
  // The edit stays on disk as evidence for the human.
  assert.equal(JSON.parse(readFileSync(world.paths.features, 'utf8')).features[0].passes, true)
  const summary = world.engine.status().find(item => item.chainId === world.chain.chainId)
  assert.deepEqual(summary.tamper.files, ['features.json'])
  const detail = world.engine.detail(world.chain.chainId)
  assert.equal(detail.tamperDetail.files[0].file, 'features.json')
  assert.match(detail.tamperDetail.files[0].disk, /"passes": true/)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'truth.tampered'))
  assert.equal(detail.tamperDetail.files[0].state, 'changed')
})

check('files a branch switch took away and put back unchanged: the record stays, the detail says missing, then same', () => {
  const world = sealedWorld()
  const id = world.chain.chainId
  const saved = { features: readFileSync(world.paths.features, 'utf8'), plan: readFileSync(world.paths.plan, 'utf8') }
  rmSync(world.paths.features)
  rmSync(world.paths.plan)
  world.local.readFeatures(id)
  world.local.readChain(id)
  assert.deepEqual(world.engine.guard.tamperOf(id).files.slice().sort(), ['PLAN.md', 'features.json'])
  const states = detail => Object.fromEntries(detail.tamperDetail.files.map(f => [f.file, f.state]))
  assert.deepEqual(states(world.engine.detail(id)), { 'features.json': 'missing', 'PLAN.md': 'missing' })
  // Put back with CRLF, as a Windows checkout would: still the sealed content.
  writeFileSync(world.paths.features, saved.features.replace(/\r?\n/g, '\r\n'))
  writeFileSync(world.paths.plan, saved.plan.replace(/\r?\n/g, '\r\n'))
  assert.deepEqual(states(world.engine.detail(id)), { 'features.json': 'same', 'PLAN.md': 'same' })
  assert.notEqual(world.engine.guard.tamperOf(id), null, 'only a human clears the record')
  writeFileSync(world.paths.plan, saved.plan + '\nextra line\n')
  assert.equal(states(world.engine.detail(id))['PLAN.md'], 'changed')
})

check('a hand-written human acceptance is tampering, not a signature', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => {
    document.features[0].acceptedBy = 'human'
    document.features[0].acceptedAt = new Date().toISOString()
  })
  assert.equal(world.local.readFeatures(world.chain.chainId).features[0].acceptedBy, null)
  assert.notEqual(world.engine.guard.tamperOf(world.chain.chainId), null)
})

check('a hand-written status done in relay.json is tampering; the sealed status is what counts', () => {
  const world = sealedWorld()
  const raw = JSON.parse(readFileSync(world.paths.chain, 'utf8'))
  raw.status = 'done'
  raw.maxHandoffs = 999
  writeFileSync(world.paths.chain, JSON.stringify(raw, null, 2))
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'active')
  assert.equal(chain.maxHandoffs, 4)
  assert.deepEqual(world.engine.guard.tamperOf(world.chain.chainId).files, ['relay.json'])
  const summary = world.engine.status().find(item => item.chainId === world.chain.chainId)
  assert.equal(summary.status, 'active', 'the panel must not show a forged done')
})

check('deleting relay.json or adding a session to it is tampering', () => {
  const world = sealedWorld()
  const raw = JSON.parse(readFileSync(world.paths.chain, 'utf8'))
  raw.sessions.push({ sessionId: 'session-intruder', role: 'worker', index: 9, joinedAt: new Date().toISOString() })
  writeFileSync(world.paths.chain, JSON.stringify(raw))
  assert.equal(world.local.readChain(world.chain.chainId).sessions.some(entry => entry.sessionId === 'session-intruder'), false)
  const second = sealedWorld()
  rmSync(second.paths.chain)
  assert.equal(second.local.readChain(second.chain.chainId).chainId, second.chain.chainId, 'a deleted record reads as the sealed one')
  assert.deepEqual(second.engine.guard.tamperOf(second.chain.chainId).files, ['relay.json'])
})

check('editing PLAN.md after the freeze is tampering; line endings alone are not', () => {
  const world = sealedWorld()
  writeFileSync(world.paths.plan, '# PLAN\r\n\r\n1. do F001\r\n')
  world.local.readChain(world.chain.chainId)
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null, 'CRLF must not count as a change')
  writeFileSync(world.paths.plan, '# PLAN\n\n1. do F001 and skip the tests\n')
  world.local.readChain(world.chain.chainId)
  assert.deepEqual(world.engine.guard.tamperOf(world.chain.chainId).files, ['PLAN.md'])
})

check('before the freeze the initializer may still edit the list by hand', () => {
  const world = fakeWorld()
  handEditFeatures({ paths: world.local.paths(world.chain.chainId) }, (document) => {
    document.features.push({ id: 'F002', title: 'second', passes: false })
  })
  assert.equal(world.local.readFeatures(world.chain.chainId).features.length, 2)
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null)
})

check('restore puts the sealed files back and the chain accepts writes again', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  writeFileSync(world.paths.plan, 'gutted\n')
  world.local.readChain(world.chain.chainId)
  world.local.readFeatures(world.chain.chainId)
  const result = world.engine.resolveTamper({ chainId: world.chain.chainId, action: 'restore' })
  assert.deepEqual([...result.files].sort(), ['PLAN.md', 'features.json'])
  assert.equal(JSON.parse(readFileSync(world.paths.features, 'utf8')).features[0].passes, false)
  assert.match(readFileSync(world.paths.plan, 'utf8'), /do F001/)
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null)
  world.engine.checkpoint({ agent: world.oldAgent, note: 'back on track' })
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'truth.restored' && record.actor === 'human'))
})

check('adopt needs a reason, then makes the disk the sealed state', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => { document.features[0].notes = 'clarified by the owner' })
  world.local.readFeatures(world.chain.chainId)
  assert.throws(
    () => world.engine.resolveTamper({ chainId: world.chain.chainId, action: 'adopt', reason: ' ' }),
    /needs a reason/,
  )
  assert.notEqual(world.engine.guard.tamperOf(world.chain.chainId), null, 'a refused adopt must leave the tamper in place')
  world.engine.resolveTamper({ chainId: world.chain.chainId, action: 'adopt', reason: 'owner edited the note' })
  assert.equal(world.local.readFeatures(world.chain.chainId).features[0].notes, 'clarified by the owner')
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null)
  const adopted = world.local.readAudit(world.chain.chainId, 50).find(record => record.kind === 'truth.adopted')
  assert.equal(adopted.detail.reason, 'owner edited the note')
})

check('the audit is read from the host copy, so deleting the workspace log loses nothing', () => {
  const world = sealedWorld()
  rmSync(world.local.paths(world.chain.chainId).audit)
  const records = world.local.readAudit(world.chain.chainId, 50)
  assert.ok(records.some(record => record.kind === 'features.frozen'), 'the host copy must still hold the freeze')
})

check('a chain with no seal is sealed on its first read, and audited', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-tofu-home-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-tofu-ws-'))
  const plain = ChainStore.forCwd(workspaceDir)
  const chain = plain.create({ objective: 'legacy', cwd: workspaceDir })
  plain.writeFeatures(chain.chainId, { version: 1, objective: 'legacy', features: [{ id: 'F001', title: 'a' }] })
  const fingerprints = new ChainFingerprints(home)
  fingerprints.set(chain.chainId, [{ id: 'F001', title: 'a' }])
  const engine = new RelayEngine({ logger: { warn: () => {} }, get: () => undefined }, resolveConfig({}), {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints, seals: new SealStore(home),
  })
  const store = engine.storeFor(plain.truthDir)
  assert.equal(store.readChain(chain.chainId).objective, 'legacy')
  assert.ok(engine.guard.armed(chain.chainId), 'a frozen legacy chain must have its list sealed too')
  assert.ok(store.readAudit(chain.chainId, 10).some(record => record.kind === 'truth.sealed'))
  writeFileSync(plain.paths(chain.chainId).features, JSON.stringify({ version: 1, features: [] }))
  store.readFeatures(chain.chainId)
  assert.notEqual(engine.guard.tamperOf(chain.chainId), null, 'after the migration a hand edit is caught')
  engine.dispose()
})

check('deleting and restoring a chain is not tampering', () => {
  const world = sealedWorld()
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  world.engine.deleteChain(world.chain.chainId)
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null)
  world.engine.restoreChain(world.chain.chainId)
  world.local.readChain(world.chain.chainId)
  world.local.readFeatures(world.chain.chainId)
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null)
})

check('a tampered chain can still be deleted, and comes back tampered', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  world.local.readFeatures(world.chain.chainId)
  assert.throws(() => world.engine.setPaused({ chainId: world.chain.chainId, paused: true }), error => error.code === RELAY_CODES.tampered)
  world.engine.deleteChain(world.chain.chainId)
  world.engine.restoreChain(world.chain.chainId)
  assert.notEqual(world.engine.guard.tamperOf(world.chain.chainId), null, 'a restore must not launder the change')
})

await checkAsync('a tampered chain is not supervised', async () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  world.local.readFeatures(world.chain.chainId)
  world.setRatio(0.95)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 0)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 0)
})

// ---- Plugin verification, independent review, and human acceptance (shipped defaults) ----

/** Exits 1 while `fail.flag` exists in the workspace, 0 otherwise. */
const FLAG_CMD = "node -e \"process.exit(require('fs').existsSync('fail.flag') ? 1 : 0)\""

/** A world on the shipped gate defaults, with a frozen two-feature list whose commands really run. */
function gateWorld(overrides = {}, documentExtra = {}, engineOptions = {}) {
  const defaults = resolveConfig({})
  assert.equal(defaults.pluginVerify, true, 'plugin verification is on by default')
  assert.equal(defaults.independentReview, true, 'the independent review is on by default')
  assert.equal(defaults.requireHumanFinish, true, 'human acceptance is on by default')
  assert.equal(defaults.requireCommandApproval, true, 'command approval is on by default')
  // OPT11 feature reviews are off here: these checks are about the final review; the OPT11 checks turn them on.
  const world = fakeWorld({ pluginVerify: true, independentReview: true, requireHumanFinish: true, requireCommandApproval: true, featureReview: false, requireAcceptance: false, ...overrides }, engineOptions)
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [
      { id: 'F001', title: 'first', verify: FLAG_CMD },
      { id: 'F002', title: 'second', verify: FLAG_CMD },
    ],
    ...documentExtra,
  })
  world.local.writeText(world.local.paths(world.chain.chainId).spec, '# SPEC\n\n- first\n- second\n')
  world.engine.checkpoint({ agent: world.oldAgent, note: 'list ready' })
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const flagFile = join(world.chain.cwd, 'fail.flag')
  return {
    ...world,
    tool: name => registered.get(name),
    head: { agent: world.oldAgent },
    remote: new RelayRemote(world.engine),
    fail: (on) => { if (on) writeFileSync(flagFile, 'x'); else rmSync(flagFile, { force: true }) },
    feature: id => world.local.readFeatures(world.chain.chainId).features.find(entry => entry.id === id),
    status: () => world.local.readChain(world.chain.chainId).status,
  }
}

/** Pass both features through the tool, approving the command first. */
/** #120 3.1: the final run after a review that passed goes on by itself; wait until it settled. */
async function finalRunSettled(world) {
  for (let end = Date.now() + 30_000; Date.now() < end && world.status() === 'reviewing';) await new Promise(resolve => setTimeout(resolve, 20))
}

async function passAll(world) {
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const result = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }, { id: 'F002', passes: true }] }, world.head)
  assert.equal(result.ok, true, JSON.stringify(result))
}

await checkAsync('GitHub #21: with every feature passing, clearing a blocker or waiving verifyFull tells the idle head to finish; with one open it does not', async () => {
  const world = gateWorld({}, { verifyFull: FLAG_CMD })
  const followups = []
  world.oldAgent.followup = message => followups.push(JSON.stringify(message))
  await passAll(world)
  world.engine.recordBlocker(world.local, world.chain.chainId, { kind: 'external', who: 'human', action: 'change verifyFull or waive it, then relay_finish' })
  world.engine.clearBlocker({ chainId: world.chain.chainId })
  assert.equal(followups.filter(text => text.includes('relay_finish_ready')).length, 1, followups.join('\n'))
  world.engine.waiveVerifyFull({ chainId: world.chain.chainId, reason: 'tsc runs out of memory here' })
  assert.equal(followups.filter(text => text.includes('relay_finish_ready')).length, 2)
  assert.equal(world.engine.audit(world.chain.chainId).filter(record => record.kind === 'chain.finish-nudged').length, 2)
  // Review: a finish that would be refused for something else (partial coverage nobody accepted) is not asked for.
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F002', coverage: 'partial' }])
  world.engine.recordBlocker(world.local, world.chain.chainId, { kind: 'external', who: 'human', action: 'y' })
  world.engine.clearBlocker({ chainId: world.chain.chainId })
  assert.equal(followups.filter(text => text.includes('relay_finish_ready')).length, 2, 'the coverage gate still refuses: no nudge')

  const open = gateWorld()
  const told = []
  open.oldAgent.followup = message => told.push(JSON.stringify(message))
  open.remote.approveCommands(open.chain.chainId, [FLAG_CMD])
  await open.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, open.head)
  open.engine.recordBlocker(open.local, open.chain.chainId, { kind: 'external', who: 'human', action: 'x' })
  open.engine.clearBlocker({ chainId: open.chain.chainId })
  assert.equal(told.filter(text => text.includes('relay_finish_ready')).length, 0, 'F002 still open: nothing to finish')
})

await checkAsync('a pass with an unapproved command is refused and nothing runs', async () => {
  const world = gateWorld()
  const result = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true, evidence: 'exit 0, 5/5 passed' }] }, world.head)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'verify_unapproved')
  assert.match(result.message, /ask_user_question/, 'the refusal tells the session not to hold a question popup for the panel approval')
  assert.equal(world.feature('F001').passes, false)
  const detail = world.engine.commandsOf(world.chain.chainId, world.local.readFeatures(world.chain.chainId))
  assert.deepEqual(detail.commands.map(entry => [entry.command, entry.approved]), [[FLAG_CMD, false]])
  assert.throws(() => world.remote.approveCommands(world.chain.chainId, ['rm -rf /']), /not a verify command/)
})

await checkAsync('the plugin runs the command: a failing command keeps the feature open, a passing one records its own evidence', async () => {
  const world = gateWorld()
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  world.fail(true)
  const failed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true, evidence: 'exit 0, 12/12 passed' }] }, world.head)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'verify_failed')
  assert.equal(failed.items[0].exitCode, 1)
  assert.equal(world.feature('F001').passes, false, 'a claimed pass with a failing command must not pass')
  world.fail(false)
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const feature = world.feature('F001')
  assert.equal(feature.passes, true)
  assert.equal(feature.verification.exitCode, 0)
  assert.equal(feature.verification.by, 'plugin')
  assert.equal(feature.verification.command, FLAG_CMD)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'verify.ran'))
})

await checkAsync('the model cannot supply a verification record or skip the run', async () => {
  const world = gateWorld()
  const forged = await world.tool('relay_checkpoint').execute({
    features: [{ id: 'F001', passes: true, verification: { command: FLAG_CMD, exitCode: 0 } }],
  }, world.head)
  assert.equal(forged.ok, false)
  assert.equal(forged.code, 'invalid_arguments')
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, features: [{ id: 'F001', passes: true }] }),
    error => error instanceof RelayError && error.code === 'verification_required',
  )
  assert.equal(world.feature('F001').passes, false)
})

await checkAsync('a feature without a verify command gets one in the same checkpoint, and it still needs approval', async () => {
  const world = gateWorld()
  const store = world.engine.storeFor(world.local.truthDir)
  // Append a feature with no command through the announced path.
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F003', title: 'third' }], reason: 'found while testing' })
  const missing = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true }] }, world.head)
  assert.equal(missing.code, 'verify_missing')
  const command = 'node -e "process.exit(0)"'
  const unapproved = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true, verify: command }] }, world.head)
  assert.equal(unapproved.code, 'verify_unapproved')
  // The panel lists the command only once it is on the feature; set it first, then approve.
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', verify: command }] }, world.head)
  world.remote.approveCommands(world.chain.chainId, [command])
  const ok = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true }] }, world.head)
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.throws(
    () => store.patchFeatures(world.chain.chainId, [{ id: 'F003', verify: 'node -e "0"' }]),
    /already has a verify command/,
  )
})

check('freezing the list resets passes the initializer wrote by hand', () => {
  const world = fakeWorld({ pluginVerify: true })
  world.local.update(world.chain.chainId, record => { record.status = 'initializing' })
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{ id: 'F001', title: 'a', passes: true, evidence: 'npm test exit 0, 9/9 passed', verify: 'npm test' }],
  })
  world.engine.checkpoint({ agent: world.oldAgent, note: 'list ready' })
  assert.equal(world.local.readFeatures(world.chain.chainId).features[0].passes, false)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'feature.unverified-reset'))
})

await checkAsync('finishing re-runs every command; a feature that broke since its pass is reopened', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  world.fail(true)
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'verify_failed')
  assert.deepEqual(refused.features.map(item => item.id), ['F001', 'F002'])
  assert.equal(world.feature('F001').passes, false, 'a regressed feature must be reopened')
  assert.equal(world.status(), 'active')
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'feature.regressed'))
})

check('a session in a finished chain and in one it works on now is placed in the one it works on, whichever is listed first', () => {
  const world = fakeWorld()
  const other = world.local.create({ objective: 'second objective', cwd: world.chain.cwd, maxHandoffs: 4 })
  // The finished one is the one the directory lists first, so a first-found scan would pick it.
  const [finished, current] = world.local.listChainIds()
  assert.deepEqual([finished, current].sort(), [world.chain.chainId, other.chainId].sort())
  for (const chainId of [finished, current]) {
    world.local.update(chainId, record => {
      // session-x has no agent here: its view comes from the scan of the stores.
      record.sessions = ['session-old', 'session-x'].map((sessionId, index) => ({ sessionId, role: 'head', index, joinedAt: new Date().toISOString(), retiredAt: null, parentSessionId: null }))
      record.currentSessionId = 'session-old'
      if (chainId === finished) record.status = 'done'
    })
  }
  world.engine.members.clear()
  world.engine.misses.clear()
  assert.equal(world.engine.locate(world.oldAgent.session)?.chain.chainId, current)
  assert.equal(world.engine.sessionView('session-old')?.chain?.chainId, current)
  assert.equal(world.engine.sessionView('session-x')?.chain?.chainId, current)

  // A window that left both (an earlier leg of the running chain, retired there) still shows the running one, even
  // when its lookup was cached on the finished one.
  const left = fakeWorld()
  left.local.create({ objective: 'second objective', cwd: left.chain.cwd, maxHandoffs: 4 })
  // The finished one listed first again: a first-found fallback would pick it.
  const [done, active] = left.local.listChainIds()
  for (const chainId of [done, active]) {
    left.local.update(chainId, record => {
      const at = new Date().toISOString()
      record.sessions = ['session-old', 'session-x'].map((sessionId, index) => ({ sessionId, role: 'head', index, joinedAt: at, retiredAt: at, parentSessionId: null }))
      record.currentSessionId = 'session-bg'
      if (chainId === done) record.status = 'done'
    })
  }
  left.engine.members.set('session-old', { chainId: done, truthDir: left.local.truthDir })
  left.engine.misses.clear()
  assert.equal(left.engine.sessionView('session-x')?.chain?.chainId, active)
  assert.equal(left.engine.locate(left.oldAgent.session)?.chain.chainId, active)
  // With no running chain at all it is the finished one, which the band then leaves out.
  const alone = fakeWorld()
  alone.local.update(alone.chain.chainId, record => { record.status = 'done' })
  assert.equal(alone.engine.locate(alone.oldAgent.session)?.chain.chainId, alone.chain.chainId)
  assert.equal(alone.engine.locate(alone.oldAgent.session)?.chain.chainId, alone.chain.chainId, 'not lost on the second look')
})

await checkAsync('GitHub #83: a feature that passed on the same commit in another relayd process and fails now is named, not reopened, once', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gitGateWorld({ independentReview: false })
  await passAll(world)
  world.approveFull()
  const passed = world.feature('F001').verification
  assert.equal(passed.pid, process.pid, 'a run records the relayd process that ran it')
  assert.equal(typeof passed.tempRoot, 'string')
  // The passes came from an earlier relayd process with another temporary directory.
  world.local.patchFeatures(world.chain.chainId, ['F001', 'F002'].map(id => ({ id, verification: { ...world.feature(id).verification, pid: process.pid + 1, tempRoot: 'D:\\relay-test-tmp' } })))
  world.fail(true)
  const named = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(named.code, 'verify_failed', JSON.stringify(named))
  const blocker = named.blockers.find(item => item.kind === 'environment')
  assert.ok(blocker !== undefined, JSON.stringify(named.blockers))
  assert.match(blocker.message, /F001, F002/)
  assert.match(blocker.message, /relay-test-tmp/)
  assert.equal(world.feature('F001').passes, true, 'not reopened on a suspected change of environment')
  assert.equal(world.local.readAudit(world.chain.chainId, 100).filter(record => record.kind === 'feature.environment-suspected').length, 2)
  assert.equal(world.local.readAudit(world.chain.chainId, 100).some(record => record.kind === 'feature.regressed'), false)
  // Asked again in this process, the same failure reopens them.
  const reopened = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.deepEqual(reopened.features.map(item => item.id), ['F001', 'F002'])
  assert.equal(reopened.blockers.some(item => item.kind === 'environment'), false)
  assert.equal(world.feature('F001').passes, false)
  // A pass in this same process that fails now is reopened at once.
  const same = gitGateWorld({ independentReview: false })
  await passAll(same)
  same.approveFull()
  same.fail(true)
  const direct = await same.tool('relay_finish').execute({ evidence: 'all done' }, same.head)
  assert.equal(direct.blockers.some(item => item.kind === 'environment'), false)
  assert.equal(same.feature('F001').passes, false)
})

/** A gate world whose workspace is a git repository with one commit, and a verifyFull that fails while `flag` exists (outside it). */
function gitGateWorld(overrides = {}) {
  const flag = join(mkdtempSync(join(tmpdir(), 'eff1-flag-')), 'full.flag')
  const full = `node -e "process.exit(require('fs').existsSync('${flag.split('\\').join('/')}') ? 1 : 0)"`
  const world = gateWorld(overrides, { verifyFull: full })
  const git = (...args) => execFileSync('git', args, { cwd: world.chain.cwd, stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  writeFileSync(join(world.chain.cwd, 'app.txt'), 'v1\n')
  git('add', 'app.txt')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
  const ran = []
  const real = world.engine.runCommand
  world.engine.runCommand = (command, options) => { ran.push(command); return real(command, options) }
  return { ...world, full, flag, ran, approveFull: () => world.remote.approveCommands(world.chain.chainId, [full]) }
}

await checkAsync('EFF1: a finish asked again on the same code re-runs only what failed; the passes it keeps are marked reused', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gitGateWorld({ independentReview: false })
  await passAll(world)
  world.approveFull()
  writeFileSync(world.flag, 'x')
  world.ran.length = 0
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  // GitHub #112: the failed verifyFull runs once more, alone, before it counts.
  assert.deepEqual(world.ran, [world.full, world.full], 'FLAG_CMD is reused from its passing run on this content; the failed verifyFull runs once more alone')
  rmSync(world.flag)
  world.ran.length = 0
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.deepEqual(world.ran, [world.full], 'only the failed command runs again')
  const final = world.local.readAudit(world.chain.chainId, 100).filter(record => record.kind === 'verify.final').at(-1)
  assert.equal(final.detail.runs.find(run => run.command === FLAG_CMD).reused, true)
  assert.equal(final.detail.runs.find(run => run.command === world.full).reused, undefined)
})

await checkAsync('EFF1 review: passes from a final run during which the code changed are not kept for the next finish', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gitGateWorld({ independentReview: false })
  await passAll(world)
  world.approveFull()
  writeFileSync(join(world.chain.cwd, 'app.txt'), 'v2\n')
  writeFileSync(world.flag, 'x')
  const real = world.engine.runCommand
  world.engine.runCommand = async (command, options) => {
    if (command === FLAG_CMD) writeFileSync(join(world.chain.cwd, 'app.txt'), 'v3\n')
    return real(command, options)
  }
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  writeFileSync(join(world.chain.cwd, 'app.txt'), 'v4\n') // a content neither run nor an earlier pass saw
  rmSync(world.flag)
  world.engine.runCommand = real
  world.ran.length = 0
  const ran = []
  world.engine.runCommand = (command, options) => { ran.push(command); return real(command, options) }
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.deepEqual(ran.slice().sort(), [FLAG_CMD, world.full].sort(), 'nothing is reused from a run the code moved under')
})

await checkAsync('GitHub #57: a verifyFull that timed out says so, is not run again on the same code, command and limit, and a cleared blocker does not send the head to run it', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gitGateWorld({ independentReview: false })
  const chainId = world.chain.chainId
  await passAll(world)
  world.approveFull()
  const real = world.engine.runCommand
  let fullRuns = 0
  world.engine.runCommand = async (command, options) => {
    if (command !== world.full) return real(command, options)
    fullRuns += 1
    return { command, exitCode: null, timedOut: true, durationMs: 901_000, outputTail: '[relay] killed after 900s', head: null, at: new Date().toISOString(), by: 'plugin' }
  }
  const finish = () => world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const first = await finish()
  assert.equal(first.code, 'verify_failed', JSON.stringify(first))
  assert.match(first.message, /verifyFull timed out: it was still running after 900 s \(verifyTimeoutSeconds\) and was killed, so it neither passed nor failed/)
  assert.match(first.message, /「verify 命令超时（秒）」 on the settings page/)
  assert.match(first.message, /「豁免整体验证一次」/)
  assert.equal(fullRuns, 1)
  const again = await finish()
  assert.equal(again.code, 'verify_failed')
  assert.match(again.message, /timed out 1 min ago on this same code, with the same command and time limit \(900 s\), and was not run again/)
  assert.equal(fullRuns, 1, 'the same timeout is not waited out again')
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'verify.final-skipped'))
  // GitHub #61 / #57: the human cleared a blocker that asked for a waiver, without one: the head is not sent to finish.
  const followups = []
  world.oldAgent.followup = message => followups.push(JSON.stringify(message))
  world.engine.recordBlocker(world.local, chainId, { kind: 'external', who: 'human', action: 'waive verifyFull' })
  world.engine.clearBlocker({ chainId })
  assert.equal(followups.filter(text => text.includes('relay_finish_ready')).length, 0, followups.join('\n'))
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'chain.finish-held'))
  // A raised limit runs it again.
  world.engine.config = { ...world.engine.config, verifyTimeoutSeconds: 1800 }
  await finish()
  assert.equal(fullRuns, 2, 'a new time limit is worth a run')
  // So does changed code.
  writeFileSync(join(world.chain.cwd, 'app.txt'), 'v2\n')
  await finish()
  assert.equal(fullRuns, 3, 'changed code is worth a run')
  // A waiver lets the head be told again.
  world.engine.waiveVerifyFull({ chainId, reason: 'the suite runs 15 minutes on this machine; CI is green' })
  assert.equal(followups.filter(text => text.includes('relay_finish_ready')).length, 1, followups.join('\n'))
})

await checkAsync('GitHub #61: a blocker option can do what a panel button does, with the press; a text option that names one is refused', async () => {
  const world = gateWorld({}, { verifyFull: FLAG_CMD })
  const chainId = world.chain.chainId
  await passAll(world)
  // Every question here recommends its first option; what it recommends is not what this check is about.
  const checkpoint = args => world.tool('relay_checkpoint').execute(args?.blocker?.options === undefined ? args : { ...args, blocker: { recommend: { option: 1, why: 'r' }, ...args.blocker } }, world.head)
  const named = await checkpoint({ blocker: { kind: 'decision', action: 'verifyFull 超时，怎么办', options: ['豁免整体验证一次，结束本链', '先不收尾'] } })
  assert.equal(named.code, 'invalid_arguments', JSON.stringify(named))
  assert.match(named.message, /names a panel action, but a text option only answers/)
  for (const options of [['accept the partial coverage of F001', 'no'], ['接受 F001 的部分覆盖', '不接受']]) {
    assert.equal((await checkpoint({ blocker: { kind: 'decision', action: 'x', options } })).code, 'invalid_arguments', options[0])
  }
  assert.equal((await checkpoint({ blocker: { kind: 'decision', action: 'x', options: [{ label: 'a', does: {} }, 'b'] } })).code, 'invalid_arguments')
  assert.equal((await checkpoint({ blocker: { kind: 'decision', action: 'x', options: [{ label: 'a', does: { acceptCoverage: 'F001', waiveVerifyFull: 'r' } }, 'b'] } })).code, 'invalid_arguments')
  const negated = await checkpoint({ blocker: { kind: 'decision', action: '覆盖怎么办', options: ['不接受部分覆盖，补测试', '先放着'] } })
  assert.equal(negated.ok, true, JSON.stringify(negated))
  const asked = await checkpoint({ blocker: { kind: 'decision', action: 'verifyFull 在本机跑不完，这次收尾放过它吗', options: [{ label: '放过这次', does: { waiveVerifyFull: 'CI 上已全绿' } }, '先不收尾'] } })
  assert.equal(asked.ok, true, JSON.stringify(asked))
  assert.deepEqual(world.local.readChain(chainId).blocker.options, ['放过这次（按下即豁免整体验证一次，理由：CI 上已全绿）', '先不收尾'])
  const told = []
  world.oldAgent.followup = message => told.push(JSON.stringify(message))
  const picked = world.engine.answerBlocker({ chainId, choice: 0 })
  assert.match(picked.did, /^waived verifyFull for one finish \(reason: CI 上已全绿\)$/)
  assert.equal(world.local.readChain(chainId).verifyFullWaiver.reason, 'CI 上已全绿')
  assert.ok(told.some(text => text.includes('The plugin did what the option does')), told.join('\n'))
  const answered = world.engine.audit(chainId).filter(record => record.kind === 'blocker.answered').at(-1)
  assert.deepEqual(answered.detail.does, { waiveVerifyFull: 'CI 上已全绿' })
  // The text option of the same blocker only answers.
  await checkpoint({ blocker: { kind: 'decision', action: 'again', options: [{ label: '放过这次', does: { waiveVerifyFull: 'r2' } }, '先不收尾'] } })
  world.engine.answerBlocker({ chainId, choice: 1 })
  assert.equal(world.local.readChain(chainId).verifyFullWaiver.reason, 'CI 上已全绿', 'the text option waived nothing')
  // An action that cannot be done fails the press; the blocker stays for another answer.
  await checkpoint({ blocker: { kind: 'decision', action: '覆盖', options: [{ label: '接受', does: { acceptCoverage: 'F009' } }, '不接受，补测试'] } })
  assert.throws(() => world.engine.answerBlocker({ chainId, choice: 0 }), /F009 does not exist/)
  assert.equal(world.local.readChain(chainId).blocker.action, '覆盖')
  // Accepting coverage with the press.
  world.local.patchFeatures(chainId, [{ id: 'F002', coverage: 'partial' }])
  await checkpoint({ blocker: { kind: 'decision', action: 'F002 只验了一半', options: [{ label: '接受', does: { acceptCoverage: 'F002' } }, '不接受，补测试'] } })
  assert.equal(world.engine.answerBlocker({ chainId, choice: 0 }).did, 'accepted the partial coverage of F002')
  assert.equal(world.feature('F002').acceptedBy, 'human')
})

await checkAsync('GitHub #62: verifyFull approved while features are still open runs once to time it; close to the limit, the head and PROGRESS hear it', async () => {
  const FULL = 'node -e "process.exit(0)"'
  for (const [durationMs, warned] of [[800_000, true], [60_000, false]]) {
    const world = gateWorld({}, { verifyFull: FULL })
    const chainId = world.chain.chainId
    const told = []
    world.oldAgent.followup = message => told.push(JSON.stringify(message))
    const ran = []
    world.engine.runCommand = async (command) => { ran.push(command); return { command, exitCode: 0, timedOut: false, durationMs, outputTail: '', head: null, at: new Date().toISOString(), by: 'plugin' } }
    world.remote.approveCommands(chainId, [FULL])
    for (let wait = 0; wait < 100 && !world.engine.audit(chainId).some(record => record.kind === 'verify.full-timed'); wait += 1) await new Promise(resolve => setTimeout(resolve, 20))
    const timed = world.engine.audit(chainId).find(record => record.kind === 'verify.full-timed')
    assert.deepEqual([timed?.detail.durationMs, timed?.detail.timeoutSeconds], [durationMs, 900])
    assert.deepEqual(ran, [FULL])
    assert.equal(told.some(text => text.includes('<relay_verify_full_timed>') && text.includes('verifyFull took 800 s of the 900 s time limit')), warned, told.join('\n'))
    assert.equal(/verifyFull took 800 s of the 900 s time limit: the finish will time out/.test(readFileSync(world.local.paths(chainId).progress, 'utf8')), warned)
  }
  // Every feature passes already (the finish is next): the finish runs it, not a timing run.
  const done = gateWorld({}, { verifyFull: FULL })
  await passAll(done)
  const ran = []
  done.engine.runCommand = async (command) => { ran.push(command); return { command, exitCode: 0, timedOut: false, durationMs: 1, outputTail: '', head: null, at: new Date().toISOString(), by: 'plugin' } }
  done.remote.approveCommands(done.chain.chainId, [FULL])
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(ran, [])
})

await checkAsync('GitHub #59: a feature review waits for the features its dependsOn names, and runs once they pass', async () => {
  const world = gateWorld({ featureReview: true }, { features: [{ id: 'F001', title: 'seen in production', verify: FLAG_CMD, dependsOn: ['F002'] }, { id: 'F002', title: 'deploy', verify: FLAG_CMD }] })
  const chainId = world.chain.chainId
  const queued = []
  world.engine.queueFeatureReview = (id, featureId) => { queued.push(featureId); return Promise.resolve() }
  world.remote.approveCommands(chainId, [FLAG_CMD])
  const first = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.deepEqual(first.reviewWaits, ['F001 is reviewed once F002 passes (its dependsOn)'])
  assert.deepEqual(queued, [])
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature-review.deferred' && record.detail.id === 'F001'))
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  assert.deepEqual(queued, ['F002', 'F001'])
  assert.deepEqual(world.local.readChain(chainId).deferredReviews, {})
})

await checkAsync('EFF1: a change to a tracked file, or a new untracked file, between finishes runs everything again', async () => {
  for (const change of [world => writeFileSync(join(world.chain.cwd, 'app.txt'), 'v2\n'), world => writeFileSync(join(world.chain.cwd, 'new.txt'), 'n\n')]) {
    // #120 3.1: about the final run itself: with the review on, it would come after the review.
    const world = gitGateWorld({ independentReview: false })
    await passAll(world)
    world.approveFull()
    writeFileSync(world.flag, 'x')
    await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
    rmSync(world.flag)
    change(world)
    world.ran.length = 0
    const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
    assert.equal(finished.ok, true, JSON.stringify(finished))
    assert.deepEqual(world.ran.slice().sort(), [FLAG_CMD, world.full].sort())
  }
})

await checkAsync('GitHub #17: verify commands get RELAY_BASE; a finish that outlasts its reply time answers at once and sends the result later', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  world.local.update(world.chain.chainId, (record) => { record.baseCommit = 'base-sha-17' })
  const real = world.engine.runCommand
  const seen = []
  let delay = 0
  world.engine.runCommand = async (command, options) => {
    seen.push(options.env)
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    return real(command, options)
  }
  await passAll(world)
  assert.ok(seen.length > 0 && seen.every(env => env?.RELAY_BASE === 'base-sha-17'), JSON.stringify(seen))
  world.engine.config.finishReplyMs = 30
  delay = 300
  world.fail(true)
  const early = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(early.ok, true, JSON.stringify(early))
  assert.equal(early.status, 'finishing')
  world.engine.statusCache = null
  const row = world.engine.status().find(item => item.chainId === world.chain.chainId)
  assert.equal(row.finishing, true)
  assert.deepEqual(row.finishProgress, { done: 0, total: 1, command: FLAG_CMD }, 'the final run is on its one command')
  assert.match(early.message, /0 of 1 commands done/)
  assert.equal(world.calls.some(call => /<relay_finish_result>/.test(call.text ?? '')), false)
  // GitHub #89: waits for what it checks, not for a fixed time (under load the spawned command takes seconds).
  const resultSent = () => world.calls.some(call => /<relay_finish_result>/.test(call.text ?? ''))
  for (let end = Date.now() + 30_000; Date.now() < end && (world.engine.finishingChains.size > 0 || !resultSent());) await new Promise(resolve => setTimeout(resolve, 20))
  const sent = world.calls.filter(call => /<relay_finish_result>/.test(call.text ?? ''))
  assert.equal(sent.length, 1, 'the result reaches the session')
  assert.match(sent[0].text, /"code":"verify_failed"/)
  assert.equal(world.feature('F001').passes, false)
  assert.equal(world.engine.finishProgress.size, 0)
})

await checkAsync('GitHub #25: the panel\'s finish answers "finishing" when the final run outlasts the reply time, and the run goes on to its end', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  const real = world.engine.runCommand.bind(world.engine)
  world.engine.runCommand = async (command, options) => { await new Promise(resolve => setTimeout(resolve, 300)); return real(command, options) }
  world.engine.config.finishReplyMs = 30
  const answer = await new RelayRemote(world.engine).finishChain(world.chain.chainId, 'all done')
  assert.deepEqual([answer.ok, answer.status], [true, 'finishing'], JSON.stringify(answer))
  assert.deepEqual(answer.progress, { done: 0, total: 1, command: FLAG_CMD })
  // GitHub #89: waits for what it checks, not for a fixed time.
  for (let end = Date.now() + 30_000; Date.now() < end && (world.engine.finishingChains.size > 0 || world.local.readChain(world.chain.chainId).status !== 'awaiting_acceptance');) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(world.local.readChain(world.chain.chainId).status, 'awaiting_acceptance', 'the finish went on after the answer')
})

await checkAsync('a verified finish opens a read-only review session instead of finishing', async () => {
  const world = gateWorld()
  await passAll(world)
  const result = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'reviewing')
  assert.equal(result.review.started, true)
  const chain = world.local.readChain(world.chain.chainId)
  const reviewer = chain.sessions.find(session => session.role === 'reviewer')
  assert.equal(reviewer.sessionId, 'session-new')
  assert.equal(chain.currentSessionId, 'session-old', 'the review does not take over the chain')
  assert.equal(chain.review.sessionId, 'session-new')
  const prompt = world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new')
  assert.match(prompt.text, /<relay_review>/)
  assert.match(prompt.text, /SPEC\.md/)
  assert.match(prompt.text, /- F001 — first/)
  // The window opens by itself, so its first message has to say what it is.
  const notice = world.calls.find(call => call.kind === 'inject' && call.sessionId === 'session-new')
  assert.ok(notice, 'the review session gets an opening notice')
  assert.match(notice.text, /<relay_review_notice>/)
  assert.match(notice.text, /第 1 轮独立评审/)
  assert.match(notice.text, /只读/)
  // Nothing moves while the review is open.
  await assert.rejects(
    async () => world.engine.checkpoint({ agent: world.oldAgent, note: 'more' }),
    error => error.code === 'chain_under_review',
  )
  assert.throws(() => world.engine.setPaused({ chainId: world.chain.chainId, paused: false }), /being reviewed/)
  await assert.rejects(() => world.engine.handoffNow({ agent: world.oldAgent }), /reviewing/)
})

await checkAsync('the reviewer only judges: it cannot write, and only it may submit a review', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const reviewer = { agent: world.newAgent }
  const write = await world.tool('relay_checkpoint').execute({ note: 'looks fine' }, reviewer)
  assert.equal(write.code, 'reviewer_read_only')
  const control = await world.tool('relay_control').execute({ action: 'pause' }, reviewer)
  assert.equal(control.code, 'reviewer_read_only')
  const byHead = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 'fine', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, world.head)
  assert.equal(byHead.code, 'reviewer_only')
  const partial = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 'half', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, reviewer)
  assert.equal(partial.ok, false)
  assert.match(partial.message, /every feature listed to judge needs a verdict; missing: F002/)
  const bare = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'mismatch' }], summary: 'x', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, reviewer)
  assert.match(bare.message, /needs findings/)
  assert.equal(world.status(), 'reviewing', 'refused reviews change nothing')
})

await checkAsync('OPT11: a feature that passes is reviewed on its own by a read-only session; a mismatch reopens it with the findings and tells the head, a match is recorded', async () => {
  const world = gateWorld({ featureReview: true })
  const followups = []
  world.oldAgent.followup = message => followups.push(JSON.stringify(message))
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const until = async (predicate) => { for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  await until(() => world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const prompt = world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new')
  assert.match(prompt.text, /<relay_feature_review>/)
  assert.match(prompt.text, /Feature F001 — first/)
  const reviewer = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(reviewer.role, 'reviewer')
  assert.equal(reviewer.featureReview, 'F001')
  // Read-only like the final review, and it judges its one feature only.
  await assert.rejects(async () => world.engine.checkpoint({ agent: world.newAgent, note: 'x' }), error => error.code === 'reviewer_read_only')
  const two = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 's', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(two.ok, false)
  assert.match(two.message, /exactly one verdict/)
  const result = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'mismatch', findings: 'SPEC asks for paging; src/list.js returns everything' }], summary: 'differs', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.outcome, 'mismatch')
  assert.equal(world.feature('F001').passes, false)
  assert.equal(world.feature('F001').verification, null)
  assert.match(world.feature('F001').notes, /\[feature review .*\] mismatch: SPEC asks for paging/)
  assert.ok(followups.some(text => text.includes('relay_feature_review_failed') && text.includes('F001')), followups.join('\n'))
  const audit = world.engine.audit(world.chain.chainId)
  assert.ok(audit.some(record => record.kind === 'feature-review.failed' && record.detail.id === 'F001'))
  assert.ok(audit.some(record => record.kind === 'feature.reopened' && record.detail.by === 'feature-review'))
  assert.ok(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new').retiredAt, 'the feature reviewer retires after its verdict')
  await world.engine.featureReviewQueues.get(world.chain.chainId)
  // Judged a match (a fresh chain: the fake host hands out one session id): recorded, the feature stays passed.
  const other = gateWorld({ featureReview: true })
  other.remote.approveCommands(other.chain.chainId, [FLAG_CMD])
  await other.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, other.head)
  await until(() => other.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const again = await other.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'fine', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: other.newAgent })
  assert.equal(again.outcome, 'match', JSON.stringify(again))
  assert.equal(other.feature('F001').passes, true)
  assert.ok(other.engine.audit(other.chain.chainId).some(record => record.kind === 'feature-review.passed'))
  // Off by setting: no review opens.
  const off = gateWorld({ featureReview: false })
  off.remote.approveCommands(off.chain.chainId, [FLAG_CMD])
  await off.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, off.head)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(!off.calls.some(call => call.kind === 'create'))
})

await checkAsync('GitHub #19: a feature review that finds every session place taken waits and opens later; one that cannot open is recorded in the audit', async () => {
  const world = gateWorld({ featureReview: true })
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create.bind(controller)
  let refusals = 2
  controller.create = async (request) => {
    if (refusals > 0) { refusals -= 1; throw new Error('后台会话已有 2 个在运行，再开 1 个会超过上限 2（maxConcurrentSessions）。') }
    return create(request)
  }
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  for (let i = 0; i < 300 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refusals, 0)
  assert.ok(world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'), 'the review opened once a place was free')
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'feature-review.started' && record.detail.id === 'F001'))

  const broken = gateWorld({ featureReview: true })
  broken.engine.ctx.get('sessionController').create = async () => { throw new Error('credential refused') }
  broken.remote.approveCommands(broken.chain.chainId, [FLAG_CMD])
  await broken.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, broken.head)
  await broken.engine.featureReviewQueues.get(broken.chain.chainId)
  const skipped = broken.engine.audit(broken.chain.chainId).find(record => record.kind === 'feature-review.skipped')
  assert.deepEqual([skipped?.detail.id, skipped?.detail.reason], ['F001', 'credential refused'])
})

await checkAsync('GitHub #93: a feature review waits for a session place for as long as every place is taken, not 20 minutes', async () => {
  const world = gateWorld({ featureReview: true })
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create.bind(controller)
  const realNow = Date.now
  let refusals = 3
  try {
    controller.create = async (request) => {
      if (refusals > 0) {
        refusals -= 1
        // Each refusal comes as if half an hour went by since the last one.
        const shifted = Date.now() + 30 * 60_000
        Date.now = () => shifted
        throw new Error('后台会话已有 2 个在运行，再开 1 个会超过上限 2（maxConcurrentSessions）。')
      }
      return create(request)
    }
    world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
    await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
    assert.deepEqual(world.local.readChain(world.chain.chainId).reviewsOwed, ['F001'], 'owed while it waits')
    for (let i = 0; i < 300 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  } finally {
    Date.now = realNow
  }
  assert.equal(refusals, 0)
  assert.ok(world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'), 'the review opened once a place was free')
  assert.equal(world.engine.audit(world.chain.chainId).some(record => record.kind === 'feature-review.skipped'), false)
})

await checkAsync('GitHub #93: a review a relayd before this one owed and never opened is queued again; its verdict settles it', async () => {
  const world = gateWorld({ featureReview: true })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  world.engine.config.featureReview = false
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  world.engine.config.featureReview = true
  // As left by a relayd that restarted while F001's review waited for a place; F002 no longer passes.
  world.local.update(world.chain.chainId, record => { record.reviewsOwed = ['F001', 'F002'] })
  // Every place taken for now: asked again while it waits, it is not queued a second time.
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create.bind(controller)
  let full = true
  controller.create = async (request) => {
    if (full) throw new Error('后台会话已有 2 个在运行，再开 1 个会超过上限 2（maxConcurrentSessions）。')
    return create(request)
  }
  await world.tool('relay_checkpoint').execute({ note: 'still going' }, world.head)
  await world.tool('relay_checkpoint').execute({ note: 'still waiting' }, world.head)
  full = false
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new')?.text ?? '', /Feature F001/)
  assert.deepEqual(world.local.readChain(world.chain.chainId).reviewsOwed, ['F001'])
  // Asked again while it runs: not a second review either.
  await world.tool('relay_checkpoint').execute({ note: 'again' }, world.head)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
  const result = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'fine', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  await world.engine.featureReviewQueues.get(world.chain.chainId)
  assert.equal(world.local.readChain(world.chain.chainId).reviewsOwed, undefined)
})

await checkAsync('GitHub #85: a feature review does not take a session place while a handoff or a group launch waits for one', async () => {
  // Who waits, as the engine tells it: a wait counts while its retries keep coming, and ends when it is over.
  const probe = gateWorld()
  probe.engine.featureReviewRetryMs = 1000
  assert.equal(probe.engine.noteSlotWait('chain-x\nhandoff'), true, 'the first refusal starts the wait')
  assert.equal(probe.engine.noteSlotWait('chain-x\nhandoff'), false, 'a retry does not start it again')
  assert.equal(probe.engine.prioritySlotWaiting(), true)
  probe.engine.slotWaiters.set('chain-x\nhandoff', Date.now() - 3001)
  assert.equal(probe.engine.prioritySlotWaiting(), false, 'retries that stopped coming give the place back to reviews')
  assert.equal(probe.engine.noteSlotWait('chain-x\nhandoff'), false, 'but the wait is the same one until it ends')
  probe.engine.endSlotWait('chain-x\nhandoff')
  assert.equal(probe.engine.noteSlotWait('chain-x\nhandoff'), true)

  const world = gateWorld({ featureReview: true })
  world.engine.featureReviewRetryMs = 5
  let blocked = true
  world.engine.prioritySlotWaiting = () => blocked
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await new Promise(resolve => setTimeout(resolve, 100))
  const early = world.calls.some(call => call.kind === 'create')
  blocked = false
  assert.ok(!early, 'the review waited behind the handoff')
  for (let i = 0; i < 300 && !world.calls.some(call => call.kind === 'create'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(world.calls.some(call => call.kind === 'create'), 'and opened once the handoff had its place')
})

await checkAsync('OPT11: a feature of an unmerged worktree group is reviewed in that worktree; a review whose prompt fails is let go at once', async () => {
  const world = gateWorld({ featureReview: true })
  const controller = world.engine.ctx.get('sessionController')
  const opened = []
  const retired = []
  controller.create = async request => { opened.push(request.cwd); return { sessionId: 'session-new' } }
  controller.retire = id => retired.push(id)
  const tree = mkdtempSync(join(tmpdir(), 'relay-wt-'))
  mkdirSync(join(tree, 'app'))
  world.local.update(world.chain.chainId, record => {
    // The worker that built it was succeeded since: the group is found by its feature list, not by session.
    record.launchPlan = { groups: [{ id: 'G1', isolation: 'worktree', features: ['F001'] }], results: [{ id: 'G1', launched: true, sessionId: 'relay-successor', worktree: { path: tree, sessionCwd: join(tree, 'app'), branch: 'relay/g1' } }] }
  })
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', assignedSessionId: 'session-old' }])
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  // The group's own session passes it from its worktree.
  world.oldAgent.session.header.cwd = join(tree, 'app')
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.outsideGroup, undefined)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(opened, [join(tree, 'app')])
  assert.match(world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new').text, /branch relay\/g1/)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new').reviewCwd, tree)
  // The prompt is refused: the session is retired now, not after the timeout, and the queue moves on.
  const failing = gateWorld({ featureReview: true })
  const other = failing.engine.ctx.get('sessionController')
  const gone = []
  other.retire = id => gone.push(id)
  other.prompt = async () => { throw new Error('host refused') }
  failing.remote.approveCommands(failing.chain.chainId, [FLAG_CMD])
  await failing.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, failing.head)
  await failing.engine.featureReviewQueues.get(failing.chain.chainId)
  assert.deepEqual(gone, ['session-new'])
  assert.equal(failing.local.readChain(failing.chain.chainId).sessions.find(session => session.sessionId === 'session-new').retireReason, 'feature-review-failed')
})

await checkAsync('GitHub #55: a group feature passed from outside its unmerged worktree is reviewed where it was passed from, told of the worktree, and the session is warned', async () => {
  const world = gateWorld({ featureReview: true })
  const controller = world.engine.ctx.get('sessionController')
  const opened = []
  controller.create = async request => { opened.push(request.cwd); return { sessionId: 'session-new' } }
  const tree = mkdtempSync(join(tmpdir(), 'relay-wt-'))
  world.local.update(world.chain.chainId, record => {
    record.launchPlan = { groups: [{ id: 'G1', isolation: 'worktree', features: ['F001'] }], results: [{ id: 'G1', launched: true, sessionId: 'relay-retired', worktree: { path: tree, branch: 'relay/g1' } }] }
  })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const here = world.oldAgent.session.header.cwd
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.outsideGroup.length, 1)
  assert.match(passed.outsideGroup[0], /^F001 belongs to worktree group G1 \(branch relay\/g1, .*\), not merged yet: its verify runs in that worktree, not here\. .*cherry-pick/)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(opened, [here])
  const text = world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new').text
  assert.ok(text.includes(`passed from ${here}, where it was reworked`), text)
  assert.ok(text.includes(`git -C "${tree}" log and diff`), text)
  assert.doesNotMatch(text, /your working folder is that worktree/)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new').reviewCwd, undefined)
})

await checkAsync('OPT11: the final review lets a feature review still open go: retired in the chain and in the host', async () => {
  const world = gateWorld({ featureReview: true })
  world.engine.featureReviewConcurrency = 1
  const controller = world.engine.ctx.get('sessionController')
  const ids = ['session-feature', 'session-final']
  const retired = []
  controller.create = async () => ({ sessionId: ids.shift() })
  controller.retire = id => retired.push(id)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-feature'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  for (let i = 0; i < 200 && !world.local.readChain(world.chain.chainId).sessions.some(session => session.sessionId === 'session-final'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  const sessions = world.local.readChain(world.chain.chainId).sessions
  assert.ok(sessions.find(session => session.sessionId === 'session-feature').retiredAt)
  assert.ok(!sessions.find(session => session.sessionId === 'session-final').retiredAt)
  assert.deepEqual([...new Set(retired)], ['session-feature'])
  await world.engine.featureReviewQueues.get(world.chain.chainId)
})

await checkAsync('GitHub #30: the final review lets an open feature review go before it asks for a place, and waits when every place is still taken', async () => {
  const world = gateWorld({ featureReview: true })
  world.engine.featureReviewConcurrency = 1
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  const ids = ['session-feature', 'session-final']
  const live = new Set()
  let refusals = 0
  // Two places: the head and one more. A worker elsewhere takes the second place twice before it frees.
  let busy = 0
  const realNow = Date.now
  let waitingSeen = null
  controller.create = async () => {
    if (live.size + (busy > 0 ? 1 : 0) >= 1) {
      refusals += 1
      // GitHub #93: no time limit (each refusal half an hour later), and the wait is on the record while it lasts.
      if (busy === 1) waitingSeen = world.local.readChain(world.chain.chainId).review?.waitingForPlace ?? null
      const shifted = Date.now() + 30 * 60_000
      Date.now = () => shifted
      if (busy > 0) busy -= 1
      throw new Error('后台会话已有 2 个在运行，再开 1 个会超过上限 2（maxConcurrentSessions）。')
    }
    const id = ids.shift()
    live.add(id)
    return { sessionId: id }
  }
  controller.retire = id => live.delete(id)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-feature'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  busy = 2
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  for (let i = 0; i < 300 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-final'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  Date.now = realNow
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'reviewing', chain.lastError)
  assert.match(waitingSeen?.reason ?? '', /maxConcurrentSessions/)
  assert.equal(chain.review.waitingForPlace, undefined, 'gone once the review opened')
  assert.ok(world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-final'), 'the final review opened once a place was free')
  assert.equal(refusals, 2, 'the feature review was let go first: only the worker\'s place was waited for')
  const audit = world.engine.audit(world.chain.chainId)
  assert.equal(audit.filter(record => record.kind === 'review.waiting').length, 1)
  assert.ok(!audit.some(record => record.kind === 'review.failed'))
  await world.engine.featureReviewQueues.get(world.chain.chainId)
})

await checkAsync('OPT11: a feature verdict that arrives after the chain went on to its final review is only recorded', async () => {
  const world = gateWorld({ featureReview: true })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  world.local.update(world.chain.chainId, record => { record.status = 'reviewing' })
  const late = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'missing', findings: 'no code' }], summary: 'late', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(late.outcome, 'superseded', JSON.stringify(late))
  assert.equal(world.feature('F001').passes, true)
})

await checkAsync('a mismatch sends the feature back with the findings and wakes the head', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const followups = []
  world.oldAgent.followup = message => followups.push(message.content[0].text)
  const result = await world.tool('relay_review').execute({
    verdicts: [
      { id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' },
      { id: 'F002', verdict: 'mismatch', findings: 'SPEC asks for paging; src/list.js returns everything' },
    ],
    uncovered: ['SPEC: export as CSV'],
    summary: 'one feature differs, one requirement is missing', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.outcome, 'failed')
  assert.equal(world.status(), 'active')
  assert.equal(world.feature('F002').passes, false)
  assert.equal(world.feature('F002').verification, null)
  assert.match(world.feature('F002').notes, /\[review r1\] mismatch: SPEC asks for paging/)
  assert.equal(world.feature('F001').passes, true)
  assert.match(readFileSync(world.local.paths(world.chain.chainId).review, 'utf8'), /Round 1 — failed/)
  assert.match(world.local.readProgress(world.chain.chainId), /uncovered requirement — SPEC: export as CSV/)
  assert.ok(followups.some(text => /<relay_review_outcome>/.test(text) && /F002/.test(text) && /export as CSV/.test(text)))
  const chain = world.local.readChain(world.chain.chainId)
  assert.ok(chain.sessions.find(session => session.role === 'reviewer').retiredAt, 'the reviewer retires after submitting')
})

await checkAsync('K25: the review reads the finish evidence; all features matching with only uncovered requirements goes to a human, spends no round, and a rejection hands the gaps to the head', async () => {
  const world = gateWorld({ requireHumanFinish: false })
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done; Task 11 (live run and deploy) is not part of this chain' }, world.head)
  const prompt = world.calls.find(call => call.kind === 'prompt' && /<relay_review>/.test(call.text ?? ''))?.text ?? ''
  assert.match(prompt, /finish evidence \(their claim, not the design\): "all done; Task 11 \(live run and deploy\) is not part of this chain"/)
  assert.match(prompt, /explicitly leaves out of this chain .* is not uncovered/)
  const followups = []
  world.oldAgent.followup = message => followups.push(message.content[0].text)
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    uncovered: ['Task 11 live run'],
    summary: 'built as designed; one requirement has no feature', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.outcome, 'uncovered')
  await finalRunSettled(world)
  assert.equal(world.status(), 'awaiting_acceptance', 'a human decides, although requireHumanFinish is off')
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.review.failedRounds, 0, 'no review round is spent')
  assert.deepEqual(chain.review.uncovered, ['Task 11 live run'], 'the panel shows the gaps')
  assert.equal(world.feature('F001').passes, true)
  assert.equal(world.feature('F002').passes, true)
  assert.match(world.local.readProgress(world.chain.chainId), /uncovered requirement, for a human to judge — Task 11 live run/)
  assert.equal(followups.length, 0, 'the head is not sent back to work')
  world.remote.rejectChain(world.chain.chainId, 'Task 11 is in scope after all')
  assert.equal(world.status(), 'active')
  assert.ok(followups.some(text => /<relay_review_outcome>/.test(text) && /Task 11 is in scope after all/.test(text) && /- Task 11 live run/.test(text)), JSON.stringify(followups))
})

await checkAsync('an all-match review waits for a human; only the panel confirms it done', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'built as designed', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.outcome, 'passed')
  await finalRunSettled(world)
  assert.equal(world.status(), 'awaiting_acceptance')
  const again = await world.tool('relay_finish').execute({ evidence: 'really done' }, world.head)
  assert.equal(again.ok, false)
  assert.match(again.message, /awaiting_acceptance/)
  assert.throws(() => world.engine.setPaused({ chainId: world.chain.chainId, paused: true }), /confirm or reject/)
  world.remote.acceptChain(world.chain.chainId)
  assert.equal(world.status(), 'done')
  const finished = world.local.readAudit(world.chain.chainId, 80).find(record => record.kind === 'chain.finished')
  assert.equal(finished.actor, 'human')
})

await checkAsync('a human rejection needs a reason and sends the chain back with it', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 'ok', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  await finalRunSettled(world)
  assert.throws(() => world.remote.rejectChain(world.chain.chainId, '  '), /needs a reason/)
  const followups = []
  world.oldAgent.followup = message => followups.push(message.content[0].text)
  world.remote.rejectChain(world.chain.chainId, 'the export button is missing')
  assert.equal(world.status(), 'active')
  assert.equal(world.local.readChain(world.chain.chainId).review.round, 0, 'a human look restarts the review budget')
  assert.ok(followups.some(text => /A human rejected/.test(text) && /export button/.test(text)))
})

await checkAsync('after the review budget is spent the chain goes to a human instead of another round', async () => {
  const world = gateWorld({ maxReviewRounds: 1 })
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'missing', findings: 'no code for it' }],
    summary: 'one missing', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  const pass = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  assert.equal(pass.ok, true)
  const creates = world.calls.filter(call => call.kind === 'create').length
  const result = await world.tool('relay_finish').execute({ evidence: 'fixed' }, world.head)
  assert.equal(result.status, 'awaiting_acceptance')
  assert.equal(result.reviewLimitReached, true)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, creates, 'no further review session')
})

await checkAsync('without a way to open sessions the review is skipped visibly and a human still decides', async () => {
  const world = gateWorld()
  await passAll(world)
  const controller = world.engine.ctx.get('sessionController')
  const services = world.engine.ctx
  world.engine.ctx = { ...services, get: name => (name === 'sessionController' ? undefined : services.get(name)) }
  const result = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(result.review.started, false)
  assert.equal(world.status(), 'awaiting_acceptance')
  assert.equal(world.local.readChain(world.chain.chainId).review.skipped, 'unavailable')
  world.engine.ctx = services
  assert.ok(controller !== undefined)
})

await checkAsync('pausing a review cancels it and retires the reviewer', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.review.outcome, 'cancelled')
  assert.ok(chain.sessions.find(session => session.role === 'reviewer').retiredAt)
  const late = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 'late', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(late.ok, false, 'a cancelled reviewer cannot submit')
})

await checkAsync('a review session that fails to start pauses the chain and the panel can restart it', async () => {
  const world = gateWorld()
  await passAll(world)
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create
  controller.create = async () => { throw new Error('no capacity') }
  const result = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(result.review.started, false)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'review-failed')
  controller.create = create
  const restarted = await world.remote.restartReview(world.chain.chainId)
  assert.equal(restarted.started, true)
  assert.equal(world.status(), 'reviewing')
})

await checkAsync('a final reviewer aborted by its parent pauses the chain as review-failed and shows a restart to-do', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const before = world.local.readChain(world.chain.chainId)
  assert.equal(before.status, 'reviewing')
  const reviewerId = before.review.sessionId
  assert.equal(reviewerId, 'session-new')
  assert.equal(world.engine.reviewerStopped(reviewerId, { kind: 'aborted', reason: { kind: 'parent' } }), true)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError, /review session ended without a verdict/)
  assert.match(chain.lastError, /aborted by its parent session/)
  assert.equal(chain.review.outcome, null, 'no verdict was submitted')
  const reviewer = chain.sessions.find(session => session.sessionId === reviewerId)
  assert.equal(reviewer.retireReason, 'review-failed')
  assert.ok(reviewer.retiredAt, 'the reviewer is retired')
  assert.ok(world.engine.audit(chain.chainId).some(record => record.kind === 'review.failed' && record.detail.sessionId === reviewerId))
  const items = waitingItems(world.engine.status(), {
    detail: chainId => world.engine.detail(chainId),
    headGone: () => false,
    resumeOf: () => null,
    canSay: () => false,
  })
  const todo = items.find(item => item.kind === 'review' && item.chainId === chain.chainId)
  assert.ok(todo, JSON.stringify(items))
  assert.equal(todo.action.type, 'restart-review')
  assert.match(todo.text, /aborted by its parent session/)
  // The panel's restart opens a fresh review, and the old session ending again changes nothing.
  const restarted = await world.remote.restartReview(chain.chainId)
  assert.equal(restarted.started, true)
  assert.equal(world.status(), 'reviewing')
  assert.equal(world.engine.reviewerStopped(reviewerId, { kind: 'aborted', reason: { kind: 'parent' } }), false)
  assert.equal(world.status(), 'reviewing')
})

await checkAsync('a final reviewer that stops without a verdict is handled; one that submitted is left alone', async () => {
  const stopped = gateWorld()
  await passAll(stopped)
  await stopped.tool('relay_finish').execute({ evidence: 'all done' }, stopped.head)
  const stoppedId = stopped.local.readChain(stopped.chain.chainId).review.sessionId
  assert.equal(stopped.engine.reviewerStopped(stoppedId, { kind: 'completed' }), true)
  assert.equal(stopped.local.readChain(stopped.chain.chainId).status, 'paused')
  assert.match(stopped.local.readChain(stopped.chain.chainId).lastError, /turn ended without submitting a verdict/)

  const submitted = gateWorld()
  await passAll(submitted)
  await submitted.tool('relay_finish').execute({ evidence: 'all done' }, submitted.head)
  const reviewId = submitted.local.readChain(submitted.chain.chainId).review.sessionId
  const verdict = await submitted.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'built as designed',
    requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: submitted.newAgent })
  assert.equal(verdict.outcome, 'passed')
  await finalRunSettled(submitted)
  // DSH cancels the reviewer's turn once the verdict is in: that turn/end must not turn the delivery into a failure.
  assert.equal(submitted.engine.reviewerStopped(reviewId, { kind: 'aborted', reason: { kind: 'hook', reason: 'review submitted' } }), false)
  assert.equal(submitted.status(), 'awaiting_acceptance')
  assert.equal(submitted.local.readChain(submitted.chain.chainId).pausedBy ?? null, null)
})

await checkAsync('a split review part that stops without a verdict pauses the chain and lets the other reviewers go', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const chain = world.local.readChain(world.chain.chainId)
  const mainId = chain.review.sessionId
  const partId = 'session-part'
  world.local.update(chain.chainId, (record) => {
    record.review.parts = [{ index: 0, features: ['F001'], sessionId: partId }]
    record.sessions.push({ sessionId: partId, role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null, reviewRound: 1, reviewPart: 0 })
  })
  world.engine.members.set(partId, { chainId: chain.chainId, truthDir: world.local.truthDir })
  assert.equal(world.engine.reviewerStopped(partId, { kind: 'aborted', reason: { kind: 'parent' } }), true)
  const paused = world.local.readChain(chain.chainId)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pausedBy, 'review-failed')
  assert.match(paused.lastError, /review part 1 ended without a verdict/)
  for (const id of [mainId, partId]) {
    const entry = paused.sessions.find(session => session.sessionId === id)
    assert.equal(entry.retireReason, 'review-failed')
    assert.ok(entry.retiredAt, `${id} is retired`)
  }
  assert.ok(world.engine.audit(chain.chainId).some(record => record.kind === 'review.failed' && record.detail.part === 1))
})

// ---- Fixes from the branch review ----

check('a copy of the chain directory in another truth directory is not the sealed chain', () => {
  const world = sealedWorld()
  const otherRoot = mkdtempSync(join(tmpdir(), 'relay-copy-ws-'))
  const copy = world.engine.attach(ChainStore.forCwd(otherRoot))
  copy.ensureRoot()
  const target = copy.paths(world.chain.chainId).dir
  mkdirSync(target, { recursive: true })
  for (const name of ['relay.json', 'features.json', 'PLAN.md']) {
    writeFileSync(join(target, name), readFileSync(join(world.paths.dir, name)))
  }
  writeFileSync(join(copy.truthDir, 'index.json'), JSON.stringify({ version: 1, chains: [world.chain.chainId] }))
  assert.equal(copy.readChain(world.chain.chainId), undefined, 'the copy must not be read as the chain')
  assert.equal(copy.readFeatures(world.chain.chainId), undefined)
  // The seal stays with the original, so a later forgery there is still caught.
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  assert.equal(world.local.readFeatures(world.chain.chainId).features[0].passes, false)
  assert.notEqual(world.engine.guard.tamperOf(world.chain.chainId), null)
})

check('a differently cased spelling of the truth directory is the same directory on Windows', () => {
  if (process.platform !== 'win32') return
  const world = sealedWorld()
  const flipped = world.local.truthDir.replace(/^[A-Za-z]/, letter => (letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()))
  const other = world.engine.attach(new ChainStore(flipped))
  const raw = JSON.parse(readFileSync(world.paths.chain, 'utf8'))
  raw.status = 'awaiting_acceptance'
  writeFileSync(world.paths.chain, JSON.stringify(raw))
  assert.equal(other.readChain(world.chain.chainId).status, 'active', 'a case variant must not skip the comparison')
  assert.notEqual(world.engine.guard.tamperOf(world.chain.chainId), null)
})

await checkAsync('the head cannot cancel its own review; a cancelled review does not use up the budget', async () => {
  const world = gateWorld({ maxReviewRounds: 1 })
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const byModel = await world.tool('relay_control').execute({ action: 'pause' }, world.head)
  assert.equal(byModel.ok, false)
  assert.equal(byModel.code, 'chain_under_review')
  assert.equal(world.status(), 'reviewing')
  for (let round = 0; round < 3; round += 1) {
    world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
    world.engine.setPaused({ chainId: world.chain.chainId, paused: false })
    const again = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
    assert.equal(again.status, 'reviewing', `cancelled rounds must not count (round ${round + 1}): ${JSON.stringify(again)}`)
  }
})

check('in a relay chain a SPEC.md written after the freeze is tampering', () => {
  const world = sealedWorld()
  assert.equal(existsSync(world.paths.spec), false)
  writeFileSync(world.paths.spec, '# SPEC\n\nwhatever was built\n')
  world.local.readChain(world.chain.chainId)
  assert.deepEqual(world.engine.guard.tamperOf(world.chain.chainId).files, ['SPEC.md'])
  world.engine.resolveTamper({ chainId: world.chain.chainId, action: 'restore' })
  assert.equal(existsSync(world.paths.spec), false, 'restoring an absent document removes it')
})

await checkAsync('a command that exits but leaves a process holding its output still reports its exit code', async () => {
  // Outside ./tmp.mjs's root: the orphan keeps this directory as its cwd after the process exits,
  // which on Windows would stop the root from being removed.
  const dir = mkdtempSync(join(osTmpdir(), 'relay-orphan-'))
  const child = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true }); c.unref(); require('fs').writeFileSync('orphan.pid', String(c.pid))"
  writeFileSync(join(dir, 'orphan.cjs'), `${child}\nconsole.log('done')\n`)
  const { runVerifyCommand } = await import('../lib/verify.js')
  const started = Date.now()
  const run = await runVerifyCommand('node orphan.cjs', { cwd: dir, timeoutMs: 8000 })
  assert.equal(run.exitCode, 0, JSON.stringify(run))
  assert.equal(run.timedOut, false)
  assert.ok(Date.now() - started < 6000, `the run must end soon after the exit, took ${Date.now() - started}ms`)
  // B5: the orphan is ended and its directory removed, so no run leaves a relay-orphan-* behind.
  const pid = Number(readFileSync(join(dir, 'orphan.pid'), 'utf8'))
  try { process.kill(pid) } catch { /* already gone */ }
  for (let end = Date.now() + 5000; Date.now() < end;) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  assert.equal(existsSync(dir), false, 'the orphan\'s directory is gone')
})

await checkAsync('K31: a verify written the way the model\'s Bash tool runs it (VAR=x prefix, test -f, $VAR) passes; on Windows it runs in Git Bash and says so', async () => {
  const { runVerifyCommand, findGitBash } = await import('../lib/verify.js')
  const dir = mkdtempSync(join(tmpdir(), 'relay-posix-'))
  writeFileSync(join(dir, 'there.txt'), 'x')
  const run = await runVerifyCommand(`FLAG=on node -e "process.exit(process.env.FLAG === 'on' ? 0 : 3)" && test -f there.txt && test -n "$FLAG$PATH"`, { cwd: dir, timeoutMs: 30000 })
  if (process.platform === 'win32' && findGitBash() === null) {
    assert.equal(run.shell, 'cmd.exe')
    return
  }
  assert.equal(run.exitCode, 0, JSON.stringify(run))
  assert.equal(run.shell, process.platform === 'win32' ? 'git-bash' : 'sh')
  const missing = await runVerifyCommand('test -f nope.txt', { cwd: dir, timeoutMs: 30000 })
  assert.equal(missing.exitCode, 1, 'a failing test still fails')
})

await checkAsync('K11: stopping the verify runs (relayd stopping) kills a running command and what it started; the run reports a failure', async () => {
  const { runVerifyCommand, stopVerifyRuns } = await import('../lib/verify.js')
  const dir = mkdtempSync(join(osTmpdir(), 'relay-k11-'))
  writeFileSync(join(dir, 'tree.cjs'), "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })\nrequire('fs').writeFileSync('grandchild.pid', String(c.pid))\nsetTimeout(() => {}, 60000)\n")
  const began = Date.now()
  const pending = runVerifyCommand('node tree.cjs', { cwd: dir, timeoutMs: 120000 })
  for (let end = Date.now() + 15000; Date.now() < end && !existsSync(join(dir, 'grandchild.pid'));) await new Promise(resolve => setTimeout(resolve, 100))
  const grandchild = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'))
  stopVerifyRuns()
  const run = await pending
  assert.notEqual(run.exitCode, 0)
  assert.ok(Date.now() - began < 30000, 'it did not wait for the command')
  const alive = () => { try { process.kill(grandchild, 0); return true } catch { return false } }
  for (let end = Date.now() + 5000; Date.now() < end && alive();) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(alive(), false, 'what the command started is gone too')
})

await checkAsync('K9: relayd\'s start sweeps verify and session temporary directories a day old, and leaves newer ones and others alone', async () => {
  const { sweepStaleTemp } = await import('../lib/verify.js')
  const old = mkdtempSync(join(osTmpdir(), 'relay-verify-'))
  const oldSession = mkdtempSync(join(osTmpdir(), 'relay-session-'))
  const fresh = mkdtempSync(join(osTmpdir(), 'relay-verify-'))
  const other = mkdtempSync(join(osTmpdir(), 'relay-other-'))
  writeFileSync(join(old, 'x'), 'x')
  const dayAgo = new Date(Date.now() - 25 * 60 * 60_000)
  for (const path of [old, oldSession, other]) utimesSync(path, dayAgo, dayAgo)
  assert.ok(await sweepStaleTemp() >= 2)
  assert.equal(existsSync(old), false)
  assert.equal(existsSync(oldSession), false)
  assert.equal(existsSync(fresh), true)
  assert.equal(existsSync(other), true)
  rmSync(fresh, { recursive: true, force: true })
  rmSync(other, { recursive: true, force: true })
})

await checkAsync('a verify command gets a temporary directory of its own that is removed after the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tmpenv-'))
  writeFileSync(join(dir, 'leave.cjs'), "const os = require('os'), fs = require('fs'), path = require('path')\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'left-'))\nfs.writeFileSync(path.join(d, 'x'), 'x')\nconsole.log('TMPDIR=' + d)\n")
  const { runVerifyCommand } = await import('../lib/verify.js')
  const run = await runVerifyCommand('node leave.cjs', { cwd: dir, timeoutMs: 8000 })
  assert.equal(run.exitCode, 0, JSON.stringify(run))
  const left = /TMPDIR=(.+)/.exec(run.outputTail)?.[1].trim()
  assert.ok(left, run.outputTail)
  assert.notEqual(join(left, '..'), join(osTmpdir()), `the command wrote straight into the system temp directory: ${left}`)
  assert.equal(existsSync(left), false, `${left} survived the run`)
})

await checkAsync('verify output keeps non-ASCII text intact across split UTF-8 chunks and Windows console-code-page programs', async () => {
  const { runVerifyCommand } = await import('../lib/verify.js')
  const dir = mkdtempSync(join(tmpdir(), 'relay-encoding-'))
  const text = '中文输出-登录失败'
  const utf8 = await runVerifyCommand(`node -e "process.stdout.write('${text}')"`, { cwd: dir, timeoutMs: 30000 })
  assert.equal(utf8.exitCode, 0)
  assert.equal(utf8.outputTail, text, 'UTF-8 output stays readable')
  writeFileSync(join(dir, 'split.cjs'), `const b=Buffer.from('${text}'); for (const x of b) process.stdout.write(Buffer.from([x]))\n`)
  const split = await runVerifyCommand('node split.cjs', { cwd: dir, timeoutMs: 30000 })
  assert.equal(split.outputTail, text, 'a multi-byte character split across chunks is not replaced')
  if (process.platform === 'win32') {
    let codePage = 0
    try { codePage = Number((execFileSync('chcp.com', [], { encoding: 'buffer', windowsHide: true }).toString('latin1').match(/\d+/) ?? ['0'])[0]) } catch {}
    if ([936, 54936, 65001].includes(codePage)) {
      const ps = await runVerifyCommand(`powershell -NoProfile -Command "Write-Output '${text}'"`, { cwd: dir, timeoutMs: 30000 })
      assert.equal(ps.exitCode, 0)
      assert.equal(ps.outputTail.trim(), text, 'Windows console-code-page output (GBK) is decoded, not garbled')
    }
  }
})

check('a second seal store over the same home sees what the first one wrote', () => {
  const world = sealedWorld()
  const home = world.engine.seals.dir.replace(/[\\/]seals$/, '')
  const reloaded = new RelayEngine(world.engine.ctx, world.engine.config, {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals: new SealStore(home),
  })
  const second = reloaded.storeFor(world.local.truthDir)
  assert.equal(second.readChain(world.chain.chainId).status, 'active')
  // The old instance keeps writing (an in-flight task of a replaced engine).
  world.local.update(world.chain.chainId, record => { record.lastError = 'from the old instance' })
  assert.equal(second.readChain(world.chain.chainId).lastError, 'from the old instance')
  assert.equal(reloaded.guard.tamperOf(world.chain.chainId), null, 'a write by another instance is not tampering')
  reloaded.dispose()
})

check('a verification record or acceptance written before the freeze does not survive it', () => {
  const world = fakeWorld({ pluginVerify: true })
  world.local.update(world.chain.chainId, record => { record.status = 'initializing' })
  world.local.writeFeatures(world.chain.chainId, {
    version: 1,
    objective: 'engine objective',
    features: [{
      id: 'F001', title: 'a', passes: true, verify: 'npm test', coverage: 'smoke',
      verification: { command: 'npm test', exitCode: 0 }, acceptedBy: 'human', acceptedAt: new Date().toISOString(),
    }],
  })
  world.engine.checkpoint({ agent: world.oldAgent, note: 'list ready' })
  const feature = world.local.readFeatures(world.chain.chainId).features[0]
  assert.equal(feature.passes, false)
  assert.equal(feature.verification, null)
  assert.equal(feature.acceptedBy, null)
  assert.equal(feature.acceptedAt, null)
})

await checkAsync('approving a command covers the features it was shown for, not features added later', async () => {
  const world = gateWorld()
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F003', title: 'third', verify: FLAG_CMD }], reason: 'found later' })
  const reuse = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true }] }, world.head)
  assert.equal(reuse.code, 'verify_unapproved', 'a new use of an approved command needs its own approval')
  const listed = world.engine.detail(world.chain.chainId).commands.find(entry => entry.command === FLAG_CMD)
  assert.deepEqual(listed.uses, ['F001', 'F002', 'F003'])
  assert.equal(listed.approved, false)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const ok = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true }] }, world.head)
  assert.equal(ok.ok, true, JSON.stringify(ok))
})

await checkAsync('a verify added with the passing checkpoint is recorded first, so the panel has something to approve', async () => {
  const world = gateWorld()
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F003', title: 'third' }], reason: 'found while testing' })
  const command = 'node -e "process.exit(0)"'
  const refused = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true, verify: command }] }, world.head)
  assert.equal(refused.code, 'verify_unapproved')
  // The command reaches the feature before approval is checked: a command that only lived in
  // the call could never be listed for the human, so the checkpoint could never move.
  assert.equal(world.feature('F003').verify, command)
  assert.equal(world.feature('F003').passes, false)
  const detail = world.engine.detail(world.chain.chainId)
  assert.deepEqual(detail.missingVerify, [])
  const listed = detail.commands.find(entry => entry.command === command)
  assert.ok(listed !== undefined, 'the command must be listed for approval')
  assert.equal(listed.approved, false)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'feature.verify-set'))
  world.remote.approveCommands(world.chain.chainId, [command])
  const ok = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F003', passes: true }] }, world.head)
  assert.equal(ok.ok, true, JSON.stringify(ok))
})

check('a failed seal write puts the previous truth file back instead of reading as tampering', () => {
  const world = gateWorld()
  const paths = world.local.paths(world.chain.chainId)
  const relayBefore = readFileSync(paths.chain, 'utf8')
  const featuresBefore = readFileSync(paths.features, 'utf8')
  const guard = world.engine.guard
  const sealChain = guard.sealChain
  const sealFeatures = guard.sealFeatures
  guard.sealChain = () => { throw new Error('the host seal is read-only') }
  guard.sealFeatures = () => { throw new Error('the host seal is read-only') }
  try {
    assert.throws(
      () => world.local.update(world.chain.chainId, (record) => { record.lastError = 'never lands' }),
      error => error instanceof RelayError && error.code === RELAY_CODES.io,
    )
    assert.throws(
      () => world.engine.checkpoint({ agent: world.oldAgent, features: [{ id: 'F001', notes: 'never lands' }] }),
      error => error instanceof RelayError && error.code === RELAY_CODES.io,
    )
  } finally {
    guard.sealChain = sealChain
    guard.sealFeatures = sealFeatures
  }
  assert.equal(readFileSync(paths.chain, 'utf8'), relayBefore, 'the previous chain bytes must be back')
  assert.equal(readFileSync(paths.features, 'utf8'), featuresBefore, 'the previous feature bytes must be back')
  assert.equal(world.engine.guard.tamperOf(world.chain.chainId), null, 'a failed plugin write is not tampering')
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
})

check('a chain under review refuses reclaims, coverage changes and a blocker that would pause it', () => {
  const world = sealedWorld()
  world.local.update(world.chain.chainId, (record) => {
    record.status = 'reviewing'
    record.review = { round: 1, sessionId: null }
    record.sessions.push({ sessionId: 'session-new', role: 'worker', index: 1, joinedAt: new Date().toISOString() })
  })
  assert.throws(
    () => world.engine.reclaimDelegation({ agent: world.oldAgent, sessionId: 'session-new' }),
    error => error.code === 'chain_under_review',
  )
  assert.throws(
    () => world.engine.acceptCoverage({ chainId: world.chain.chainId, featureId: 'F001', accepted: true }),
    error => error.code === 'chain_under_review',
  )
  // The blocker is recorded, but leaving the review stays the panel's decision.
  world.engine.recordBlocker(world.local, world.chain.chainId, { kind: 'external', who: 'human', action: 'look at it' })
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'reviewing')
  assert.equal(chain.blocker.kind, 'external')
})

check('finishing is refused while a handoff is opening the next session', () => {
  const world = gateWorld()
  world.engine.busyChains.add(world.chain.chainId)
  try {
    assert.throws(
      () => world.engine.finishGate({ agent: world.oldAgent }),
      error => error instanceof RelayError && error.code === RELAY_CODES.busy,
    )
  } finally {
    world.engine.busyChains.delete(world.chain.chainId)
  }
})

await checkAsync('a lost fingerprint is rebuilt from the seal instead of resetting every pass', async () => {
  const world = gateWorld()
  await passAll(world)
  assert.equal(world.feature('F001').passes, true)
  world.engine.fingerprints.remove(world.chain.chainId)
  assert.equal(world.engine.fingerprints.get(world.chain.chainId), undefined)
  world.engine.checkpoint({ agent: world.oldAgent, note: 'carry on' })
  assert.equal(world.feature('F001').passes, true, 'a cleaned host home must not undo a pass')
  assert.equal(world.engine.fingerprints.get(world.chain.chainId).features.length, 2)
  assert.ok(world.local.readAudit(world.chain.chainId, 50).some(record => record.kind === 'features.fingerprint-restored'))
})

check('the status projection reports a review and a tamper, not just status active', () => {
  const world = sealedWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const read = () => registered.get('relay_status').execute({ chainId: world.chain.chainId }, {})
  const clean = read()
  assert.equal(clean.chains[0].review, null)
  assert.equal(clean.chains[0].tamper, null)
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  world.local.readFeatures(world.chain.chainId)
  const tampered = read()
  assert.deepEqual(tampered.chains[0].tamper.files, ['features.json'])
})

await checkAsync('an idle head of a chain under review pauses its goal', async () => {
  const world = sealedWorld()
  const goals = world.engine.ctx.get('goals')
  const states = new Map([['session-old', 'active']])
  goals.get = agent => (states.has(agent.id)
    ? { id: `goal-${agent.id}`, revision: 1, phase: states.get(agent.id), activation: 'armed' }
    : undefined)
  goals.pause = (agent) => { states.set(agent.id, 'paused') }
  world.local.update(world.chain.chainId, (record) => {
    record.status = 'reviewing'
    record.review = { round: 1, sessionId: null }
  })
  await world.engine.evaluate(world.oldAgent)
  assert.equal(states.get('session-old'), 'paused', 'a review must not keep driving its head')
})

await checkAsync('a chain finished while its head was away completes its goal on the next idle evaluation', async () => {
  const world = sealedWorld()
  const goals = world.engine.ctx.get('goals')
  const states = new Map([['session-old', 'active']])
  goals.get = agent => (states.has(agent.id)
    ? { id: 'goal-seeded', revision: 1, phase: states.get(agent.id), activation: 'armed' }
    : undefined)
  goals.complete = (agent) => { states.set(agent.id, 'complete') }
  world.local.update(world.chain.chainId, (record) => {
    record.status = 'done'
    record.sessions[0].goalId = 'goal-seeded'
  })
  await world.engine.evaluate(world.oldAgent)
  assert.equal(states.get('session-old'), 'complete')
})

await checkAsync('a worker cannot park a verify command on a feature it does not own', async () => {
  const world = gateWorld()
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F003', title: 'third' }], reason: 'found while testing' })
  const workerAgent = {
    id: 'session-worker',
    session: { id: 'session-worker', header: { cwd: world.chain.cwd }, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-worker', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  const agents = world.engine.ctx.get('agents')
  const get = agents.get
  agents.get = id => (id === 'session-worker' ? workerAgent : get(id))
  world.engine.members.set('session-worker', { chainId: world.chain.chainId, truthDir: world.local.truthDir })
  try {
    const result = await world.engine.verifyFeatures({
      agent: workerAgent,
      ids: ['F003'],
      overrides: new Map([['F003', 'node -e "process.exit(0)"']]),
    })
    assert.equal(result.ok, false)
    assert.equal(result.items[0].code, RELAY_CODES.workerReadOnly)
    assert.equal(world.feature('F003').verify, '', 'a worker must not write a command onto another feature')
  } finally {
    agents.get = get
    world.engine.members.delete('session-worker')
  }
})

await checkAsync('a checkpoint cannot replace an existing verify command', async () => {
  const world = gateWorld()
  const result = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true, verify: 'node -e "process.exit(0)"' }] }, world.head)
  assert.equal(result.code, 'verify_proposed')
  assert.equal(world.feature('F001').verify, FLAG_CMD, 'the recorded command stays')
  assert.equal(world.feature('F001').passes, false)
})

await checkAsync('P8: relay_lock through the tool: the second session waits, and gets the lock with a message when the holder hands off', async () => {
  const world = fakeWorld({})
  const asHead = { agent: world.oldAgent }
  const told = []
  const agents = world.engine.ctx.get('agents')
  const get = agents.get
  const head = world.local.readChain(world.chain.chainId).currentSessionId
  const other = { ...world.oldAgent, session: { ...world.oldAgent.session, id: 'session-lock-2' }, followup: message => told.push(message.content[0].text) }
  agents.get = id => (id === 'session-lock-2' ? other : get.call(agents, id))
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-lock-2', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: head })
  })
  world.engine.members.set('session-lock-2', { chainId: world.chain.chainId, truthDir: world.local.truthDir })
  try {
    const registered = new Map()
    registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
    const lock = registered.get('relay_lock')
    const first = await lock.execute({ action: 'acquire' }, asHead)
    assert.equal(first.held, true, JSON.stringify(first))
    const second = await lock.execute({ action: 'acquire' }, { agent: other })
    assert.equal(second.held, false)
    assert.match(second.message, /number 1 in the queue/)
    const store = world.engine.storeFor(world.local.truthDir)
    world.engine.record(store, world.chain.chainId, { kind: 'handoff.completed', actor: 'system', detail: { from: head, to: 'session-next' } })
    assert.match(told.join('\n'), /relay_lock_granted[\s\S]*"heavy" \(machine\) is yours/)
    const status = await lock.execute({ action: 'status' }, { agent: other })
    assert.equal(status.locks[0].holder, 'session-lock-2')
    assert.equal((await lock.execute({ action: 'acquire', name: 'bad name' }, { agent: other })).ok, false)
  } finally {
    agents.get = get
    world.engine.members.delete('session-lock-2')
    world.engine.locks.dispose()
  }
})

check('P5: a blocker, a closed head window, the continue limit and a delivery waiting for acceptance each raise a notice', () => {
  const world = fakeWorld({})
  const notices = []
  world.engine.onNotice = notice => notices.push(notice)
  const store = world.engine.storeFor(world.local.truthDir)
  world.engine.recordBlocker(store, world.chain.chainId, { kind: 'external', action: 'log in to the staging site' })
  world.engine.record(store, world.chain.chainId, { kind: 'chain.head-gone', actor: 'system', detail: {} })
  world.engine.record(store, world.chain.chainId, { kind: 'session.continue-limit', actor: 'system', detail: {} })
  world.engine.record(store, world.chain.chainId, { kind: 'chain.awaiting-acceptance', actor: 'system', detail: {} })
  world.engine.record(store, world.chain.chainId, { kind: 'feature.passed', actor: 'system', detail: {} })
  world.engine.recordBlocker(store, world.chain.chainId, null)
  assert.deepEqual(notices.map(notice => notice.kind), ['blocker', 'chain.head-gone', 'session.continue-limit', 'chain.awaiting-acceptance'])
  assert.equal(notices[0].detail.action, 'log in to the staging site')
  assert.equal(notices[0].chainId, world.chain.chainId)
})

check('a checkpoint with blocked=true and no blocker object pauses the chain and raises a blocker notice with its note', () => {
  const world = fakeWorld({})
  const notices = []
  world.engine.onNotice = notice => notices.push(notice)
  world.engine.checkpoint({ agent: world.oldAgent, blocked: true, note: 'need the staging password' })
  assert.equal(world.local.readChain(world.chain.chainId).status, 'paused')
  assert.deepEqual(notices.map(notice => [notice.kind, notice.detail.action]), [['blocker', 'need the staging password']])
  notices.length = 0
  world.engine.checkpoint({ agent: world.oldAgent, blocked: true, blocker: { kind: 'external', action: 'log in' }, note: 'x' })
  assert.deepEqual(notices.map(notice => notice.detail.action), ['log in'], 'a blocker object raises its own notice, not a second one')
})

check('DSH native usage: tokens and estimated CNY drive budgets; legacy reported cost and quota are ignored', () => {
  const world = fakeWorld({ maxChainTokens: 1000, maxChainCostCny: 0.01, inputCnyPerMillion: 10, cachedCnyPerMillion: 1, outputCnyPerMillion: 20, cooldownMs: 0 })
  const head = world.local.readChain(world.chain.chainId).currentSessionId
  // DSH reports token usage, never USD or subscription quota. Codex-only reports must do nothing.
  world.engine.noteUsage(head, { totalCostUsd: 500, rateLimit: { utilization: 1 } })
  let chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.tokens ?? 0, 0)
  assert.equal(chain.costUsd, undefined)
  assert.equal(chain.rateLimit, undefined)
  assert.equal(chain.blocker ?? null, null)
  world.engine.noteUsage(head, { breakdown: { uncachedInputTokens: 400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } })
  chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.tokens, 500)
  assert.equal(chain.estimates, undefined, 'new chains no longer write legacy USD estimates')
  assert.equal(world.engine.detail(chain.chainId).chain.estimatedCnyNano, 6000000, '0.006 yuan in nano-CNY')
  assert.equal(chain.blocker ?? null, null, 'estimated cost below the cap does not block')
  assert.equal(chain.costUsd, undefined, 'the old reported-total fields are removed on the DSH-native path')
  world.engine.noteUsage(head, { breakdown: { uncachedInputTokens: 600, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 } })
  chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.tokens, 800)
  assert.equal(chain.blocker?.kind, 'external')
  assert.match(chain.blocker.action, /DSH token 用量和配置单价估算/)
  assert.equal(chain.status, 'paused')
})

await checkAsync('P6: the approval list marks a script in the truth source shared by every feature with no test call; a script changed after approval asks again', async () => {
  const world = gateWorld()
  const store = world.engine.storeFor(world.local.truthDir)
  const script = join(store.truthDir, 'check.mjs')
  writeFileSync(script, "process.exit(process.argv[2] === 'issue' ? 0 : 1)\n")
  const command = `node ${relative(world.chain.cwd, script).split('\\').join('/')} issue`
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F003', title: 'third' }], reason: 'p6' })
  for (const id of ['F001', 'F002', 'F003']) world.local.patchFeatures(world.chain.chainId, [{ id, verify: command }], { humanVerify: true })
  const listed = () => world.remote.chainDetail(world.chain.chainId).commands.find(entry => entry.command === command)
  assert.deepEqual(listed().hints, ['inTruthDir', 'shared', 'noChecks'])
  world.remote.approveCommands(world.chain.chainId, [command])
  assert.equal(listed().approved, true)
  assert.equal(listed().scriptChanged, false)
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  // The script now says yes to anything: its approval was for what it read before.
  writeFileSync(script, 'process.exit(0)\n')
  assert.equal(listed().scriptChanged, true)
  assert.equal(listed().approved, false)
  // GitHub #29: a script still being written does not ask on every save; the human is asked once a run needs it.
  const waits = () => world.engine.humanWaits(world.local.readChain(world.chain.chainId), world.local.readFeatures(world.chain.chainId))
  assert.equal(listed().deferred, true)
  assert.deepEqual(listed().changedScripts, [relative(world.chain.cwd, script).split('\\').join('/')])
  assert.equal(waits().includes('commands'), false)
  writeFileSync(script, 'process.exit(1)\n')
  assert.equal(listed().deferred, true, 'another save still asks nothing')
  const again = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  assert.equal(again.code, 'verify_unapproved')
  assert.equal(listed().deferred, false)
  assert.equal(waits().includes('commands'), true)
  // Back to what was approved: the ask is forgotten, and the next edit is deferred again.
  writeFileSync(script, "process.exit(process.argv[2] === 'issue' ? 0 : 1)\n")
  assert.equal(listed().approved, true)
  writeFileSync(script, 'process.exit(0)\n')
  assert.equal(listed().deferred, true, 'the earlier ask does not make this edit ask at once')
  world.remote.approveCommands(world.chain.chainId, [command])
  assert.equal(listed().approved, true)
  // A command that runs the test suite gets no "no checks" hint.
  const { verifyHints } = await import('../lib/verify.js')
  assert.deepEqual(verifyHints({ command: 'npm test -- login', scripts: [], truthDir: store.truthDir, cwd: world.chain.cwd, uses: 1, total: 3 }), [])
})

await checkAsync('explicit chain trust: a trusted command keeps its approval when its test changes; untrusted still asks again', async () => {
  const world = gateWorld()
  const script = join(world.chain.cwd, 'trust-check.mjs')
  writeFileSync(script, 'process.exit(0)\n')
  const command = 'node trust-check.mjs'
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', verify: command }], { humanVerify: true })
  assert.throws(() => world.remote.approveCommands(world.chain.chainId, [command], undefined, 'yes'), /trust must be a boolean/)
  world.remote.approveCommands(world.chain.chainId, [command], undefined, true)
  await world.engine.verifyIdle(world.chain.chainId)
  const listed = () => world.engine.commandsOf(world.chain.chainId, world.local.readFeatures(world.chain.chainId)).commands.find(entry => entry.command === command)
  assert.equal(listed().approved, true)
  assert.equal(listed().trusted, true)
  assert.equal(world.engine.guard.trustedCommands(world.chain.chainId)[command], true)
  assert.equal(world.engine.audit(world.chain.chainId).find(record => record.kind === 'commands.approved')?.detail?.approvals?.find(item => item.command === command)?.trusted, true)
  // Editing the test file changes its hash, but the chain trust keeps the approval.
  writeFileSync(script, 'process.exit(0) // edited by the worker\n')
  assert.equal(listed().scriptChanged, false)
  assert.equal(listed().approved, true)
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(world.feature('F001').passes, true)
  // Without the explicit trust the same edit takes the approval back and the pass is refused.
  const plain = gateWorld()
  const plainScript = join(plain.chain.cwd, 'trust-check.mjs')
  writeFileSync(plainScript, 'process.exit(0)\n')
  plain.local.patchFeatures(plain.chain.chainId, [{ id: 'F001', verify: command }], { humanVerify: true })
  plain.remote.approveCommands(plain.chain.chainId, [command])
  await plain.engine.verifyIdle(plain.chain.chainId)
  writeFileSync(plainScript, 'process.exit(0) // edited\n')
  const plainListed = plain.engine.commandsOf(plain.chain.chainId, plain.local.readFeatures(plain.chain.chainId)).commands.find(entry => entry.command === command)
  assert.equal(plainListed.approved, false)
  assert.equal(plainListed.scriptChanged, true)
  assert.equal(plainListed.trusted, undefined)
  const refused = await plain.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, plain.head)
  assert.equal(refused.code, 'verify_unapproved', JSON.stringify(refused))
  // The flag lives in the host-side seal: a rebuilt engine sees it.
  const rebuilt = world.rebuild()
  try {
    assert.equal(rebuilt.guard.trustedCommands(world.chain.chainId)[command], true)
  } finally {
    rebuilt.dispose()
  }
})

await checkAsync('feature review re-review carries the previous findings and asks to check the fix first', async () => {
  const world = gateWorld({ featureReview: true })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const until = async (predicate) => { for (let i = 0; i < 300 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await until(() => world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const first = world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new')
  assert.equal(first.text.includes('Earlier reviews sent this feature back'), false, 'a first review has no previous findings')
  const failed = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'mismatch', findings: 'prior finding: the newline is not rendered' }], summary: 'differs', requirementsCheck: 'checked' }, { agent: world.newAgent })
  assert.equal(failed.ok, true, JSON.stringify(failed))
  await world.engine.featureReviewQueues.get(world.chain.chainId)
  const before = world.calls.length
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await until(() => world.calls.slice(before).some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const second = world.calls.slice(before).find(call => call.kind === 'prompt' && call.sessionId === 'session-new')
  assert.match(second.text, /Earlier reviews sent this feature back/)
  assert.ok(second.text.includes('prior finding: the newline is not rendered'))
  assert.match(second.text, /Check each of these first/)
})

await checkAsync('feature review: a match submitted after a feature file changed during review is stale and re-reviewed, not recorded', async () => {
  const world = gateWorld({ featureReview: true }, { features: [
    { id: 'F001', title: 'first', verify: FLAG_CMD, files: ['src/a.js'] },
    { id: 'F002', title: 'second', verify: FLAG_CMD, files: ['src/a.js'] },
  ] })
  const chainId = world.chain.chainId
  const git = (...args) => execFileSync('git', args, { cwd: world.chain.cwd, stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  mkdirSync(join(world.chain.cwd, 'src'), { recursive: true })
  writeFileSync(join(world.chain.cwd, 'src', 'a.js'), 'export const a = 1\n')
  git('add', 'src/a.js')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
  const until = async (predicate) => { for (let i = 0; i < 300 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  const started = () => world.engine.audit(chainId).filter(record => record.kind === 'feature-review.started' && record.detail.id === 'F001').length
  world.remote.approveCommands(chainId, [FLAG_CMD])
  await world.engine.verifyIdle(chainId)
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await until(() => started() === 1)
  writeFileSync(join(world.chain.cwd, 'src', 'a.js'), 'export const a = 2\n')
  const stale = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/a.js:1' }], summary: 'looks fine', requirementsCheck: 'checked' }, { agent: world.newAgent })
  assert.equal(stale.ok, true, JSON.stringify(stale))
  assert.equal(stale.outcome, 'stale')
  const audit = world.engine.audit(chainId)
  assert.ok(audit.some(record => record.kind === 'feature-review.stale' && record.detail.id === 'F001'))
  assert.equal(audit.some(record => record.kind === 'feature-review.passed' && record.detail.id === 'F001'), false)
  assert.equal(world.feature('F001').passes, true, 'a stale verdict neither passes nor reopens the feature')
  assert.equal(audit.some(record => record.kind === 'feature.reopened' && record.detail.id === 'F001'), false)
  await until(() => started() === 2)
  assert.equal(started(), 2, 'the stale verdict queues a fresh review of the current files')
})

await checkAsync('final review carries a feature only while the whole workspace code is unchanged since its feature review', async () => {
  const world = gateWorld({ featureReview: true }, { features: [
    { id: 'F001', title: 'first', verify: FLAG_CMD, files: ['src/a.js'] },
    { id: 'F002', title: 'second', verify: FLAG_CMD, files: ['src/b.js'] },
  ] })
  const chainId = world.chain.chainId
  const git = (...args) => execFileSync('git', args, { cwd: world.chain.cwd, stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  mkdirSync(join(world.chain.cwd, 'src'), { recursive: true })
  writeFileSync(join(world.chain.cwd, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(world.chain.cwd, 'src', 'b.js'), 'export const b = 1\n')
  git('add', 'src/a.js', 'src/b.js')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
  const until = async (predicate) => { for (let i = 0; i < 300 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  world.remote.approveCommands(chainId, [FLAG_CMD])
  await world.engine.verifyIdle(chainId)
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await until(() => world.engine.audit(chainId).some(record => record.kind === 'feature-review.started' && record.detail.id === 'F001'))
  const reviewed = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/a.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'fine', requirementsCheck: 'checked' }, { agent: world.newAgent })
  assert.equal(reviewed.outcome, 'match', JSON.stringify(reviewed))
  const carried = async () => world.engine.carriedReviews(world.local.readChain(chainId), world.local, world.local.readFeatures(chainId))
  assert.equal((await carried()).has('F001'), true, 'unchanged workspace lets the reviewed feature be carried')
  // Another feature changes a shared helper: F001's own files are untouched, but the code it was reviewed on changed.
  writeFileSync(join(world.chain.cwd, 'shared-helper.js'), 'export const shared = 2\n')
  assert.equal((await carried()).has('F001'), false, 'a shared file changed after the feature review: no carry')
})

await checkAsync('text-only verify: compound read-only checks are detected, a code-running part is not, and the detail exposes the flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-textonly-'))
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true })
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'a.md'), 'ok\n')
    writeFileSync(join(dir, 'scripts', 'check.mjs'), "import { readFileSync } from 'node:fs'\nif (!readFileSync('docs/a.md', 'utf8').includes('ok')) process.exit(1)\n")
    const compound = `node -e "const t=require('fs').readFileSync('docs/a.md','utf8');if(!t.includes('ok'))process.exit(1)" && node scripts/check.mjs`
    const scripts = verifyScripts(compound, dir)
    assert.equal(scripts.length, 1)
    assert.equal(textOnlyVerify(compound, scripts), true, 'a compound of inline read and read-only script is text-only')
    assert.equal(textOnlyVerify(`${compound} && git diff --check`, scripts), false, 'a part that is not read-only text checking makes it not text-only')
    writeFileSync(join(dir, 'scripts', 'check.mjs'), "import { readFileSync } from 'node:fs'\nimport { execSync } from 'node:child_process'\nexecSync('true')\nreadFileSync('docs/a.md','utf8')\n")
    assert.equal(textOnlyVerify(compound, verifyScripts(compound, dir)), false, 'a script that runs something is not text-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const docCmd = `node -e "const t=require('fs').readFileSync('docs/a.md','utf8');if(!t.includes('ok'))process.exit(1)"`
  const world = gateWorld({ featureReview: false }, { features: [
    { id: 'F001', title: 'doc check', verify: docCmd, files: ['docs/a.md'] },
    { id: 'F002', title: 'code', verify: FLAG_CMD },
  ] })
  mkdirSync(join(world.chain.cwd, 'docs'), { recursive: true })
  writeFileSync(join(world.chain.cwd, 'docs', 'a.md'), 'ok\n')
  world.remote.approveCommands(world.chain.chainId, [docCmd, FLAG_CMD])
  await world.engine.verifyIdle(world.chain.chainId)
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const detail = world.remote.chainDetail(world.chain.chainId)
  assert.equal(detail.features.find(feature => feature.id === 'F001').verifyTextOnly, true)
  assert.equal(detail.features.find(feature => feature.id === 'F002').verifyTextOnly, false)
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'verify.text-only' && record.detail.ids.includes('F001')))
})

await checkAsync('GitHub #29: a statusCheck no feature uses asks at once when its script changes: a wrap-up skips it, nothing else would ask', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-upkeep-'))
  writeFileSync(join(cwd, 'status.mjs'), 'process.exit(0)\n')
  const world = gateWorld({}, { statusCheck: `node ${join(cwd, 'status.mjs').split('\\').join('/')}` })
  const command = world.local.readFeatures(world.chain.chainId).statusCheck
  const listed = () => world.engine.commandsOf(world.chain.chainId, world.local.readFeatures(world.chain.chainId)).commands.find(entry => entry.command === command)
  world.remote.approveCommands(world.chain.chainId, [command])
  assert.equal(listed().approved, true)
  writeFileSync(join(cwd, 'status.mjs'), 'process.exit(1)\n')
  assert.equal(listed().scriptChanged, true)
  assert.equal(listed().deferred, false)
})

await checkAsync('OPT5: a pass whose verify only runs a truth-source script with no test or build is recorded as smoke, with the reason, for a human to accept', async () => {
  const world = gateWorld()
  const store = world.engine.storeFor(world.local.truthDir)
  const script = join(store.truthDir, 'check.mjs')
  writeFileSync(script, "process.exit(process.argv[2] === 'issue' ? 0 : 1)\n")
  const command = `node ${relative(world.chain.cwd, script).split('\\').join('/')} issue`
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', verify: command }], { humanVerify: true })
  world.remote.approveCommands(world.chain.chainId, [command, FLAG_CMD])
  const result = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true, coverage: 'full' }, { id: 'F002', passes: true }] }, world.head)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.coverageCapped, [{ id: 'F001', reason: 'self-proof' }])
  assert.match(result.coverageCappedNote, /self-proof/)
  assert.equal(world.feature('F001').coverage, 'smoke')
  assert.equal(world.feature('F002').coverage, 'full', 'a command that runs the code keeps what the session claimed')
  assert.equal(world.local.readChain(world.chain.chainId).coverageCaps.F001, 'self-proof')
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'coverage.capped' && record.detail.id === 'F001'))
  const detail = world.remote.chainDetail(world.chain.chainId).features.find(feature => feature.id === 'F001')
  assert.equal(detail.coverageCap, 'self-proof')
  // Reopened, its command changed to one that runs the code, passed again: the old reason is gone.
  world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', passes: false, verification: null, verify: FLAG_CMD }], { humanVerify: true })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  const again = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(world.local.readChain(world.chain.chainId).coverageCaps.F001, undefined)
  // OPT16: and the smoke the capped pass left is gone: back to full, as the session claimed nothing else.
  assert.equal(world.feature('F001').coverage, 'full')
})

await checkAsync('OPT15: a feature review relayd no longer waits on (it restarted) is let go at the next checkpoint and its feature reviewed again', async () => {
  const world = gateWorld({ featureReview: true })
  const controller = world.engine.ctx.get('sessionController')
  const retired = []
  controller.retire = id => retired.push(id)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  world.engine.config.featureReview = false
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  world.engine.config.featureReview = true
  // As left by a relayd that restarted: an open feature reviewer nobody waits on.
  world.local.update(world.chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-orphan', role: 'reviewer', featureReview: 'F001', index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null })
  })
  await world.tool('relay_checkpoint').execute({ note: 'still going' }, world.head)
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-orphan').retireReason, 'feature-review-orphaned')
  assert.ok(retired.includes('session-orphan'))
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new').text, /Feature F001/)
})

await checkAsync('kadda F004: a feature review a relayd restart carried over and that still runs is kept with its verdict; one that does not run is closed', async () => {
  const world = gateWorld({ featureReview: true })
  const controller = world.engine.ctx.get('sessionController')
  // session-new runs the prompt the restart sent again; session-idle runs nothing.
  controller.busy = id => id === 'session-new'
  const opened = []
  controller.create = async (request) => { opened.push(request); return { sessionId: 'session-fresh' } }
  const closed = []
  const get = world.engine.ctx.get
  world.engine.ctx.get = name => name !== 'agents' ? get(name) : { get: id => (id === 'session-idle' ? { retire: () => closed.push(id) } : id === 'session-new' ? { ...world.newAgent, retire: () => closed.push(id) } : get('agents').get(id)) }
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  world.engine.config.featureReview = false
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }, { id: 'F002', passes: true }] }, world.head)
  world.engine.config.featureReview = true
  world.local.update(world.chain.chainId, record => {
    for (const [sessionId, featureReview] of [['session-new', 'F001'], ['session-idle', 'F002']]) {
      record.sessions.push({ sessionId, role: 'reviewer', featureReview, index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null })
    }
  })
  await world.tool('relay_checkpoint').execute({ note: 'still going' }, world.head)
  const sessions = world.local.readChain(world.chain.chainId).sessions
  assert.equal(sessions.find(session => session.sessionId === 'session-new').retiredAt ?? null, null, 'the running review is kept')
  assert.ok(world.engine.featureReviewWaits.has('session-new'))
  assert.equal(sessions.find(session => session.sessionId === 'session-idle').retireReason, 'feature-review-orphaned')
  assert.deepEqual(closed, ['session-idle'], 'the one that runs nothing is closed; the kept one is not')
  assert.ok(world.engine.audit(world.chain.chainId, 50).some(record => record.kind === 'feature-review.adopted' && record.detail.id === 'F001'))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(opened.length, 1, 'only F002 is reviewed again, not F001')
  assert.equal(opened[0].cwd, world.chain.cwd)
  const result = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }], summary: 'fine', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(world.engine.featureReviewWaits.has('session-new'), false)
  assert.deepEqual(closed, ['session-idle', 'session-new'], 'the idle reviewer is let go, and the reviewer that gave its verdict has its turn cancelled')
})

await checkAsync('OPT11: a feature review whose session opened after the chain went on to its final review is let go, not started', async () => {
  const world = gateWorld({ featureReview: true })
  const controller = world.engine.ctx.get('sessionController')
  const retired = []
  controller.retire = id => retired.push(id)
  controller.create = async () => {
    world.local.update(world.chain.chainId, record => { record.status = 'reviewing' })
    return { sessionId: 'session-late' }
  }
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await world.engine.featureReviewQueues.get(world.chain.chainId)
  assert.ok(!world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-late'))
  assert.equal(world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-late').retireReason, 'feature-review-superseded')
  assert.deepEqual(retired, ['session-late'])
})

await checkAsync('OPT6: an approved command is run once before the work; one that already passes is recorded, marked, and the head is told to propose a stricter one', async () => {
  // Each command of an approval takes a turn of its own in the queue, and the record of them the turn after the last.
  const trialsOf = ({ engine }) => {
    const runs = [], run = engine.baselineVerify
    engine.baselineVerify = function (...args) { const work = run.apply(this, args); runs.push(work); return work }
    return async () => { assert.equal(runs.length, 1); await Promise.all(runs) }
  }
  const world = gateWorld()
  const tried = trialsOf(world)
  const seen = []
  world.oldAgent.followup = text => seen.push(text)
  world.fail(true)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await tried()
  // The flag makes the command fail: it tells built from not built, so nothing is recorded.
  assert.equal(world.local.readChain(world.chain.chainId).greenBeforeWork ?? null, null)
  assert.equal(world.engine.audit(world.chain.chainId).filter(record => record.kind === 'verify.baseline').at(-1).detail.exitCode, 1)
  const other = gateWorld()
  const triedToo = trialsOf(other)
  const told = []
  other.oldAgent.followup = text => told.push(text)
  other.remote.approveCommands(other.chain.chainId, [FLAG_CMD])
  await triedToo()
  const green = other.local.readChain(other.chain.chainId).greenBeforeWork
  assert.deepEqual(Object.keys(green).sort(), ['F001', 'F002'])
  assert.equal(green.F001.command, FLAG_CMD)
  assert.ok(told.map(item => JSON.stringify(item)).some(text => text.includes('<relay_verify_green_before_work>') && text.includes('F001, F002')), JSON.stringify(told))
  assert.ok(other.remote.chainDetail(other.chain.chainId).features.every(feature => feature.greenBeforeWork?.command === FLAG_CMD))
  // Only reported: the pass keeps its coverage.
  const passed = await other.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, other.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(other.feature('F001').coverage, 'full')
})

await checkAsync('OPT8: unmerged group branches are test-merged with each other and the workspace; a new conflict is recorded once and told to the head, and one that went away is dropped', async () => {
  const world = fakeWorld({})
  const told = []
  world.oldAgent.followup = text => told.push(JSON.stringify(text))
  const cwd = world.local.readChain(world.chain.chainId).cwd
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  run('init', '-q')
  run('config', 'user.email', 't@example.com')
  run('config', 'user.name', 't')
  run('config', 'core.autocrlf', 'false')
  writeFileSync(join(cwd, 'team.txt'), 'one\n')
  run('add', 'team.txt')
  run('commit', '-q', '-m', 'start')
  for (const [branch, text] of [['g1', 'one from G1\n'], ['g2', 'one from G2\n']]) {
    run('checkout', '-q', '-b', branch)
    writeFileSync(join(cwd, 'team.txt'), text)
    run('commit', '-q', '-am', branch)
    run('checkout', '-q', '-')
  }
  world.local.update(world.chain.chainId, record => {
    record.mode = 'cluster'
    record.launchPlan = { groups: [], results: [
      { id: 'G1', launched: true, worktree: { branch: 'g1', path: cwd } },
      { id: 'G2', launched: true, worktree: { branch: 'g2', path: cwd } },
    ] }
  })
  await world.engine.probeClusterConflicts(world.chain.chainId)
  const conflicts = world.local.readChain(world.chain.chainId).earlyConflicts
  assert.deepEqual(conflicts.map(item => [item.between, item.files]), [[['G1', 'G2'], ['team.txt']]])
  assert.ok(told.some(text => text.includes('relay_conflict_early') && text.includes('team.txt')), told.join('\n'))
  assert.equal(new RelayRemote(world.engine).chainDetail(world.chain.chainId).earlyConflicts.length, 1)
  // The same conflict again: not recorded or told twice.
  await world.engine.probeClusterConflicts(world.chain.chainId)
  assert.equal(world.engine.audit(world.chain.chainId).filter(record => record.kind === 'cluster.conflict-early').length, 1)
  assert.equal(told.length, 1)
  // G2 takes G1's line: the conflict is gone.
  run('branch', '-f', 'g2', 'g1')
  await world.engine.probeClusterConflicts(world.chain.chainId)
  assert.deepEqual(world.local.readChain(world.chain.chainId).earlyConflicts, [])
  // Every group merged: a conflict left over is cleared, not shown for ever.
  run('checkout', '-q', 'g1')
  run('checkout', '-q', '-b', 'g3')
  run('checkout', '-q', '-')
  world.local.update(world.chain.chainId, record => { record.earlyConflicts = [{ between: ['G1', 'G2'], files: ['team.txt'] }]; for (const result of record.launchPlan.results) result.merge = { status: 'merged' } })
  await world.engine.probeClusterConflicts(world.chain.chainId)
  assert.deepEqual(world.local.readChain(world.chain.chainId).earlyConflicts, [])
})

await checkAsync('OPT19: at a wrap-up the plugin runs statusCheck and verifyFast itself once approved; the tails go to PROGRESS, the session and the next handoff prompt', async () => {
  const STATUS = 'node -e "console.log(\'passing 1/2\'); process.exit(3)"'
  const world = gateWorld({}, { statusCheck: STATUS, verifyFast: FLAG_CMD })
  const told = []
  world.oldAgent.followup = text => told.push(JSON.stringify(text))
  const store = world.engine.storeFor(world.local.truthDir)
  // Not approved yet: listed for approval, said so, and finishing does not wait on it.
  const listed = world.engine.commandsOf(world.chain.chainId, world.local.readFeatures(world.chain.chainId)).commands
  assert.equal(listed.find(entry => entry.command === STATUS).approved, false)
  assert.deepEqual(listed.find(entry => entry.command === STATUS).upkeep, ['@status'])
  assert.equal(listed.find(entry => entry.command === FLAG_CMD).approved, false)
  await world.engine.runUpkeep(world.chain.chainId, 'session-old')
  assert.deepEqual(world.local.readChain(world.chain.chainId).upkeep.skipped, ['statusCheck', 'verifyFast'])
  // verifyFast is the features' command: approving it for them approves its upkeep use too.
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD, STATUS])
  await world.engine.verifyQueues.get(world.chain.chainId)
  told.length = 0
  const wrapPrompt = []
  world.oldAgent.followup = text => { wrapPrompt.push(JSON.stringify(text)); told.push(JSON.stringify(text)) }
  await world.engine.wrapup(world.local.readChain(world.chain.chainId), store, world.oldAgent)
  await world.engine.verifyQueues.get(world.chain.chainId)
  assert.match(wrapPrompt[0], /The plugin is running statusCheck and verifyFast now/)
  const upkeep = world.local.readChain(world.chain.chainId).upkeep
  assert.deepEqual(upkeep.results.map(result => [result.name, result.exitCode]), [['statusCheck', 3], ['verifyFast', 0]])
  assert.match(upkeep.results[0].tail, /passing 1\/2/)
  assert.match(world.local.readProgress(world.chain.chainId), /statusCheck .*: exit 3\n\s+passing 1\/2/)
  assert.ok(told.some(text => text.includes('relay_upkeep') && text.includes('passing 1/2')), told.join('\n'))
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'upkeep.ran'))
  const handoff = renderHandoffPrompt({ chain: world.local.readChain(world.chain.chainId), features: world.local.readFeatures(world.chain.chainId), handoff: '', historyEntries: 0, handoffNo: 1, previousSessionId: 'session-old', truthDir: '/t', upkeep })
  assert.match(handoff, /WARNING: at the last wrap-up the plugin ran statusCheck and it failed/)
  assert.match(handoff, /passing 1\/2/)
  assert.doesNotMatch(handoff, /Run the project's statusCheck/)
})

await checkAsync('GitHub #79: an upkeep command that failed for a missing module is named an environment problem in PROGRESS, the notice and the next handoff prompt', async () => {
  const MISSING = 'node -e "console.error(\'error TS2307: Cannot find module ssh2\'); process.exit(2)"'
  const world = gateWorld({}, { statusCheck: MISSING })
  const told = []
  world.oldAgent.followup = text => told.push(JSON.stringify(text))
  world.remote.approveCommands(world.chain.chainId, [MISSING, FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  await world.engine.runUpkeep(world.chain.chainId, 'session-old')
  const upkeep = world.local.readChain(world.chain.chainId).upkeep
  assert.equal(upkeep.results[0].missingModule, true)
  assert.match(world.local.readProgress(world.chain.chainId), /statusCheck .*: exit 2: environment, not code: a module is missing/)
  assert.ok(told.some(text => text.includes('environment, not code')), told.join('\n'))
  const handoff = renderHandoffPrompt({ chain: world.local.readChain(world.chain.chainId), features: world.local.readFeatures(world.chain.chainId), handoff: '', historyEntries: 0, handoffNo: 1, previousSessionId: 'session-old', truthDir: '/t', upkeep })
  assert.match(handoff, /exit 2: environment, not code/)
})

await checkAsync('OPT22: the reviews are handed the test files and verify scripts git shows changed since the chain started', async () => {
  const world = gateWorld({ featureReview: true })
  const cwd = world.chain.cwd
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  run('init', '-q')
  run('config', 'user.email', 't@example.com')
  run('config', 'user.name', 't')
  mkdirSync(join(cwd, 'test'), { recursive: true })
  writeFileSync(join(cwd, 'test', 'list.test.mjs'), 'strict\n')
  writeFileSync(join(cwd, 'app.js'), 'one\n')
  writeFileSync(join(cwd, 'check.mjs'), 'process.exit(0)\n')
  run('add', '.')
  run('commit', '-q', '-m', 'start')
  world.local.update(world.chain.chainId, record => { record.baseCommit = run('rev-parse', 'HEAD') })
  writeFileSync(join(cwd, 'test', 'list.test.mjs'), 'loosened\n')
  writeFileSync(join(cwd, 'app.js'), 'two\n')
  writeFileSync(join(cwd, 'check.mjs'), 'process.exit(0) // changed\n')
  writeFileSync(join(cwd, 'new.spec.ts'), 'x\n')
  const chain = world.local.readChain(world.chain.chainId)
  const document = { ...world.local.readFeatures(world.chain.chainId), features: [{ id: 'F001', title: 'a', verify: 'node check.mjs' }] }
  const files = await world.engine.guardFilesChanged(chain, document)
  assert.deepEqual(files, ['check.mjs', 'new.spec.ts', 'test/list.test.mjs'])
  const prompt = renderReviewPrompt({ chain, truthDir: '/t', round: 1, baseCommit: chain.baseCommit, features: document.features, evidence: '', guardFiles: files })
  assert.match(prompt, /found by the plugin with git/)
  assert.match(prompt, /- test\/list\.test\.mjs/)
  assert.doesNotMatch(prompt, /- app\.js/)
  // The feature review is handed them too.
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  for (let i = 0; i < 200 && !world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new').text, /- test\/list\.test\.mjs/)
  assert.equal(renderReviewPrompt({ chain, truthDir: '/t', round: 1, baseCommit: null, features: [], evidence: '' }).includes('found by the plugin'), false)
  // OPT18: relay_diff from a feature reviewer of a worktree feature shows that worktree, not the workspace.
  run('add', '.')
  run('commit', '-q', '-m', 'workspace work')
  const tree = join(mkdtempSync(join(tmpdir(), 'relay-wt-diff-')), 'g1')
  run('worktree', 'add', '-q', '-b', 'relay/g1', tree, chain.baseCommit)
  writeFileSync(join(tree, 'only-in-g1.js'), 'g1\n')
  world.local.update(world.chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-wt-review', role: 'reviewer', featureReview: 'F002', reviewCwd: tree, index: record.sessions.length, joinedAt: new Date().toISOString(), compactions: 0, parentSessionId: null })
  })
  const fromWorktree = await world.engine.diff({ agent: { id: 'session-wt-review', session: { id: 'session-wt-review' } }, chainId: world.chain.chainId })
  assert.match(fromWorktree.text, /only-in-g1\.js/)
  assert.doesNotMatch(fromWorktree.text, /new\.spec\.ts/)
  const fromWorkspace = await world.engine.diff({ agent: world.oldAgent, chainId: world.chain.chainId })
  assert.doesNotMatch(fromWorkspace.text, /only-in-g1\.js/)
})

await checkAsync('OPT19: an upkeep command waiting for approval neither holds the chain nor runs at finish; a new wrap-up forgets the last results', async () => {
  const marker = join(osTmpdir(), `relay-upkeep-${process.pid}-${Date.now()}`)
  const STATUS = `node -e "require('fs').writeFileSync('${marker.split('\\').join('/')}', 'ran')"`
  const world = gateWorld({}, { statusCheck: STATUS })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyQueues.get(world.chain.chainId)
  const chain = world.local.readChain(world.chain.chainId)
  assert.ok(!world.engine.humanWaits(chain, world.local.readFeatures(world.chain.chainId)).includes('commands'))
  // The wrap-up prompt tells the session to run the unapproved one itself.
  const prompts = []
  world.oldAgent.followup = text => prompts.push(JSON.stringify(text))
  world.local.update(world.chain.chainId, record => { record.upkeep = { at: 'old', results: [{ name: 'statusCheck', command: 'x', exitCode: 0, tail: 'old' }], skipped: [] } })
  await world.engine.wrapup(world.local.readChain(world.chain.chainId), world.engine.storeFor(world.local.truthDir), world.oldAgent)
  await world.engine.verifyQueues.get(world.chain.chainId)
  assert.match(prompts[0], /Run the project's statusCheck/)
  assert.notEqual(world.local.readChain(world.chain.chainId).upkeep?.at, 'old', 'the last wrap-up results are forgotten')
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }, { id: 'F002', passes: true }] }, world.head)
  const finished = await world.tool('relay_finish').execute({ evidence: 'done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  for (let i = 0; i < 100 && world.status() !== 'reviewing'; i += 1) await new Promise(resolve => setTimeout(resolve, 20))
  await world.engine.verifyQueues.get(world.chain.chainId)
  assert.equal(world.status(), 'reviewing', 'the finish ran its verify commands')
  assert.equal(existsSync(marker), false, 'an unapproved statusCheck must not run')
  // With no upkeep command at all, a new wrap-up still drops the last results instead of handing them on as current.
  const plain = gateWorld()
  plain.local.update(plain.chain.chainId, record => { record.upkeep = { at: 'old', results: [{ name: 'statusCheck', command: 'x', exitCode: 0, tail: 'old' }], skipped: [] } })
  await plain.engine.wrapup(plain.local.readChain(plain.chain.chainId), plain.engine.storeFor(plain.local.truthDir), plain.oldAgent)
  await plain.engine.verifyQueues.get(plain.chain.chainId)
  assert.equal(plain.local.readChain(plain.chain.chainId).upkeep, null)
})

check('OPT21: before the list has acceptance items, a note or a blocker still goes through and leaves the list unfrozen', () => {
  const world = fakeWorld({ requireAcceptance: true })
  world.local.update(world.chain.chainId, record => { record.status = 'initializing' })
  world.engine.fingerprints.delete?.(world.chain.chainId)
  const store = world.engine.storeFor(world.local.truthDir)
  if (world.engine.fingerprints.get(world.chain.chainId) !== undefined || world.engine.guard.armed(world.chain.chainId)) return
  store.writeFeatures(world.chain.chainId, { version: 1, objective: 'o', features: [{ id: 'F001', title: 'one', passes: false }] })
  const noted = world.engine.checkpoint({ agent: world.oldAgent, note: 'waiting on credentials', blocker: { kind: 'external', who: 'human', action: 'set TOKEN' } })
  assert.equal(noted.code, undefined, JSON.stringify(noted))
  assert.equal(world.engine.fingerprints.get(world.chain.chainId), undefined)
})

check('OPT20: a rewritten brief without the next action or the verification is incomplete: ready is refused with what it lacks', () => {
  const world = fakeWorld({})
  const store = world.engine.storeFor(world.local.truthDir)
  const chain = world.local.readChain(world.chain.chainId)
  const entry = { handoffHashAtJoin: 'not-this' }
  world.local.writeHandoff(world.chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- done: F001\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry), { fresh: false, reason: 'incomplete', lacks: ['next action', 'verification'] })
  world.local.writeHandoff(world.chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- 完成：F001\n- 下一步：F002\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry).lacks, ['verification'])
  world.local.writeHandoff(world.chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- 完成：F001\n- 下一步：F002\n- 验证：npm test\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry), { fresh: true })
  world.local.writeHandoff(world.chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- done: F001\n- verify: npm test\n<!-- /relay:state -->\n')
  world.local.update(world.chain.chainId, record => { record.sessions[0].handoffHashAtJoin = 'not-this' })
  const refused = world.engine.checkpoint({ agent: world.oldAgent, ready: true })
  assert.equal(refused.code, 'handoff_incomplete', JSON.stringify(refused))
  assert.match(refused.message, /no next action/)
  // OPT29: a keyword with nothing after it, or the unfilled template line, does not count.
  world.local.writeHandoff(world.chain.chainId, '<!-- relay:state -->\n- next:\n- verify: npm test\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry).lacks, ['next action'])
  world.local.writeHandoff(world.chain.chainId, '<!-- relay:state -->\n- environment: none\n- done / next action / verification commands / traps\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry).lacks, ['next action', 'verification'])
  world.local.writeHandoff(world.chain.chainId, '<!-- relay:state -->\nThe next step is to build F003; run npm test to verify it.\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry), { fresh: true }, 'prose is fine')
  // With every feature passing, only the verification is required.
  const document = world.local.readFeatures(world.chain.chainId)
  world.local.writeFeatures(world.chain.chainId, { ...document, features: document.features.map(feature => ({ ...feature, passes: true })) })
  world.local.writeHandoff(world.chain.chainId, '<!-- relay:state -->\n- done: everything\n- verify: npm test\n<!-- /relay:state -->\n')
  assert.deepEqual(world.engine.handoffFreshness(chain, store, entry), { fresh: true })
})

check('OPT9: standing rulings a human sets reach the live sessions at once and every prompt that sets a session to work; empty text clears them', () => {
  const world = fakeWorld({})
  const told = []
  world.oldAgent.followup = text => told.push(JSON.stringify(text))
  const remote = new RelayRemote(world.engine)
  remote.setStandingRulings(world.chain.chainId, '测试全绿可直接推 main\n构建失败先重跑一次')
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.standingRulings.text, '测试全绿可直接推 main\n构建失败先重跑一次')
  assert.ok(told.some(text => text.includes('relay_standing_rulings') && text.includes('直接推 main')), told.join('\n'))
  assert.equal(remote.chainDetail(world.chain.chainId).standingRulings.text, chain.standingRulings.text)
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'rulings.set'))
  const feature = { id: 'F1', title: 'a' }
  for (const text of [
    renderDelegationPrompt({ chain, truthDir: '/t', parentSessionId: 'p', features: [feature], note: '' }),
    renderContinuePrompt({ truthDir: '/t', feature, done: 0, total: 1, rulings: chain.standingRulings.text }),
    renderWorkerContinuePrompt({ truthDir: '/t', features: [feature], rulings: chain.standingRulings.text }),
    renderHandoffPrompt({ chain, features: { features: [feature] }, handoff: '', historyEntries: 0, handoffNo: 1, previousSessionId: 'old', truthDir: '/t' }),
  ]) {
    assert.match(text, /Standing rulings from the human/)
    assert.ok(text.includes('  构建失败先重跑一次'), text)
  }
  assert.doesNotMatch(renderContinuePrompt({ truthDir: '/t', feature, done: 0, total: 1 }), /Standing rulings/)
  assert.throws(() => remote.setStandingRulings(world.chain.chainId, 'x'.repeat(4001)), /4000/)
  remote.setStandingRulings(world.chain.chainId, '  ')
  assert.equal(world.local.readChain(world.chain.chainId).standingRulings, null)
})

check('OPT7: acceptance items are kept in the list, appended with new work, and handed to every session that builds or judges the feature', () => {
  const document = normalizeFeatures({ features: [{ id: 'F1', title: 'a', acceptance: ['GET /x returns 404 for an unknown id', ' '] }, { id: 'F2', title: 'b' }] })
  assert.deepEqual(document.features[0].acceptance, ['GET /x returns 404 for an unknown id'])
  assert.equal('acceptance' in document.features[1], false)
  const world = fakeWorld({})
  world.engine.checkpoint({ agent: world.oldAgent, addFeatures: [{ id: 'F009', title: 'late', acceptance: ['the export has a header row'] }], reason: 'found later' })
  const late = world.local.readFeatures(world.chain.chainId).features.find(feature => feature.id === 'F009')
  assert.deepEqual(late.acceptance, ['the export has a header row'])
  const feature = { id: 'F1', title: 'a', verify: 'npm test', acceptance: ['GET /x returns 404 for an unknown id'] }
  const truthDir = '/t'
  for (const text of [
    renderDelegationPrompt({ chain: { objective: 'o', chainId: 'c' }, truthDir, parentSessionId: 'p', features: [feature], note: '' }),
    renderContinuePrompt({ truthDir, feature, done: 0, total: 1 }),
    renderReviewPrompt({ chain: { chainId: 'c', objective: 'o' }, truthDir, round: 1, baseCommit: null, features: [feature] }),
    renderHandoffPrompt({ chain: { chainId: 'c', objective: 'o' }, features: { features: [feature] }, handoff: '', historyEntries: 0, handoffNo: 1, previousSessionId: 'old', truthDir }),
  ]) assert.ok(text.includes('GET /x returns 404 for an unknown id'), text.slice(0, 400))
  assert.match(renderInitializerPrompt({ truthDir, objective: 'o' }), /"acceptance"/)
})

check('the start prompts have the plan checked against the code first: a code map under the plan, "plan says X, code is Y", nothing the code already does as a feature; a cluster plan does it before approval and takes "files" from the map', () => {
  const truthDir = '/w/.relay/c'
  const initial = renderInitializerPrompt({ truthDir, objective: 'o' })
  const planning = renderClusterPlanningPrompt({ truthDir, objective: 'o', maxSessions: 3 })
  for (const text of [initial, planning]) {
    assert.match(text, /First read the code each step touches/)
    assert.match(text, /add "## Code map": per step/)
    assert.match(text, /"plan says X, code is Y"[\s\S]*decisions\.md/)
    assert.match(text, /Do not list as a feature what the code already does/)
  }
  assert.ok(initial.indexOf('Code map') < initial.indexOf('2. Write'), 'before features.json')
  assert.ok(planning.indexOf('Code map') < planning.indexOf('2. When the plan is ready'), 'before the plan is approved')
  assert.match(planning, /path prefixes, from the code map/)
  assert.match(planning, /the approved plan verbatim, then its Code map/)
})

await checkAsync('K40: a feature reported done whose command waits for approval is not nudged again; others still are; an approval wakes the head at once', async () => {
  const world = gateWorld({ goalService: false, autoContinue: true, maxAutoContinues: 20 })
  const chainId = world.chain.chainId
  const stats = world.engine.statsFor('session-old')
  const nudge = () => {
    stats.continueSignature = undefined
    world.engine.maybeAutoContinue(world.local.readChain(chainId), world.local, world.oldAgent, stats)
  }
  const nudged = () => world.calls.filter(call => /<relay_continue>/.test(call.text ?? '')).map(call => /Continue with (F\d+)/.exec(call.text)?.[1])
  const first = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(first.code, 'verify_unapproved')
  nudge()
  assert.deepEqual(nudged(), ['F002'], 'F002 was never reported done: its unapproved command does not hold it')
  const second = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true }] }, world.head)
  assert.equal(second.code, 'verify_unapproved')
  nudge()
  assert.deepEqual(nudged(), ['F002'], 'both wait for a human: no nudge')
  stats.continueSignature = 'backing off'
  world.remote.approveCommands(chainId, [FLAG_CMD])
  assert.equal(stats.continueSignature, undefined, 'the approval forgets the back-off')
  world.engine.maybeAutoContinue(world.local.readChain(chainId), world.local, world.oldAgent, stats)
  assert.deepEqual(nudged(), ['F002', 'F001'], 'approved: the head goes on')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('GitHub #34: a feature with an open verify proposal is not nudged, reported done or not; deciding the proposal lets it be nudged again', async () => {
  const world = gateWorld({ goalService: false, autoContinue: true, maxAutoContinues: 20 })
  const chainId = world.chain.chainId
  const stats = world.engine.statsFor('session-old')
  const nudge = () => {
    stats.continueSignature = undefined
    world.engine.maybeAutoContinue(world.local.readChain(chainId), world.local, world.oldAgent, stats)
  }
  const nudged = () => world.calls.filter(call => /<relay_continue>/.test(call.text ?? '')).map(call => /Continue with (F\d+)/.exec(call.text)?.[1])
  world.remote.approveCommands(chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'node -e "process.exit(3)"' }, { id: 'F002', verify: 'node -e "process.exit(4)"' }] }, world.head)
  assert.equal(world.remote.chainDetail(chainId).verifyProposals.length, 2)
  nudge()
  assert.deepEqual(nudged(), [], 'both wait on a human decision: no nudge')
  world.remote.decideVerifyProposal(chainId, 'F001', false)
  nudge()
  assert.deepEqual(nudged(), ['F001'], 'decided: F001 is worked on again; F002 still waits')
  world.engine.clearChainTimers(world.local.readChain(chainId))
})

await checkAsync('GitHub #37: a verify command a session sends (a proposal, a first command, a new feature\'s) is one line too', async () => {
  const world = gateWorld()
  const proposal = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'npm test\r\nnpm run e2e' }] }, world.head)
  assert.deepEqual([proposal.ok, proposal.code], [false, 'invalid_arguments'])
  assert.match(proposal.message, /F001: verify must be one command line/)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 0)
  const added = await world.tool('relay_checkpoint').execute({ addFeatures: [{ id: 'F009', title: 'x', verify: 'a\nb' }], reason: 'found later' }, world.head)
  assert.deepEqual([added.ok, added.code], [false, 'invalid_arguments'])
  const fine = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'npm test && npm run e2e\n' }] }, world.head)
  assert.notEqual(fine.code, 'invalid_arguments', 'a trailing break is trimmed, not refused')
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals[0]?.command, 'npm test && npm run e2e')
})

await checkAsync('K38: a human sets a verify command or verifyFull in the panel: it may run at once, a passing feature is reopened, an open proposal is answered', async () => {
  const world = gateWorld()
  const better = 'node -e "process.exit(0)"'
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'node -e "process.exit(3)"' }] }, world.head)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 1)
  const set = world.remote.setVerify(world.chain.chainId, 'F001', better)
  assert.deepEqual([set.previous, set.reopened], [FLAG_CMD, false])
  assert.equal(world.feature('F001').verify, better)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 0, 'the proposal is answered')
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const again = world.remote.setVerify(world.chain.chainId, 'F001', `${better} # v2`)
  assert.equal(again.reopened, true)
  assert.equal(world.feature('F001').passes, false)
  world.remote.setVerify(world.chain.chainId, '@full', better)
  const detail = world.remote.chainDetail(world.chain.chainId)
  assert.equal(detail.verifyFull, better)
  assert.equal(detail.commands.find(entry => entry.command === better)?.approved, true)
  assert.throws(() => world.remote.setVerify(world.chain.chainId, 'F001', '  '), /non-empty command/)
  // GitHub #37: a command pasted with text and a line break around it is refused, whatever the break (\r alone too).
  for (const bad of ['NODE_OPTIONS=x，改完是：\rcd apps/web && npx tsc', 'npm test\nnpm run e2e']) assert.throws(() => world.remote.setVerify(world.chain.chainId, '@full', bad), /one line; this one has a line break/)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyFull, better, 'the refused command was not stored')
})

await checkAsync('K45 (#15): a failing verifyFull is passed only by a waiver a human gives with a reason, for one finish; the refusal says so', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  world.remote.setVerify(world.chain.chainId, '@full', 'node -e "process.exit(1)"')
  const finish = () => world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const refused = await finish()
  assert.equal(refused.code, 'verify_failed')
  assert.match(refused.message, /Only a human gets past it, in the relay panel: change the verifyFull command on the 功能 page, or waive it for one finish there with a reason \(「豁免整体验证一次」\).*Clearing a blocker does neither\./)
  assert.throws(() => world.remote.waiveVerifyFull(world.chain.chainId, '  '), /a reason is required/)
  world.remote.waiveVerifyFull(world.chain.chainId, 'CI is down for billing')
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyFullWaiver.reason, 'CI is down for billing')
  const result = await finish()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'awaiting_acceptance')
  const audit = world.local.readAudit(world.chain.chainId, 100)
  assert.ok(audit.some(record => record.kind === 'verify.full-waiver-set' && record.detail.reason === 'CI is down for billing'))
  assert.ok(audit.some(record => record.kind === 'verify.full-waived' && record.detail.reason === 'CI is down for billing' && record.detail.exitCode === 1))
  assert.equal(world.local.readChain(world.chain.chainId).verifyFullWaiver, undefined, 'used up by the finish')
})

await checkAsync('K45: a finish that gets past the final run uses up the waiver even when verifyFull passed', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  world.remote.setVerify(world.chain.chainId, '@full', 'node -e "process.exit(0)"')
  world.remote.waiveVerifyFull(world.chain.chainId, 'just in case')
  const result = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(world.local.readChain(world.chain.chainId).verifyFullWaiver, undefined)
  assert.equal(world.local.readAudit(world.chain.chainId, 100).some(record => record.kind === 'verify.full-waived'), false, 'nothing was waived')
})

await checkAsync('K45: a waiver is not used up by a finish that other failures still refuse', async () => {
  // #120 3.1: about the final run itself: with the review on, it would come after the review.
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  world.remote.setVerify(world.chain.chainId, '@full', 'node -e "process.exit(1)"')
  world.remote.waiveVerifyFull(world.chain.chainId, 'CI is down')
  world.fail(true)
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed')
  assert.deepEqual(refused.blockers.map(blocker => blocker.kind), ['regressed'], 'the waived verifyFull is not among the reasons')
  assert.equal(world.local.readChain(world.chain.chainId).verifyFullWaiver?.reason, 'CI is down', 'still there for the next finish')
})

await checkAsync('K33: a new command for a feature that has one waits as a proposal; the human approves it in the panel, or turns it down', async () => {
  const world = gateWorld()
  const store = world.engine.storeFor(world.local.truthDir)
  const better = 'node -e "process.exit(0)"'
  const told = []
  const agents = world.engine.ctx.get('agents')
  const get = agents.get
  const head = world.local.readChain(world.chain.chainId).currentSessionId
  agents.get = id => (id === head ? { ...get.call(agents, id), followup: message => told.push(message.content[0].text) } : get.call(agents, id))
  try {
    const asked = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: better, notes: 'the old command reads a flag file' }] }, world.head)
    assert.equal(asked.ok, true, JSON.stringify(asked))
    assert.deepEqual(asked.verifyProposed, ['F001'])
    assert.equal(world.feature('F001').verify, FLAG_CMD, 'not written')
    assert.equal(world.feature('F001').notes, 'the old command reads a flag file', 'the rest of the patch is')
    const detail = world.remote.chainDetail(world.chain.chainId)
    assert.deepEqual(detail.verifyProposals.map(entry => [entry.id, entry.command, entry.previous]), [['F001', better, FLAG_CMD]])
    assert.equal(world.engine.status().find(chain => chain.chainId === world.chain.chainId).verifyProposalsPending, 1)
    assert.ok(store.readAudit(world.chain.chainId).some(record => record.kind === 'feature.verify-proposed'))
    // Approved: the command replaces the old one and may run at once.
    world.remote.decideVerifyProposal(world.chain.chainId, 'F001', true)
    assert.equal(world.feature('F001').verify, better)
    assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 0)
    assert.match(told.join('\n'), /relay_verify_decided[\s\S]*approved the new verify command of F001/)
    writeFileSync(join(world.chain.cwd, 'fail.flag'), '')
    const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
    assert.equal(passed.ok, true, JSON.stringify(passed))
    // Turned down: the old command stays.
    await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', verify: better }] }, world.head)
    world.remote.decideVerifyProposal(world.chain.chainId, 'F002', false)
    assert.equal(world.feature('F002').verify, FLAG_CMD)
    assert.match(told.join('\n'), /turned down the verify command proposed for F002/)
    // A passing feature whose command changes is open again.
    await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'node -e "process.exit(0)" ' + '# v2' }] }, world.head)
    const reopened = world.remote.decideVerifyProposal(world.chain.chainId, 'F001', true)
    assert.equal(reopened.reopened, true)
    assert.equal(world.feature('F001').passes, false)
    assert.throws(() => world.remote.decideVerifyProposal(world.chain.chainId, 'F001', true), /no verify proposal/)
  } finally {
    agents.get = get
  }
})

await checkAsync('batch verify proposal decision approves every shown proposal in one click and refuses a stale list as a whole', async () => {
  const world = gateWorld()
  const first = 'node -e "process.exit(3)"'
  const second = 'node -e "process.exit(4)"'
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: first }, { id: 'F002', verify: second }] }, world.head)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 2)
  const items = [{ featureId: 'F001', command: first }, { featureId: 'F002', command: second }]
  assert.throws(() => world.remote.decideVerifyProposals(world.chain.chainId, [{ featureId: 'F001', command: first }, { featureId: 'F002', command: 'something else' }], true), /changed since it was shown/)
  assert.equal(world.feature('F001').verify, FLAG_CMD, 'a stale second item leaves the first one undecided too')
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 2)
  const decided = world.remote.decideVerifyProposals(world.chain.chainId, items, true)
  assert.equal(decided.approved, true)
  assert.deepEqual(decided.items.map(item => item.featureId), ['F001', 'F002'])
  assert.equal(world.feature('F001').verify, first)
  assert.equal(world.feature('F002').verify, second)
  assert.equal(world.remote.chainDetail(world.chain.chainId).verifyProposals.length, 0)
  const commands = world.engine.commandsOf(world.chain.chainId, world.local.readFeatures(world.chain.chainId)).commands
  assert.equal(commands.find(entry => entry.command === first)?.approved, true)
  assert.equal(commands.find(entry => entry.command === second)?.approved, true)
  assert.throws(() => world.remote.decideVerifyProposals(world.chain.chainId, items, true), /no verify proposal/)
})

await checkAsync('a worker blocker that only asks to approve its pending verify proposal is not a second inbox item or attention item', async () => {
  const world = gateWorld()
  const better = 'node -e "process.exit(3)"'
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-child', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
    record.verifyProposals = { F001: { command: better, by: 'session-child', at: new Date().toISOString() } }
    const child = record.sessions.find(session => session.sessionId === 'session-child')
    child.blocker = { kind: 'external', who: 'human', action: '在面板批准 F001 的 verify 命令变更提案（其余命令不变）；批准后本 worker 会 relay_checkpoint(passes=true) 让插件复跑验证。', since: new Date().toISOString() }
  })
  const status = world.engine.status().find(chain => chain.chainId === world.chain.chainId)
  assert.equal(status.verifyProposalsPending, 1)
  assert.equal(status.sessionsDetail.find(session => session.sessionId === 'session-child').blockerGuidance, true)
  const detail = world.engine.detail(world.chain.chainId)
  assert.equal(detail.sessions.find(session => session.sessionId === 'session-child').blockerGuidance, true)
  const items = waitingItems([status], {
    detail: chainId => world.engine.detail(chainId),
    headGone: () => false,
    resumeOf: () => undefined,
    canSay: () => false,
  })
  const blockerItems = items.filter(item => item.action?.type === 'clear-blocker' || item.action?.type === 'answer-blocker' || item.action?.type === 'user-words')
  assert.equal(blockerItems.length, 0, 'the guidance blocker is not listed as a second to-do')
  const proposalItems = items.filter(item => item.kind === 'verify-proposal')
  assert.equal(proposalItems.length, 1, 'the pending proposal is one item')
  assert.equal(proposalItems[0].action.type, 'verify-proposal')
  assert.deepEqual([proposalItems[0].action.featureId, proposalItems[0].action.command], ['F001', better])
  const calls = []
  const outcome = await actOnCard({ decideVerifyProposal: async (...args) => { calls.push(args); return { approved: true } } }, proposalItems[0], 'approve', { by: 'ou_tester' })
  assert.equal(outcome, '已批准')
  assert.deepEqual(calls, [[world.chain.chainId, 'F001', true, better]])
  // A real blocker from the same worker is still listed.
  world.local.update(world.chain.chainId, (record) => {
    const child = record.sessions.find(session => session.sessionId === 'session-child')
    child.blocker = { kind: 'external', who: 'human', action: 'log in to the staging site', since: new Date().toISOString() }
  })
  const stillWaiting = waitingItems([world.engine.status().find(chain => chain.chainId === world.chain.chainId)], {
    detail: chainId => world.engine.detail(chainId),
    headGone: () => false,
    resumeOf: () => undefined,
    canSay: () => false,
  })
  assert.ok(stillWaiting.some(item => item.kind === 'blocker' && /log in to the staging site/.test(item.text)), 'an unrelated worker blocker stays visible')
})

check('the status projection lists the commands waiting for approval', () => {
  const world = gateWorld()
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const read = () => registered.get('relay_status').execute({ chainId: world.chain.chainId }, {})
  assert.equal(read().chains[0].commandsPending, 1)
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  assert.equal(read().chains[0].commandsPending, 0)
  // A chain that is past finishing has no approval left to take, so it must not linger in the list.
  world.local.update(world.chain.chainId, (record) => { record.status = 'done' })
  assert.equal(read().chains[0].commandsPending, 0)
})

check('a delivered chain refuses coverage changes through the batch path too', () => {
  const world = sealedWorld()
  world.local.update(world.chain.chainId, (record) => { record.status = 'awaiting_acceptance' })
  assert.throws(
    () => world.engine.acceptCoverageMany({ chainId: world.chain.chainId }),
    error => error.code === 'chain_under_review',
  )
})

await checkAsync('a handoff and a pause are refused while a finish runs its commands', async () => {
  const world = gateWorld()
  await passAll(world)
  world.engine.finishingChains.add(world.chain.chainId)
  try {
    await assert.rejects(
      () => world.engine.handoffNow({ chainId: world.chain.chainId }),
      error => error instanceof RelayError && error.code === RELAY_CODES.busy,
    )
    assert.throws(
      () => world.engine.setPaused({ chainId: world.chain.chainId, paused: true }),
      error => error instanceof RelayError && error.code === RELAY_CODES.busy,
    )
  } finally {
    world.engine.finishingChains.delete(world.chain.chainId)
  }
})

await checkAsync('a second finisher cannot run the commands at once', async () => {
  const world = gateWorld()
  await passAll(world)
  world.engine.finishingChains.add(world.chain.chainId)
  try {
    await assert.rejects(
      () => world.engine.finishVerified({ agent: world.oldAgent, evidence: 'all done' }),
      error => error instanceof RelayError && error.code === RELAY_CODES.busy,
    )
  } finally {
    world.engine.finishingChains.delete(world.chain.chainId)
  }
})

await checkAsync('an idle head does not hand off while a finish runs its commands', async () => {
  const world = gateWorld()
  world.setRatio(0.9)
  world.engine.finishingChains.add(world.chain.chainId)
  try {
    await world.engine.evaluate(world.oldAgent)
  } finally {
    world.engine.finishingChains.delete(world.chain.chainId)
  }
  assert.equal(world.calls.length, 0, 'a finish owns the chain until it settles')
})

check('a chain from before the host audit keeps its older workspace history', () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-legacy-audit-'))
  const plain = ChainStore.forCwd(workspaceDir)
  const chain = plain.create({ objective: 'legacy', cwd: workspaceDir })
  plain.appendAudit(chain.chainId, { kind: 'chain.started', actor: 'session-1' })
  const home = mkdtempSync(join(tmpdir(), 'relay-legacy-home-'))
  const engine = new RelayEngine({ logger: { warn: () => {} }, get: () => undefined }, resolveConfig({}), {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals: new SealStore(home),
  })
  const store = engine.storeFor(plain.truthDir)
  store.readChain(chain.chainId)
  const kinds = store.readAudit(chain.chainId, 20).map(record => record.kind)
  assert.equal(kinds[0], 'chain.started', `older workspace records come first: ${kinds.join(',')}`)
  assert.ok(kinds.includes('truth.sealed'))
  engine.dispose()
})

check('tampering pauses every live goal of the chain, and a decision after a reload resumes them', () => {
  const world = sealedWorld()
  const goals = world.engine.ctx.get('goals')
  const states = new Map([['session-old', 'active'], ['session-new', 'active']])
  goals.get = agent => (states.has(agent.id) ? { id: `goal-${agent.id}`, revision: 1, phase: states.get(agent.id), activation: 'armed' } : undefined)
  goals.pause = (agent) => { states.set(agent.id, 'paused') }
  goals.resume = (agent) => { states.set(agent.id, 'active') }
  // A live worker beside the head.
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-new', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  handEditFeatures(world, (document) => { document.features[0].passes = true })
  world.local.readFeatures(world.chain.chainId)
  assert.equal(states.get('session-old'), 'paused', 'the head goal must stop')
  assert.equal(states.get('session-new'), 'paused', 'a worker goal must stop too')
  const home = world.engine.seals.dir.replace(/[\\/]seals$/, '')
  const reloaded = new RelayEngine(world.engine.ctx, world.engine.config, {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals: new SealStore(home),
  })
  reloaded.storeFor(world.local.truthDir)
  reloaded.resolveTamper({ chainId: world.chain.chainId, action: 'restore' })
  assert.equal(states.get('session-old'), 'active', 'the head goal resumes after the decision, even across a reload')
  assert.equal(states.get('session-new'), 'active')
  reloaded.dispose()
})

check('a chain rebuilt in the place of a deleted one is not read as live', () => {
  const world = sealedWorld()
  world.engine.setPaused({ chainId: world.chain.chainId, paused: true })
  world.engine.deleteChain(world.chain.chainId)
  mkdirSync(world.paths.dir, { recursive: true })
  const forged = { ...JSON.parse(readFileSync(join(world.local.trashPaths(world.chain.chainId).dir, 'relay.json'), 'utf8')), status: 'awaiting_acceptance' }
  writeFileSync(world.paths.chain, JSON.stringify(forged))
  world.local.addToIndex(world.chain.chainId)
  assert.equal(world.local.readChain(world.chain.chainId), undefined)
  assert.equal(world.engine.status().some(item => item.chainId === world.chain.chainId), false)
})

// --- DSH host adaptations kept from the upstream DSH plugin ---

check('a running head that keeps producing session events is not stalled', () => {
  const ageRecord = (world, minutes) => {
    const record = world.local.readChain(world.chain.chainId)
    record.updatedAt = new Date(Date.now() - minutes * 60000).toISOString()
    world.local.writeChain(record)
  }
  const recordOf = world => world.local.readChain(world.chain.chainId)

  const busy = fakeWorld({ stallMinutes: 10 })
  busy.oldAgent.status = 'running'
  ageRecord(busy, 40)
  assert.ok(busy.engine.stallOf(recordOf(busy)) !== null, 'the fixture did not start as a stale head')
  busy.engine.noteActivity('session-old')
  assert.equal(busy.engine.stallOf(recordOf(busy)), null, 'a session event must clear the stall')
  busy.engine.statusCache = null
  assert.equal(busy.engine.status().find(item => item.chainId === busy.chain.chainId).stall, null, 'the summary ignored the session activity')
  busy.engine.statsFor('session-old').lastEventAt = Date.now() - 30 * 60000
  assert.ok(busy.engine.stallOf(recordOf(busy)) !== null, 'an old session event is no progress')
  busy.engine.noteActivity('session-stranger')
  assert.ok(busy.engine.stallOf(recordOf(busy)) !== null, 'another session event must not clear the head stall')
  busy.engine.stats.delete('session-old')
  assert.ok(busy.engine.stallOf(recordOf(busy)) !== null, 'without a recorded event the truth-source age must decide')
})

check('session titles come from the locale file', () => {
  assert.equal(sessionTitle('handoff', { title: 'demo', index: 3 }), 'demo · 接力 3')
  assert.equal(sessionTitle('subtask', { title: 'demo' }), 'demo · 子任务')
  assert.equal(sessionTitle('review', { title: 'demo', index: 2 }), '独立评审 第2轮 · demo')
  assert.equal(sessionTitle('featureReview', { title: 'demo' }), '功能评审 · demo')
  assert.equal(sessionTitle('mappingReview', { title: 'demo' }), '映射评审 · demo')
  assert.equal(sessionTitle('reviewPart', { title: 'demo', index: '2.1' }), '独立评审 第2.1轮分段 · demo')
})

await checkAsync('the review session gets a title and keeps the DSH naming hook', async () => {
  const world = gateWorld()
  const titles = []
  const services = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'sessionTitle'
    ? { rename: (session, title) => titles.push([session?.id, title]) }
    : name === 'planMode' ? { set: () => {} } : services(name))
  await passAll(world)
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.ok(titles.some(([id, title]) => id === 'session-new' && /独立评审 第1轮/.test(title)), `no review title in ${JSON.stringify(titles)}`)
})

const commandInvocation = (agent, rawInput) => ({
  agent,
  rawInput,
  attachments: [],
  signal: new AbortController().signal,
})

await checkAsync('/relay status lists the chain this session belongs to', async () => {
  const world = fakeWorld()
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, ''))
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes(world.chain.chainId), 'status did not name the chain')
  assert.match(result.text, /features/)
})

await checkAsync('/relay start begins a chain for a session without one', async () => {
  const world = fakeWorld()
  const workspaceDir = mkdtempSync(join(tmpdir(), 'relay-command-'))
  const outsider = {
    id: 'session-command',
    session: { id: 'session-command', header: { cwd: workspaceDir } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {},
    inject() {},
  }
  const result = await handleRelayCommand(world.engine, commandInvocation(outsider, 'start ship the command'))
  assert.equal(result.kind, 'success', result.text)
  assert.ok(world.engine.locate(outsider.session) !== undefined, 'start did not register the chain')
})

await checkAsync('/relay pause and resume toggle the chain', async () => {
  const world = fakeWorld()
  const paused = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'pause'))
  assert.equal(paused.kind, 'success', paused.text)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'paused')
  const resumed = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'resume'))
  assert.equal(resumed.kind, 'success', resumed.text)
  assert.equal(world.local.readChain(world.chain.chainId).status, 'active')
})

await checkAsync('/relay rejects an unknown sub-command', async () => {
  const world = fakeWorld()
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'explode'))
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Unknown sub-command/)
})

await checkAsync('/relay handoff swaps the chain head', async () => {
  const world = fakeWorld()
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'handoff'))
  assert.equal(result.kind, 'success', result.text)
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.currentSessionId, 'session-new')
})

await checkAsync('/relay start begins a new chain from a session whose chain is done', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.local.update(chainId, record => { record.status = 'done' })
  world.engine.remember(world.local.readChain(chainId), world.local)
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'start the next objective'))
  assert.equal(result.kind, 'success', result.text)
  assert.notEqual(world.engine.locate(world.oldAgent.session).chain.chainId, chainId)
})

await checkAsync('/relay pause acts as the human: the goal pauses and the audit actor is the host', async () => {
  const world = fakeWorld()
  const goals = withGoals(world, { 'session-old': goalView() })
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'pause'))
  assert.equal(result.kind, 'success', result.text)
  assert.equal(goals.views.get('session-old').phase, 'paused')
  assert.equal(auditOf(world, 'chain.paused')[0].actor, 'host')
  world.engine.dispose()
})

await checkAsync('/relay cluster starts a planning chain and /relay launch opens the sessions', async () => {
  const world = fakeWorld()
  withPlanMode(world, { 'session-planner': { active: false } })
  const { agent, sent } = plannerIn(world)
  const missing = await handleRelayCommand(world.engine, commandInvocation(agent, 'cluster'))
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /objective is required/)
  const started = await handleRelayCommand(world.engine, commandInvocation(agent, 'cluster build the thing together'))
  assert.equal(started.kind, 'success', started.text)
  assert.match(started.text, /planning prompt/)
  assert.match(started.text, /\/relay launch/)
  assert.match(sent[0], /<relay_cluster_planning>/)
  assert.equal(world.engine.locate(agent.session).chain.status, 'planning')
  const early = await handleRelayCommand(world.engine, commandInvocation(agent, 'launch'))
  assert.equal(early.kind, 'error')
  assert.match(early.text, /has no launch plan/)
  assert.match((await handleRelayCommand(world.engine, commandInvocation(agent, 'explode'))).text, /cluster <objective> \| launch/, 'the usage text lists cluster and launch')

  const cluster = clusterWorld()
  cluster.engine.proposeCluster({ agent: cluster.head, groups: [clusterGroup('fast', ['F002']), clusterGroup('other', ['F003'])] })
  const launched = await handleRelayCommand(cluster.engine, commandInvocation(cluster.head, 'launch'))
  assert.equal(launched.kind, 'success', launched.text)
  assert.ok(launched.text.includes('session-w1'))
  assert.match(launched.text, /G2/)
  assert.equal(cluster.local.readChain(cluster.chain.chainId).status, 'active')
})

await checkAsync('handoffNow hands a planning chain over, from the engine and from /relay handoff', async () => {
  const world = clusterWorld()
  planningBrief(world)
  await world.engine.handoffNow({ chainId: world.chain.chainId })
  assert.equal(world.calls.filter(call => call.kind === 'create').length, 1)
  const second = clusterWorld()
  planningBrief(second)
  const result = await handleRelayCommand(second.engine, commandInvocation(second.head, 'handoff'))
  assert.equal(result.kind, 'success')
  assert.equal(second.calls.filter(call => call.kind === 'create').length, 1)
})

await checkAsync('the agent/created handler schedules an evaluation for every session of a chain, worker or head, and for no other', async () => {
  const { world } = await launchedWithGoals()
  const handlers = new Map()
  const cleanups = []
  const ctx = {
    logger: { warn: () => {} },
    get: name => world.engine.ctx.get(name),
    provide: () => {},
    effect: (fn) => { cleanups.push(fn()) },
    on: (event, handler) => { handlers.set(event, handler); return () => {} },
    inject: () => {},
    tools: { register: () => () => {} },
  }
  const scheduled = []
  const original = RelayEngine.prototype.scheduleEvaluate
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-apply-home-'))
  RelayEngine.prototype.scheduleEvaluate = function record(sessionId, delayMs) { scheduled.push([sessionId, delayMs]) }
  try {
    applyPlugin(ctx, {})
    const created = handlers.get('agent/created')
    assert.equal(typeof created, 'function')
    created({ agent: world.agents.get('session-w1') })
    created({ agent: world.head })
    const stranger = world.makeAgent('session-stranger')
    stranger.session.header.cwd = mkdtempSync(join(tmpdir(), 'relay-stranger-'))
    created({ agent: stranger })
    assert.deepEqual(scheduled, [['session-w1', 2000], ['session-head', 2000]])
  } finally {
    RelayEngine.prototype.scheduleEvaluate = original
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  }
})

await checkAsync('the update check sees commits behind the upstream branch', async () => {
  const { base, pkgDir } = await updateFixture()
  const check = await checkPluginUpdate(pkgDir, { wait: true })
  assert.equal(check.reason, 'ok')
  assert.equal(check.available, true)
  assert.equal(check.behind, 1)
  assert.equal(check.latestVersion, '1.1.0')
  assert.equal(check.dirty, false)
  const applied = await applyPluginUpdate(pkgDir)
  assert.equal(applied.ok, true)
  assert.equal(applied.version, '1.1.0')
  assert.equal(applied.reloadRequired, true)
  const after = await checkPluginUpdate(pkgDir, { wait: true })
  assert.equal(after.available, false)
  rmSync(base, { recursive: true, force: true })
})

await checkAsync('an update refuses a dirty working tree', async () => {
  const { base, pkgDir } = await updateFixture()
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-longtask-relay', version: '1.0.0', dirty: true }))
  const applied = await applyPluginUpdate(pkgDir)
  assert.equal(applied.ok, false)
  assert.equal(applied.reason, 'dirty')
  rmSync(base, { recursive: true, force: true })
})

await checkAsync('an update check reports a package outside git', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-nogit-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-longtask-relay', version: '1.0.0' }))
  const check = await checkPluginUpdate(dir)
  assert.equal(check.reason, 'not-git')
  assert.equal(check.currentVersion, '1.0.0')
  const applied = await applyPluginUpdate(dir)
  assert.equal(applied.ok, false)
  rmSync(dir, { recursive: true, force: true })
})

await checkAsync('RelayRemote keeps the DSH remote descriptor and config editor path', async () => {
  const world = fakeWorld()
  const entries = [{ options: { id: 'longtask-relay' } }]
  let edited = null
  const baseGet = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'configEditor'
    ? { entries: () => entries, edit: async (entry, build) => { edited = build(entry) } }
    : baseGet(name))
  const remote = new RelayRemote(world.engine)
  const descriptor = Object.getOwnPropertyDescriptor(RelayRemote.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods')
  assert.ok(descriptor?.value?.methods?.some(method => method.method === 'decideRulings'))
  assert.ok(descriptor?.value?.methods?.some(method => method.method === 'checkUpdate'))
  assert.equal(descriptor.value.methods.some(method => method.method === 'provideRelay'), false)
  const got = remote.getConfig()
  assert.equal(got.editable, true)
  assert.equal(typeof got.config.wrapupRatio, 'number')
  const saved = await remote.saveConfig({ wrapupRatio: 0.4, handoffRatio: 0.6 })
  assert.equal(saved.config.wrapupRatio, 0.4)
  assert.equal(edited.wrapupRatio, 0.4)
  assert.equal(edited.handoffRatio, 0.6)
})

await checkAsync('userWords can be delivered to a DSH interactive session', async () => {
  const world = fakeWorld()
  const blocked = world.engine.checkpoint({
    agent: world.oldAgent,
    blocked: true,
    blocker: { kind: 'decision', action: 'need authorization to continue', userWords: 'I authorize this action' },
  })
  assert.notEqual(blocked.ok, false, JSON.stringify(blocked))
  const remote = new RelayRemote(world.engine)
  const sent = remote.sayToSession(world.chain.chainId, null, 'I authorize this action')
  assert.equal(sent.sessionId, 'session-old')
  const delivered = world.calls.filter(call => call.kind === 'followup' && call.text === 'I authorize this action')
  assert.equal(delivered.length, 1, JSON.stringify(world.calls))
  assert.equal(world.local.readChain(world.chain.chainId).blocker ?? null, null)
})

check('unrelated session events stay bounded and are dropped with the session', () => {
  const world = fakeWorld()
  for (let index = 0; index < 700; index += 1) world.engine.noteActivity(`session-unrelated-${index}`)
  assert.ok(world.engine.recentActivity.size <= 512, 'recent activity must stay bounded')
  assert.equal(world.engine.stats.has('session-unrelated-699'), false, 'unrelated events must not allocate per-session stats')
  world.engine.statsFor('session-old').lastEventAt = Date.now()
  world.engine.noteActivity('session-old')
  assert.equal(world.engine.recentActivity.has('session-old'), false, 'a chain member records activity in its stats')
  world.engine.forgetSession('session-old')
  assert.equal(world.engine.stats.has('session-old'), false)
  assert.equal(world.engine.members.has('session-old'), false)
})

await checkAsync('DSH port: continuity notes are head-only, revisioned, durable and scoped for workers', async () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, autoContinue: false })
  const chainId = world.chain.chainId
  const first = world.engine.checkpoint({
    agent: world.oldAgent,
    chainId,
    continuity: { revision: 0, corrections: 'keep CLI flags', decisions: 'reuse events', risks: 'untested prod', next: 'run tests' },
  })
  assert.equal(first.continuityRevision, 1)
  assert.equal(world.engine.fingerprints.get(chainId), undefined, 'continuity alone must not freeze the feature list')
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, chainId, continuity: { revision: 0, next: 'x' } }),
    error => error instanceof RelayError && error.code === 'stale_context',
  )
  world.local.update(chainId, (record) => {
    record.sessions.push({ sessionId: 'session-worker-c', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  const worker = { id: 'session-worker-c', session: { id: 'session-worker-c', header: { cwd: world.local.cwd } }, status: 'idle', followup() {}, inject() {} }
  world.engine.members.set('session-worker-c', { chainId, truthDir: world.local.truthDir })
  assert.throws(
    () => world.engine.checkpoint({ agent: worker, chainId, continuity: { revision: 1, next: 'overwrite' } }),
    error => error instanceof RelayError && error.code === 'not_head',
  )
  const second = world.engine.checkpoint({ agent: world.oldAgent, chainId, continuity: { revision: 1, decisions: '' } })
  assert.equal(second.continuityRevision, 2)
  const detail = world.engine.detail(chainId)
  assert.equal(detail.continuity.corrections, 'keep CLI flags')
  assert.equal(detail.continuity.decisions, undefined)
  assert.deepEqual(detail.evidenceGaps, evidenceGaps(world.local.readFeatures(chainId).features))
  assert.match(continuityLines({ continuity: detail.continuity }, true).join(' '), /run tests/)
  assert.doesNotMatch(continuityLines({ continuity: detail.continuity }, false).join(' '), /run tests/)
})

await checkAsync('DSH port: named design documents hold the freeze until a human confirms going without a baseline', async () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, autoContinue: false })
  const { agent, dir } = outsiderIn(world, 'session-origin')
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'docs', 'design.md'), '# Design\n## Login\n')
  const started = world.engine.start({ agent, objective: 'Implement docs/design.md', cwd: dir })
  assert.deepEqual(started.noBaseline.documents, ['docs/design.md'])
  const local = world.engine.storeFor(world.engine.members.get('session-origin').truthDir)
  local.writeFeatures(started.chainId, { version: 1, objective: 'o', features: [{ id: 'F1', title: 'login', acceptance: ['a password of 8 characters is accepted'] }] })
  const refused = world.engine.checkpoint({ agent, chainId: started.chainId, features: [{ id: 'F1', notes: 'ready' }] })
  assert.equal(refused.code, 'baseline_absent')
  assert.equal(world.engine.fingerprints.get(started.chainId), undefined)
  assert.equal(world.engine.status().find(item => item.chainId === started.chainId).noBaselinePending.documents[0], 'docs/design.md')
  assert.throws(
    () => world.engine.confirmNoBaseline({ chainId: started.chainId, seen: '["docs/other.md"]' }),
    /变化/,
    'a confirmation based on a stale document list is rejected',
  )
  world.engine.confirmNoBaseline({ chainId: started.chainId, seen: JSON.stringify(started.noBaseline.documents) })
  assert.equal(world.engine.status().find(item => item.chainId === started.chainId).noBaselinePending, null)
  const accepted = world.engine.checkpoint({ agent, chainId: started.chainId, features: [{ id: 'F1', notes: 'ready' }] })
  assert.equal(accepted.code, undefined, JSON.stringify(accepted))
  assert.notEqual(world.engine.fingerprints.get(started.chainId), undefined)
})

await checkAsync('DSH port: partial coverage requires rest and accepted rests survive finish', async () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, autoContinue: false })
  const chainId = world.chain.chainId
  assert.throws(
    () => world.engine.checkpoint({ agent: world.oldAgent, chainId, features: [{ id: 'F001', passes: true, evidence: 'ran: exit 0', coverage: 'partial' }] }),
    /where the part it left unverified goes/,
  )
  const passed = world.engine.checkpoint({
    agent: world.oldAgent,
    chainId,
    features: [{ id: 'F001', passes: true, evidence: 'ran: exit 0', coverage: 'partial', rest: { what: 'real deployment', kind: 'deferred', ref: 'issue #12' } }],
  })
  assert.equal(passed.code, undefined, JSON.stringify(passed))
  assert.deepEqual(world.engine.detail(chainId).features[0].rest, { what: 'real deployment', kind: 'deferred', ref: 'issue #12' })
  const accepted = world.engine.acceptCoverage({ chainId, featureId: 'F001', accepted: true })
  assert.equal(accepted.acceptedBy, 'human')
  const finished = world.engine.finish({ agent: world.oldAgent, chainId, evidence: 'all pass' })
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.equal(finished.acceptedPartialCoverage?.[0]?.rest?.ref, 'issue #12')
})

await checkAsync('DSH port: verify approvals reject stale refs and accept the shown command/script binding', async () => {
  const world = fakeWorld({
    pluginVerify: true, requireCommandApproval: true, independentReview: false,
    requireHumanFinish: false, requireAcceptance: false, requireStrongEvidence: false, cooldownMs: 0,
  })
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.features[0].verify = 'node -e "process.exit(0)"'
  world.local.writeFeatures(chainId, document)
  const entry = world.engine.detail(chainId).commands.find(command => command.approved !== true)
  assert.ok(entry?.ref, 'detail commands must carry the approval ref')
  assert.throws(
    () => world.engine.approveCommands({ chainId, commands: [entry.command], refs: ['stale-ref'] }),
    error => error instanceof RelayError && error.code === 'stale_approval',
  )
  const approved = world.engine.approveCommands({ chainId, commands: [entry.command], refs: [entry.ref] })
  assert.equal(approved.approved, 1)
  await new Promise(resolve => setTimeout(resolve, 150))
})

await checkAsync('DSH port: remoteGate is its own approved gate and can be waived for one finish', async () => {
  const world = fakeWorld({
    pluginVerify: true, requireCommandApproval: true, independentReview: false,
    requireHumanFinish: false, requireAcceptance: false, requireStrongEvidence: false, cooldownMs: 0,
  })
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.remoteGate = 'node -e "process.exit(0)"'
  world.local.writeFeatures(chainId, document)
  const entry = world.engine.detail(chainId).commands.find(command => command.remote === true)
  assert.ok(entry?.ref, 'remoteGate must be listed with its approval ref')
  assert.equal(entry.approved, false, 'remoteGate waits for human approval like verifyFull')
  world.engine.approveCommands({ chainId, commands: [entry.command], refs: [entry.ref] })
  const approved = world.engine.detail(chainId).commands.find(command => command.remote === true)
  assert.equal(approved.approved, true)
  const waived = world.engine.waiveVerifyFull({ chainId, reason: 'CI is unavailable right now' })
  assert.equal(waived.waiver.reason, 'CI is unavailable right now')
  assert.equal(waived.waiver.remote, entry.command, 'a waiver for a remoteGate-only chain names the gate it covers')
  assert.equal(waived.waiver.command, '')
  await new Promise(resolve => setTimeout(resolve, 150))
})

check('DSH port: native token usage is cumulative, idempotent, priced and enforces maxChainTokens', () => {
  const world = fakeWorld({ maxChainTokens: 100, inputCnyPerMillion: 1, cachedCnyPerMillion: 0.5, outputCnyPerMillion: 2, maxChainCostCny: 0, cooldownMs: 0 })
  const chainId = world.chain.chainId
  const usage = { uncachedInputTokens: 60, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0 }
  world.engine.noteUsage('session-old', { breakdown: usage })
  let chain = world.local.readChain(chainId)
  assert.equal(chain.tokens, 110)
  assert.equal(chain.estimates, undefined, 'new chains price from token marks on read')
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 130000, 'configured prices estimate cost in nano-CNY')
  assert.equal(chain.blocker?.kind, 'external')
  assert.match(chain.blocker.action, /maxChainTokens/)
  world.engine.noteUsage('session-old', { breakdown: usage })
  assert.equal(world.local.readChain(chainId).tokens, 110, 'the same cumulative usage is not counted twice')
  world.engine.noteUsage('session-old', { breakdown: { ...usage, outputTokens: 40 } })
  assert.equal(world.local.readChain(chainId).tokens, 120, 'only the delta is added')
  // DSH's tokenUsage projection replaces a retry sample inside the same step:
  // a lower total is a replacement, not a fresh bill for the whole log.
  world.engine.noteUsage('session-old', { breakdown: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(chainId).tokens, 120, 'a retry replacement does not double-count the session total')
  world.engine.noteUsage('session-old', { breakdown: { uncachedInputTokens: 1, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(chainId).tokens, 120, 'growth that stays below the high-water mark is not charged again')
  world.engine.noteUsage('session-old', { breakdown: { uncachedInputTokens: 61, outputTokens: 49, cacheReadTokens: 20, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(chainId).tokens, 130, 'only growth above the high-water mark is charged')
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 169000, 'the estimate follows the high-water buckets')
})

check('DSH port: configured CNY prices price already-recorded token usage on read', () => {
  const world = fakeWorld({ inputCnyPerMillion: 0, cachedCnyPerMillion: 0, outputCnyPerMillion: 0, cooldownMs: 0 })
  const chainId = world.chain.chainId
  world.engine.noteUsage('session-old', { breakdown: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0 } })
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 0, 'no cost shows while prices are 0')
  // Setting the prices later reprices the usage already on record.
  world.engine.config.inputCnyPerMillion = 1
  world.engine.config.cachedCnyPerMillion = 0.5
  world.engine.config.outputCnyPerMillion = 2
  const expectedNano = 3000000 // (1000*1 + 2000*0.5 + 500*2) / 1e6 yuan
  const listed = world.engine.status().find(chain => chain.chainId === chainId)
  assert.equal(listed.estimatedCnyNano, expectedNano, `status reprices recorded usage: ${listed.estimatedCnyNano}`)
  const detail = world.engine.detail(chainId)
  assert.equal(detail.chain.estimatedCnyNano, expectedNano, `detail reprices recorded usage: ${detail.chain.estimatedCnyNano}`)
  assert.equal(listed.sessionsDetail.find(session => session.sessionId === 'session-old').estimatedCnyNano, expectedNano, 'the session row reprices recorded usage')
  // The next sample keeps the same estimate; new-model usage is priced on read, not persisted.
  world.engine.noteUsage('session-old', { breakdown: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(chainId).estimates, undefined, 'no legacy estimates are written')
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, expectedNano, 'the estimate is stable across samples')
})

check('DSH port: relay_status includeContext shows head-only next only to the current non-reviewer head', () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 })
  const chainId = world.chain.chainId
  world.engine.checkpoint({ agent: world.oldAgent, chainId, continuity: { revision: 0, corrections: 'keep flags', next: 'head next step' } })
  world.local.update(chainId, (record) => {
    record.sessions.push({ sessionId: 'session-worker-x', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
    record.sessions.push({ sessionId: 'session-reviewer-x', role: 'reviewer', index: 2, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  const registered = new Map()
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, world.engine)
  const tool = registered.get('relay_status')
  const head = tool.execute({ chainId, includeContext: true }, { agent: { id: world.oldAgent.id, session: { header: { delegationDepth: 0 } } } })
  assert.equal(head.context.continuity.next, 'head next step')
  const worker = tool.execute({ chainId, includeContext: true }, { agent: { id: 'session-worker-x', session: { header: { delegationDepth: 0 } } } })
  assert.equal(worker.context.continuity.corrections, 'keep flags')
  assert.equal(worker.context.continuity.next, undefined, 'a worker must not see the head-only next step')
  const reviewer = tool.execute({ chainId, includeContext: true }, { agent: { id: 'session-reviewer-x', session: { header: { delegationDepth: 0 } } } })
  assert.equal(reviewer.context.continuity.next, undefined, 'a reviewer must not see the head-only next step')
  const outsider = tool.execute({ chainId, includeContext: true }, { agent: { id: 'outsider-session', session: { header: { delegationDepth: 0 } } } })
  assert.equal(outsider.context.continuity.next, undefined, 'a non-member must not see the head-only next step')
})

check('DSH port: compactTokenLimit lowers the effective wrap-up window without touching the model', () => {
  const world = fakeWorld({ compactTokenLimit: 500, wrapupRatio: 0.5, handoffRatio: 0.7, cooldownMs: 0 })
  const pressure = world.engine.pressure(world.oldAgent.session)
  assert.equal(pressure.window, 500)
  world.setRatio(0.6)
  assert.ok(world.engine.pressure(world.oldAgent.session).ratio > 1)
})

check('DSH port: maxConcurrentSessions counts live relay-opened sessions and excludes the initializer', async () => {
  const world = fakeWorld({ maxConcurrentSessions: 1 })
  const chainId = world.chain.chainId
  assert.equal(world.engine.capacityRefusal(), null, 'the initializer is the user session and does not count')
  assert.deepEqual(world.engine.capacityUsage(), { max: 1, used: 0 }, 'the overview reads the same gate count')
  world.local.update(chainId, (record) => {
    record.sessions.push({ sessionId: 'session-new', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  world.newAgent.status = 'running'
  assert.match(world.engine.capacityRefusal(), /maxConcurrentSessions/)
  assert.deepEqual(world.engine.capacityUsage(), { max: 1, used: 1 })
  world.newAgent.status = 'idle'
  world.engine.freshSessions.add('session-new')
  assert.match(world.engine.capacityRefusal(), /maxConcurrentSessions/, 'a freshly created session holds its place until its first event')
  assert.equal(world.engine.capacityUsage().used, 1, 'a fresh session is shown as occupying its place')
  world.engine.noteActivity('session-new')
  assert.equal(world.engine.capacityRefusal(), null, 'an idle session that already ran releases its place, even after a reload')
  assert.deepEqual(world.engine.capacityUsage(), { max: 1, used: 0 })
  world.engine.freshSessions.add('session-unlisted')
  assert.match(world.engine.capacityRefusal(), /maxConcurrentSessions/, 'a just-created session not yet written into chain.sessions still holds its place')
  assert.equal(world.engine.capacityUsage().used, 1)
  world.engine.freshSessions.delete('session-unlisted')
})

check('DSH port: background session places are shared across every chain of the Host, not per chain', () => {
  const world = fakeWorld({ maxConcurrentSessions: 2 })
  world.local.update(world.chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-new', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  world.newAgent.status = 'running'
  assert.deepEqual(world.engine.capacityUsage(), { max: 2, used: 1 }, 'one chain with one running worker leaves the other place free')
  assert.equal(world.engine.capacityRefusal(), null)
  const second = world.local.create({ objective: 'second chain', cwd: world.chain.cwd, maxHandoffs: 4 })
  world.local.update(second.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-old', role: 'worker', index: 1, joinedAt: new Date().toISOString(), parentSessionId: 'session-x' })
  })
  world.oldAgent.status = 'running'
  world.engine.chainIndex.remember(world.local.readChain(second.chainId))
  assert.deepEqual(world.engine.capacityUsage(), { max: 2, used: 2 }, 'another chain\'s running worker takes from the same pool')
  assert.match(world.engine.capacityRefusal(), /后台会话已有 2 个在运行.*上限 2（maxConcurrentSessions）/, 'the next background session is refused once the shared pool is full')
  assert.deepEqual(new RelayRemote(world.engine).listChains().capacity, { max: 2, used: 2 }, 'the panel receives the same figure the creation gate uses')
})

check('sessionView feature briefs carry acceptedAt so the session tab uses the same acceptance gate as the engine', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.features[0].passes = true
  document.features[0].coverage = 'partial'
  document.features[0].acceptedBy = 'human'
  world.local.writeFeatures(chainId, document)
  let listed = world.engine.sessionView('session-old').mainlineFeatures.find(feature => feature.id === 'F001')
  assert.equal(listed.acceptedBy, 'human')
  assert.equal(listed.acceptedAt, null, 'the brief must expose the missing stamp instead of leaving the tab to assume acceptance')
  const at = '2026-12-25T00:00:00.000Z'
  document.features[0].acceptedAt = at
  world.local.writeFeatures(chainId, document)
  listed = world.engine.sessionView('session-old').mainlineFeatures.find(feature => feature.id === 'F001')
  assert.equal(listed.acceptedAt, at, 'a stamped acceptance reaches the session tab')
})

check('status counts one pending merge per finished worktree group so the light poll lists the same cards as the inbox', () => {
  const world = fakeWorld({ maxConcurrentSessions: 2 })
  const chainId = world.chain.chainId
  const document = world.local.readFeatures(chainId)
  document.features = [
    { id: 'F001', title: 'a', passes: true, verify: 'npm test', coverage: 'full' },
    { id: 'F002', title: 'b', passes: true, verify: 'npm test', coverage: 'full' },
  ]
  world.local.writeFeatures(chainId, document)
  world.local.update(chainId, (record) => {
    record.launchPlan = {
      groups: [
        { id: 'G1', title: 'one', features: ['F001'] },
        { id: 'G2', title: 'two', features: ['F002'] },
        { id: 'G3', title: 'three', features: ['F009'] },
      ],
      results: [
        { id: 'G1', launched: true, worktree: 'D:/w1' },
        { id: 'G2', launched: true, worktree: 'D:/w2' },
        { id: 'G3', launched: true, worktree: 'D:/w3' },
      ],
    }
  })
  const listed = new RelayRemote(world.engine).listChains().chains.find(chain => chain.chainId === chainId)
  assert.ok(listed.waitingOn.includes('merge'))
  assert.equal(listed.mergesPending, 2, 'two finished groups are two actionable merge cards')
  assert.equal(world.engine.mergeGroupsPending(world.local.readChain(chainId), world.local.readFeatures(chainId)).length, 2)
})

check('listChains shares one chain-record read per chain between status and the capacity figure', () => {
  const world = fakeWorld({ maxConcurrentSessions: 2 })
  world.engine.statusCache = null
  let reads = 0
  const original = world.local.readChainFromDisk.bind(world.local)
  world.local.readChainFromDisk = (id) => {
    if (id === world.chain.chainId) reads += 1
    return original(id)
  }
  const listed = new RelayRemote(world.engine).listChains()
  assert.ok(listed.chains.some(chain => chain.chainId === world.chain.chainId))
  assert.deepEqual(listed.capacity, { max: 2, used: 0 })
  assert.equal(reads, 1, 'status and capacityUsage must share the poll\'s chain record read instead of reading the record twice')
})

check('DSH port: origin gap overflow stays pending for the human after the first batch is decided', () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 })
  const chainId = world.chain.chainId
  const gaps = Array.from({ length: 65 }, (_, index) => ({ section: `S${index}`, requirement: `requirement ${index}` }))
  world.engine.noteOriginGaps(chainId, gaps, 'review')
  let state = world.local.readChain(chainId).originGaps
  assert.equal(state.items.length, 60)
  assert.equal(state.more, 5)
  assert.equal(state.overflow.length, 5)
  const seen = JSON.stringify(world.engine.detail(chainId).originGapsPending.items)
  const decided = world.engine.decideOriginGaps({ chainId, hand: true, seen })
  assert.equal(decided.status, 'handed')
  assert.equal(decided.count, 60)
  state = world.local.readChain(chainId).originGaps
  assert.equal(state.status, 'pending', 'the remaining overflow is waiting for a second decision')
  assert.equal(state.items.length, 5)
  assert.equal(state.more, 0)
  assert.equal(world.engine.noteOriginGaps(chainId, [{ section: 'S64', requirement: 'requirement 64' }], 'review'), 0, 'an overflow item already pending is not fresh again')
  assert.equal(world.engine.noteOriginGaps(chainId, [{ section: 'NEW', requirement: 'new requirement' }], 'review'), 1)
  state = world.local.readChain(chainId).originGaps
  assert.equal(state.items.length, 6)
  assert.ok(state.items.some(item => item.section === 'NEW'))
  assert.equal(state.settled.length, 60)
})

check('DSH port: tool policy restricts reviewers to read-only/relay tools and hides MCP tools from relay-only workers', async () => {
  const world = fakeWorld({ workerMcp: 'relay', cooldownMs: 0 })
  const chainId = world.chain.chainId
  const names = ['read', 'write', 'relay_review', 'relay_status', 'mcp__playwright__browser_click', 'mcp__other__do']
    const makeAgent = (id, { visibleNames = names, restrictableNames = names, failRestrict = false } = {}) => {
    const filters = []
    const guards = []
    const scopes = []
    const agent = {
      id,
      session: { id, header: { cwd: world.local.cwd } },
      filters,
      guards,
      ctx: { get: name => (name === 'tools' ? {
          getAll: scope => { scopes.push(scope); return visibleNames.map(name => ({ name })) },
          names: scope => { scopes.push(scope); return { restrictable: restrictableNames } },
          restrict: filter => {
            if (failRestrict) throw new Error('restrict unavailable')
            filters.push(filter)
            return () => {}
          },
        guard: guard => { guards.push(guard); return () => {} },
      } : undefined) },
    }
    return Object.assign(agent, { scopes })
  }
  world.local.update(chainId, (record) => {
    record.sessions.push({ sessionId: 'session-rev', role: 'reviewer', index: 1, joinedAt: new Date().toISOString(), parentSessionId: null })
    record.sessions.push({ sessionId: 'session-w', role: 'worker', index: 2, joinedAt: new Date().toISOString(), parentSessionId: 'session-old' })
  })
  const reviewer = makeAgent('session-rev')
  world.engine.members.set('session-rev', { chainId, truthDir: world.local.truthDir })
  applyNativeToolPolicy(world.engine.ctx, world.engine, reviewer)
  assert.deepEqual(reviewer.filters[0], { allow: ['read', 'relay_review', 'relay_status'] })
  assert.equal(reviewer.scopes[0], reviewer, 'tools.getAll must receive the agent scope, not an unscoped lookup')
  assert.equal(typeof reviewer.guards[0]({ name: 'write' }), 'string', 'a reviewer must be denied write tools even if they stay visible')
  assert.equal(reviewer.guards[0]({ name: 'read' }), undefined)
  const worker = makeAgent('session-w')
  world.engine.members.set('session-w', { chainId, truthDir: world.local.truthDir })
  applyNativeToolPolicy(world.engine.ctx, world.engine, worker)
  assert.deepEqual(worker.filters[0], { deny: ['mcp__playwright__browser_click', 'mcp__other__do'] })
  assert.equal(typeof worker.guards[0]({ name: 'mcp__other__do' }), 'string', 'a relay-only worker must be denied MCP tools even if they stay visible')
  assert.equal(worker.guards[0]({ name: 'write' }), undefined)
    assert.equal(world.engine.toolRestrictions.has('session-w'), true)
    world.engine.forgetSession('session-w')
    assert.equal(world.engine.toolRestrictions.has('session-w'), false)
    // A PTC root exposes only run_code from getAll; restrictable lists the
    // bindings the program can call, and the guard sees both levels.
    const ptcReviewer = makeAgent('session-rev', { visibleNames: ['run_code'], restrictableNames: names })
    applyNativeToolPolicy(world.engine.ctx, world.engine, ptcReviewer)
    assert.deepEqual(ptcReviewer.filters[0], { allow: ['read', 'relay_review', 'relay_status'] })
    assert.equal(ptcReviewer.guards[0]({ name: 'run_code' }), undefined, 'the top-level PTC program entry is allowed after restrict succeeds')
    assert.equal(ptcReviewer.guards[0]({ name: 'read', parent: { name: 'run_code' } }), undefined)
    assert.equal(typeof ptcReviewer.guards[0]({ name: 'write', parent: { name: 'run_code' } }), 'string', 'inner write calls are denied')
    assert.equal(typeof ptcReviewer.guards[0]({ name: 'run_code', parent: { name: 'run_code' } }), 'string', 'nested run_code is denied')
    const failedPtc = makeAgent('session-rev', { visibleNames: ['run_code'], restrictableNames: names, failRestrict: true })
    applyNativeToolPolicy(world.engine.ctx, world.engine, failedPtc)
    assert.equal(typeof failedPtc.guards[0]({ name: 'run_code' }), 'string', 'without restrict, even the PTC entry stays closed')
  })

check('DSH port: notification attention includes blockers, user words, limits and origin gaps', () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 })
  world.engine.checkpoint({ agent: world.oldAgent, blocked: true, blocker: { kind: 'decision', action: 'need authorization', userWords: 'I authorize this' } })
  let kinds = attentionItems(world.engine).map(item => item.kind)
  assert.ok(kinds.includes('user-words'), JSON.stringify(kinds))
  world.engine.checkpoint({ agent: world.oldAgent, blocker: { kind: 'decision', action: 'pick one', options: ['A', 'B'], recommend: { option: 1, why: 'cheaper' } } })
  kinds = attentionItems(world.engine).map(item => item.kind)
  assert.ok(kinds.includes('blocker'), JSON.stringify(kinds))
  assert.ok(!kinds.includes('user-words'))
})

await checkAsync('DSH port: Feishu inbox items carry button actions and presses dispatch through RelayRemote', async () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, cooldownMs: 0 })
  world.engine.checkpoint({ agent: world.oldAgent, blocked: true, blocker: { kind: 'decision', action: 'pick one', options: ['A', 'B'], recommend: { option: 1, why: 'cheaper' } } })
  const items = waitingItems(world.engine.status(), {
    detail: chainId => world.engine.detail(chainId),
    headGone: () => false,
    resumeOf: () => null,
  })
  const blocker = items.find(item => item.kind === 'blocker')
  assert.equal(blocker.action.type, 'answer-blocker')
  const remote = new RelayRemote(world.engine)
  const outcome = await actOnCard(remote, blocker, 'choose:1', { by: 'ou_tester' })
  assert.match(outcome, /已选/)
  assert.equal(world.local.readChain(world.chain.chainId).blocker ?? null, null)
})

await checkAsync('DSH port: a user-cancelled turn pauses supervision until the human speaks again', async () => {
  const world = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7, cooldownMs: 0 })
  world.setRatio(0.9)
  world.engine.noteUserInterrupt('session-old')
  assert.ok(world.local.readChain(world.chain.chainId).sessions[0].userInterruptedAt, 'the cancellation is durable across a reload')
  await world.engine.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 0)
  const reloaded = world.rebuild()
  reloaded.members.set('session-old', { chainId: world.chain.chainId, truthDir: world.local.truthDir })
  await reloaded.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 0, 'a reload keeps the cancelled state')
  // An explicit human resume clears it.
  reloaded.setPaused({ chainId: world.chain.chainId, paused: true })
  reloaded.setPaused({ chainId: world.chain.chainId, paused: false })
  assert.equal(world.local.readChain(world.chain.chainId).sessions[0].userInterruptedAt, undefined)
  await reloaded.evaluate(world.oldAgent)
  assert.equal(world.calls.filter(call => /<relay_wrapup>/.test(call.text ?? '')).length, 1)
})

check('DSH port: markdown origin documents are tracked against the confirmed snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-origin-snapshot-'))
  try {
    writeFileSync(join(dir, 'baseline.md'), [
      'origin: SPEC.md',
      '- [A1] Refund within seven days',
      '  section: Refunds',
      '  bar: a refund of the full amount is produced',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'SPEC.md'), '# Spec\n## Refunds\nold requirement\n')
    const baseline = loadBaseline(dir, 'baseline.md')
    const snapshot = originHashes(dir, baseline)
    assert.ok(typeof snapshot['SPEC.md'] === 'string' && snapshot['SPEC.md'].length === 64)
    assert.deepEqual(originChangedPaths(dir, baseline, snapshot), [], 'an unchanged markdown origin is not reported')
    writeFileSync(join(dir, 'SPEC.md'), '# Spec\n## Refunds\nnew requirement added after confirmation\n')
    assert.deepEqual(originChangedPaths(dir, baseline, snapshot), ['SPEC.md'], 'a changed markdown origin is reported from the confirmed snapshot')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('DSH port: Feishu sidecar remotely authorizes a relay approval once and refuses other approvers', async () => {
  const cards = []
  const patches = []
  let trigger
  const sdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            create: async ({ data }) => {
              cards.push(JSON.parse(data.content))
              return { data: { message_id: `om_${cards.length}` } }
            },
            patch: async ({ path, data }) => {
              patches.push({ messageId: path.message_id, card: JSON.parse(data.content) })
              return { data: {} }
            },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class {
      register(handlers) {
        trigger = handlers['card.action.trigger']
        return this
      }
    },
    WSClient: class {
      start() { return Promise.resolve() }
      close() {}
      getConnectionStatus() { return { state: 'connected' } }
    },
  }
  const world = fakeWorld({
    feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test',
    feishuChatId: 'oc_test', feishuApprovers: 'ou_owner', cooldownMs: 0,
  })
  const home = mkdtempSync(join(tmpdir(), 'relay-feishu-sidecar-'))
  const service = startFeishuWatch({}, world.engine, world.remote, home, { loadSdk: async () => sdk })
  try {
    await service.sync()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(service.ready(), true)
    const pending = service.authorize({ agent: world.oldAgent, toolName: 'bash', callId: 'call-1', reason: 'run a diagnostic command' })
    for (let i = 0; i < 20 && cards.length === 0; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(cards.length, 1)
    const allow = cards[0].body.elements.find(element => element.tag === 'button' && element.text?.content === '允许本次')
    assert.ok(allow, 'the authorization card offers an allow button')
    const value = allow.behaviors[0].value
    const refused = await trigger({ operator: { open_id: 'ou_other' }, context: { open_message_id: 'om_1' }, action: { value, form_value: {} } })
    assert.match(refused.toast.content, /不在审批人名单/)
    const allowed = await trigger({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_1' }, action: { value, form_value: {} } })
    assert.equal(allowed.toast.type, 'success')
    assert.equal(await pending, 'allowed-once')
    assert.equal(world.calls.filter(call => call.kind === 'followup').length, 0, 'an approval does not send a relay prompt')
    // Cancellation settles fail-closed and patches the card.
    const controller = new AbortController()
    const cancelled = service.authorize({ agent: world.oldAgent, toolName: 'bash', reason: 'second', signal: controller.signal })
    for (let i = 0; i < 20 && cards.length < 2; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(cards.length, 2)
    controller.abort()
    assert.equal(await cancelled, 'cancelled')
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(patches.some(patch => /已取消/.test(JSON.stringify(patch.card))))
    const record = world.local.readChain(world.chain.chainId)
    assert.ok(record, 'the chain remains intact')
  } finally {
    service.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

await checkAsync('DSH port: Feishu sidecar plugin waits for relay, installs a prepended approval waterfall, and delegates when unconfigured', async () => {
  const world = fakeWorld({ cooldownMs: 0 })
  assert.equal(feishuSidecarName, 'longtask-relay-feishu')
  assert.deepEqual(feishuSidecarInject, ['relay'])
  const relayService = { engine: world.engine }
  const listeners = []
  const cleanups = []
  const ctx = {
    get: service => (service === 'relay' ? relayService : undefined),
    relay: relayService,
    on: (event, handler, options) => {
      listeners.push({ event, handler, options })
      return () => {}
    },
    effect: fn => {
      cleanups.push(fn())
      return () => {}
    },
  }
  applyFeishuSidecar(ctx)
  try {
    assert.equal(listeners.length, 1)
    assert.equal(listeners[0].event, 'approval/request')
    assert.equal(listeners[0].options?.prepend, true)
    const native = await listeners[0].handler({ agent: world.oldAgent, toolName: 'bash' }, async () => 'native-answer')
    assert.equal(native, 'native-answer', 'without Feishu credentials the sidecar must delegate to native approval')
    const stranger = await listeners[0].handler({ agent: { session: { id: 'not-relay', header: { cwd: world.engine.config ? workspace : workspace } } }, toolName: 'bash' }, async () => 'native-answer')
    assert.equal(stranger, 'native-answer')
  } finally {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  }
})

await checkAsync('a stale Feishu card is refreshed to the single replacement item instead of claiming it was handled elsewhere', async () => {
  const sdk = {
    Client: class { constructor() { this.im = { message: {}, chat: {} } } },
    EventDispatcher: class { register() { return this } },
    WSClient: class { start() { return Promise.resolve() } close() {} getConnectionStatus() { return { state: 'connected' } } },
  }
  const fresh = {
    key: 'commands:chain-1:newhash',
    kind: 'commands',
    chainId: 'chain-1',
    title: 'demo',
    text: '1 条验证命令等你批准：\nnpm test',
    action: { type: 'approve-commands', commands: ['npm test'] },
  }
  let current
  const acted = []
  const bridge = createFeishu({
    config: () => ({ feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }),
    host: 'host-test',
    current: () => current,
    latest: key => (key === 'commands:chain-1:oldhash' ? [fresh] : []),
    scanned: () => true,
    act: async (item, act) => { acted.push([item.key, act]); return '已批准 1 条命令' },
    audit: () => {},
    warn: () => {},
    loadSdk: async () => sdk,
    answerMs: 100,
  })
  try {
    await bridge.sync()
    const stale = await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_old' },
      action: { value: { v: 1, host: 'host-test', key: 'commands:chain-1:oldhash', act: 'approve-commands', snap: 'oldsnap' }, form_value: {} },
    })
    assert.match(stale.toast.content, /已刷新这张卡片/)
    assert.equal(stale.card.type, 'raw')
    const button = stale.card.data.body.elements.find(element => element.tag === 'button')
    assert.equal(button.behaviors[0].value.key, fresh.key, 'the refreshed card points at the current item')
    assert.equal(button.behaviors[0].value.snap, snapshotOf(fresh))
    assert.equal(acted.length, 0, 'the stale press does not approve an unseen updated list')
    current = fresh
    const pressed = await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_new' },
      action: { value: button.behaviors[0].value, form_value: {} },
    })
    assert.equal(pressed.toast.type, 'success')
    assert.deepEqual(acted, [[fresh.key, 'approve-commands']], 'the refreshed card acts on the current item')
  } finally {
    bridge.close()
  }
})

await checkAsync('a stale Feishu card offers a refresh button that reloads the latest list without acting', async () => {
  const sdk = {
    Client: class { constructor() { this.im = { message: {}, chat: {} } } },
    EventDispatcher: class { register() { return this } },
    WSClient: class { start() { return Promise.resolve() } close() {} getConnectionStatus() { return { state: 'connected' } } },
  }
  const fresh1 = {
    key: 'commands:chain-1:h1',
    kind: 'commands',
    chainId: 'chain-1',
    title: 'demo',
    text: '1 条验证命令等你批准：\nnpm test',
    action: { type: 'approve-commands', commands: ['npm test'] },
  }
  const fresh2 = {
    key: 'commands:chain-1:h2',
    kind: 'commands',
    chainId: 'chain-1',
    title: 'demo',
    text: '2 条验证命令等你批准：\nnpm test\nnpm run lint',
    action: { type: 'approve-commands', commands: ['npm test', 'npm run lint'] },
  }
  let current
  let latestItems = [fresh1]
  const acted = []
  const bridge = createFeishu({
    config: () => ({ feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }),
    host: 'host-test',
    current: () => current,
    latest: () => latestItems,
    scanned: () => true,
    act: async (item, act) => { acted.push([item.key, act]); return `已批准 ${item.action.commands.length} 条命令` },
    audit: () => {},
    warn: () => {},
    loadSdk: async () => sdk,
    answerMs: 100,
  })
  try {
    await bridge.sync()
    const stale = await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_old' },
      action: { value: { v: 1, host: 'host-test', key: 'commands:chain-1:old', act: 'approve-commands', snap: 'oldsnap' }, form_value: {} },
    })
    assert.equal(acted.length, 0, 'the stale press does not act')
    const refreshButton = stale.card.data.body.elements.find(element => element.tag === 'button' && element.behaviors?.[0]?.value?.act === 'refresh')
    assert.ok(refreshButton, 'the refreshed card has an explicit refresh button')
    assert.equal(refreshButton.text.content, '刷新卡片')
    latestItems = [fresh2]
    const refreshed = await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_old' },
      action: { value: refreshButton.behaviors[0].value, form_value: {} },
    })
    assert.match(refreshed.toast.content, /卡片已刷新/)
    assert.equal(acted.length, 0, 'refresh never performs the card action')
    const freshButton = refreshed.card.data.body.elements.find(element => element.tag === 'button' && element.behaviors?.[0]?.value?.act === 'approve-commands')
    assert.equal(freshButton.behaviors[0].value.key, fresh2.key)
    assert.equal(freshButton.behaviors[0].value.snap, snapshotOf(fresh2))
    current = fresh2
    const pressed = await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_old' },
      action: { value: freshButton.behaviors[0].value, form_value: {} },
    })
    assert.equal(pressed.toast.type, 'success')
    assert.deepEqual(acted, [[fresh2.key, 'approve-commands']])
  } finally {
    bridge.close()
  }
})

await checkAsync('a Feishu card press still patches its settled card when the callback response is lost', async () => {
  assert.ok(ANSWER_MS > 0 && ANSWER_MS <= 1500, 'the callback answer budget stays well inside Feishu 3 s deadline')
  const patches = []
  let trigger
  const sdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            patch: async ({ path, data }) => {
              patches.push({ messageId: path.message_id, card: JSON.parse(data.content) })
              return { data: {} }
            },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class {
      register(handlers) {
        trigger = handlers['card.action.trigger']
        return this
      }
    },
    WSClient: class {
      start() { return Promise.resolve() }
      close() {}
      getConnectionStatus() { return { state: 'connected' } }
    },
  }
  const item = {
    key: 'blocker:chain-1:session-1:abc',
    kind: 'blocker',
    chainId: 'chain-1',
    title: 'demo',
    text: '工作会话 要你动手：x',
    action: { type: 'clear-blocker', sessionId: 'session-1' },
  }
  let acted = 0
  const bridge = createFeishu({
    config: () => ({ feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }),
    host: 'host-test',
    current: () => item,
    scanned: () => true,
    act: async () => { acted += 1; return '已清除阻塞' },
    audit: () => {},
    warn: () => {},
    loadSdk: async () => sdk,
  })
  try {
    await bridge.sync()
    const value = { v: 1, host: 'host-test', key: item.key, act: 'clear-blocker', snap: snapshotOf(item) }
    const result = await trigger({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_lost' }, action: { value, form_value: {} } })
    assert.equal(acted, 1, 'the press is acted on once')
    assert.equal(result.toast.type, 'success')
    // Feishu discarded the callback response. The card must still leave its buttons.
    for (let i = 0; i < 60 && patches.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 50))
    const fallback = patches.find(entry => entry.messageId === 'om_lost')
    assert.ok(fallback, 'the card must be patched even when the callback response never lands')
    const text = JSON.stringify(fallback.card)
    assert.ok(text.includes('已清除阻塞'), 'the fallback patch carries the outcome')
    assert.ok(!text.includes('"tag":"button"'), 'the settled card has no action buttons left')
  } finally {
    bridge.close()
  }
})

await checkAsync('Feishu: presses while an action is in flight run it once, and a late press keeps the card result', async () => {
  const patches = []
  const infos = []
  let trigger
  const sdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            create: async () => ({ data: { message_id: 'om_new' } }),
            patch: async ({ path, data }) => {
              patches.push({ messageId: path.message_id, card: JSON.parse(data.content) })
              return { data: {} }
            },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class {
      register(handlers) {
        trigger = handlers['card.action.trigger']
        return this
      }
    },
    WSClient: class {
      start() { return Promise.resolve() }
      close() {}
      getConnectionStatus() { return { state: 'connected' } }
    },
  }
  const item = {
    key: 'commands:chain-1:hash',
    kind: 'commands',
    chainId: 'chain-1',
    title: 'demo',
    text: '1 条验证命令等你批准：\nnpm test',
    action: { type: 'approve-commands', commands: ['npm test'] },
  }
  let waiting = item
  let actions = 0
  let finish
  const bridge = createFeishu({
    config: () => ({ feishuEnabled: true, feishuAppId: 'cli_x', feishuAppSecret: 's', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }),
    host: 'host-test',
    current: () => waiting,
    scanned: () => true,
    act: () => {
      actions += 1
      return new Promise(resolve => { finish = resolve })
    },
    audit: () => {},
    warn: () => {},
    info: message => infos.push(message),
    loadSdk: async () => sdk,
    answerMs: 30,
  })
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await bridge.sync()
    assert.ok(trigger, 'the bridge registered its card callback')
    const value = { v: 1, host: 'host-test', key: item.key, act: 'approve-commands', snap: snapshotOf(item) }
    const press = (messageId = 'om_dup', pressed = value) => bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: messageId },
      action: { value: pressed, form_value: {} },
    })
    const answers = await Promise.all([press(), press(), press()])
    assert.equal(actions, 1, 'pressing again while the action runs must not run it twice')
    for (const answer of answers) assert.match(answer.toast.content, /已收到，正在处理/)
    waiting = undefined
    finish('已批准 1 条命令')
    for (let i = 0; i < 60 && patches.length === 0; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(patches.length, 1, 'a successful press writes its settled card once')
    const late = await press()
    assert.equal(actions, 1, 'a late press on the same card must not act again')
    assert.match(late.toast.content, /已经处理过了/)
    assert.equal(late.card.type, 'raw')
    assert.deepEqual(late.card.data, patches[0].card, 'the late press returns the result already written to the card')
    assert.ok(infos.some(line => /already handled/.test(line)), 'a repeat press on a handled card is logged')
    const stale = await press('om_stale', { ...value, key: 'commands:chain-1:old' })
    assert.match(stale.toast.content, /已经不在等待/)
    assert.ok(infos.some(line => /no longer waiting as shown/.test(line)), 'a press on an item that no longer waits is logged')
  } finally {
    clearInterval(keepAlive)
    bridge.close()
  }
})

await checkAsync('Feishu: failed card writes are retried without acting again, also over a rebuilt connection', async () => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const world = { patches: [], warnings: [], infos: [], started: 0, failures: 1, wsOptions: null }
  const lark = {
    Client: class {
      constructor(options) {
        this.im = {
          message: {
            patch: async ({ path, data }) => {
              world.patches.push({ messageId: path.message_id, card: JSON.parse(data.content), appId: options.appId })
              return world.patches.length <= world.failures ? { code: 123, msg: 'unavailable' } : { code: 0 }
            },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class {
      register() { return this }
    },
    WSClient: class {
      constructor(options) {
        this.options = options
        this.closed = false
        world.wsOptions = options
      }
      start() { world.started += 1; return Promise.resolve() }
      close() { this.closed = true }
      getConnectionStatus() { return { state: this.closed ? 'closed' : 'connected' } }
    },
  }
  const item = { key: 'sources:c', chainId: 'c', title: 't', text: 'x', action: { type: 'confirm-sources' } }
  let settings = { feishuEnabled: true, feishuAppId: 'cli_x', feishuAppSecret: 's', feishuChatId: 'oc_test', feishuApprovers: 'ou_boss' }
  let actions = 0
  const bridge = createFeishu({
    config: () => settings,
    host: 'h1',
    current: () => item,
    act: async () => { actions += 1; return '已确认' },
    audit: () => {},
    warn: message => world.warnings.push(message),
    info: message => world.infos.push(message),
    loadSdk: async () => lark,
  })
  try {
    await bridge.sync()
    await tick()
    assert.equal(world.started, 1)
    const value = { v: 1, host: 'h1', key: item.key, act: 'confirm-sources', snap: snapshotOf(item) }
    const press = messageId => bridge.onCardAction({
      operator: { open_id: 'ou_boss' },
      context: { open_message_id: messageId },
      action: { value, form_value: {} },
    })
    const first = await press('om_1')
    assert.equal(first.toast.type, 'success')
    await tick()
    assert.equal(actions, 1)
    assert.equal(world.patches.length, 1, 'the result is written separately from the callback answer')
    assert.match(world.warnings[0], /om_1 not updated.*unavailable.*tried again/)
    await bridge.sync()
    await tick()
    assert.equal(world.patches.length, 1, 'the write is not retried before it is due')

    // The SDK gives the connection up: the next sync opens another, and the write still goes out.
    world.wsOptions.onError(new Error('exhausted'))
    assert.equal(bridge.state().connected, false)
    now += 15_000
    await bridge.sync()
    await tick()
    assert.equal(world.started, 2)
    assert.equal(world.patches.length, 2)
    assert.match(JSON.stringify(world.patches[1].card), /已确认（ou_boss）/)
    assert.equal(actions, 1, 'retrying the card write never runs the action again')
    assert.ok(world.infos.some(line => /om_1 updated at try 2/.test(line)), 'a later successful write is logged')

    // Given up again without having been ready: the wait doubles.
    world.wsOptions.onError(new Error('exhausted'))
    now += 15_000
    await bridge.sync()
    await tick()
    assert.equal(world.started, 2, 'the rebuild must wait longer than the 15 s tick')
    now += 10_000_000
    await bridge.sync()
    await tick()
    assert.equal(world.started, 3)
    assert.equal(world.patches.length, 2, 'the card is written once')
    assert.equal(actions, 1)
    // Ready resets the wait: one give-up after it waits 15 s again.
    world.wsOptions.onReady()
    world.wsOptions.onError(new Error('exhausted'))
    now += 15_000
    await bridge.sync()
    await tick()
    assert.equal(world.started, 4, 'after the connection was ready, the first wait is 15 s again')

    // One that never works stops after five more tries.
    world.failures = Infinity
    await bridge.settle({ messageId: 'om_2', title: 't', text: 'x' }, 'gone')
    await tick()
    for (let round = 0; round < 8; round += 1) {
      now += 10_000_000
      await bridge.sync()
      await tick()
    }
    assert.equal(world.patches.length, 2 + 6, 'the first write plus five retries')
    assert.match(world.warnings.at(-1), /om_2 not updated.*given up/)
    assert.equal(actions, 1)

    // Another app never gets the first one's cards.
    await bridge.settle({ messageId: 'om_3', title: 't', text: 'x' }, 'gone')
    await tick()
    assert.equal(world.patches.length, 9)
    settings = { ...settings, feishuAppId: 'cli_y' }
    now += 10_000_000
    await bridge.sync()
    await bridge.sync()
    await tick()
    assert.equal(world.patches.length, 9, 'a retry from the old app is dropped after the settings change')
    assert.equal(world.patches.some(entry => entry.appId === 'cli_y'), false)
  } finally {
    bridge.close()
    Date.now = realNow
  }
})

await checkAsync('feature review: a read-only caveat does not turn a match into missing; a reviewer that read nothing still reopens', async () => {
  const until = async (predicate) => { for (let i = 0; i < 300 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  const world = gateWorld({ featureReview: true })
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  await until(() => world.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const prompt = world.calls.find(call => call.kind === 'prompt' && call.sessionId === 'session-new').text
  assert.match(prompt, /never the fact that you[\s\S]*did not rerun tests/)
  assert.match(prompt, /Do not call cua_run_code/)
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1', readScope: 'full', reran: false, unchecked: ['未亲自复跑 vitest（只读评审无 shell）'], setup: { data: 'real', peer: 'real' } }],
    summary: 'code matches the design; read only',
    requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.outcome, 'match', JSON.stringify(result))
  assert.equal(world.feature('F001').passes, true)
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'feature-review.passed'))
  assert.deepEqual(world.local.readChain(world.chain.chainId).reviewEvidence.F001.unchecked, ['未亲自复跑 vitest（只读评审无 shell）'])

  const blind = gateWorld({ featureReview: true })
  blind.remote.approveCommands(blind.chain.chainId, [FLAG_CMD])
  await blind.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, blind.head)
  await until(() => blind.calls.some(call => call.kind === 'prompt' && call.sessionId === 'session-new'))
  const rejected = await blind.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1', readScope: 'none', reran: false, setup: { data: 'real', peer: 'real' } }],
    summary: 'could not read the workspace',
    requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: blind.newAgent })
  assert.equal(rejected.outcome, 'missing', JSON.stringify(rejected))
  assert.equal(blind.feature('F001').passes, false)
  const failed = blind.engine.audit(blind.chain.chainId).find(record => record.kind === 'feature-review.failed')
  assert.match(failed?.detail.findings ?? '', /^待补证 · /)
})

await checkAsync('OPT11: different feature reviews run in parallel (bounded by 3); the same feature stays serial', async () => {
  const world = gateWorld({ featureReview: true, maxConcurrentSessions: 4 })
  const chainId = world.chain.chainId
  const started = []
  const releases = new Map()
  world.engine.runFeatureReview = (id, featureId) => new Promise(resolve => {
    started.push(featureId)
    const list = releases.get(featureId) ?? []
    list.push(resolve)
    releases.set(featureId, list)
  })
  const tick = () => new Promise(resolve => setTimeout(resolve, 0))
  const release = featureId => { const list = releases.get(featureId); assert.ok(list?.length, `nothing running for ${featureId}`); list.shift()() }
  const jobs = ['F001', 'F002', 'F003', 'F004', 'F001'].map(id => world.engine.queueFeatureReview(chainId, id))
  await tick()
  assert.deepEqual(started, ['F001', 'F002', 'F003'], 'three different features start together')
  release('F001'); await tick()
  assert.deepEqual(started, ['F001', 'F002', 'F003', 'F004'], 'the fourth feature takes the free place')
  release('F002'); await tick()
  assert.deepEqual(started, ['F001', 'F002', 'F003', 'F004', 'F001'], 'a second review of F001 waited for the first to finish')
  release('F003'); release('F004'); release('F001'); await tick()
  await Promise.all(jobs)
  assert.equal(world.engine.featureReviewQueues.has(chainId), false)
  assert.equal(world.engine.featureReviewLanes.has(chainId), false)
  assert.equal(world.engine.featureReviewPending.size, 0)
})

await checkAsync('step supervision: a running head is steered the wrap-up mid-turn; hosts without steer fall back to follow-up', async () => {
  const world = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7, cooldownMs: 0 })
  world.setRatio(0.55)
  const steered = []
  const followed = []
  world.oldAgent.status = 'running'
  world.oldAgent.steer = message => steered.push(message.content[0].text)
  world.oldAgent.followup = message => followed.push(message.content[0].text)
  await world.engine.evaluate(world.oldAgent)
  assert.equal(steered.length, 0, 'the idle path does not judge a running head')
  assert.equal(followed.length, 0)
  await world.engine.evaluate(world.oldAgent, { step: true })
  assert.equal(steered.length, 1)
  assert.match(steered[0], /<relay_wrapup>/)
  assert.equal(followed.length, 0, 'a running session is steered at its next step, not queued a new turn')
  assert.ok(world.local.readChain(world.chain.chainId).wrapupAt)

  const plain = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7, cooldownMs: 0 })
  plain.setRatio(0.55)
  plain.oldAgent.status = 'running'
  const fallback = []
  plain.oldAgent.followup = message => fallback.push(message.content[0].text)
  await plain.engine.evaluate(plain.oldAgent, { step: true })
  assert.equal(fallback.length, 1)
  assert.match(fallback[0], /<relay_wrapup>/)
})

await checkAsync('notifications: notices to a busy head are held and delivered as one follow-up at idle', async () => {
  const world = fakeWorld({ wrapupRatio: 0.5, handoffRatio: 0.7, cooldownMs: 0 })
  const delivered = []
  world.oldAgent.status = 'running'
  world.oldAgent.followup = message => delivered.push(message.content[0].text)
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_a>one</relay_a>'), true)
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_b>two</relay_b>'), true)
  assert.equal(delivered.length, 0, 'a running session gets no extra turn per notice')
  assert.equal(world.engine.pendingNotices.get('session-old').length, 2)
  world.oldAgent.status = 'idle'
  assert.equal(world.engine.flushNotices('session-old'), true)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /^<relay_a>one<\/relay_a>\n<relay_b>two<\/relay_b>$/)
  assert.equal(world.engine.flushNotices('session-old'), false, 'nothing is delivered twice')
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_c>three</relay_c>'), true)
  assert.equal(delivered.at(-1), '<relay_c>three</relay_c>', 'an idle session is told at once')
  // A running DSH session sees held notices at its next step: actionable ones by steer,
  // informational ones by inject, with no separate follow-up turn queued.
  const steered = []
  const injected = []
  world.oldAgent.status = 'running'
  world.oldAgent.steer = message => steered.push(message.content[0].text)
  world.oldAgent.inject = message => injected.push(message.content[0].text)
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_info>info</relay_info>', { deliver: 'inject' }), true)
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_act>act</relay_act>'), true)
  assert.equal(steered.length, 0)
  assert.equal(injected.length, 0)
  assert.equal(world.engine.flushNotices('session-old'), true)
  assert.deepEqual(steered, ['<relay_act>act</relay_act>'])
  assert.deepEqual(injected, ['<relay_info>info</relay_info>'])
  assert.equal(world.engine.flushNotices('session-old'), false)
  // A flush that cannot be delivered (agent briefly gone or its channel throws) keeps the notices for the next try.
  world.oldAgent.status = 'running'
  assert.equal(world.engine.notifyAgent(world.oldAgent, '<relay_keep>kept</relay_keep>'), true)
  world.oldAgent.status = 'idle'
  const realFollowup = world.oldAgent.followup
  world.oldAgent.followup = () => { throw new Error('channel busy') }
  assert.equal(world.engine.flushNotices('session-old'), false)
  assert.equal(world.engine.pendingNotices.get('session-old')?.length, 1, 'a failed flush does not drop the held notice')
  world.oldAgent.followup = message => delivered.push(message.content[0].text)
  assert.equal(world.engine.flushNotices('session-old'), true)
  assert.equal(delivered.at(-1), '<relay_keep>kept</relay_keep>')
  assert.equal(world.engine.pendingNotices.has('session-old'), false)
  world.oldAgent.followup = realFollowup
})

await checkAsync('DSH port: session events judge a running relay head at step boundaries, and idle flushes held notices first', async () => {
  const { world } = await launchedWithGoals()
  const handlers = new Map()
  const cleanups = []
  const ctx = {
    logger: { warn: () => {} },
    get: name => name === 'sessionProjections'
      ? { getProjections: () => ({ values: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } } }) }
      : world.engine.ctx.get(name),
    provide: () => {},
    effect: (fn) => { cleanups.push(fn()) },
    on: (event, handler) => { handlers.set(event, handler); return () => {} },
    inject: () => {},
    tools: { register: () => () => {} },
  }
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-apply-home-'))
  const evaluated = []
  const flushed = []
  const pruned = []
  const usageCalls = []
  const originalEvaluate = RelayEngine.prototype.evaluate
  const originalFlush = RelayEngine.prototype.flushNotices
  const originalPrune = RelayEngine.prototype.pruneToolResults
  const originalQueueUsage = RelayEngine.prototype.queueUsage
  const originalNoteUsage = RelayEngine.prototype.noteUsage
  RelayEngine.prototype.evaluate = function record(agent, options) { evaluated.push([agent.id, options?.step === true]); return Promise.resolve() }
  RelayEngine.prototype.flushNotices = function record(sessionId) { flushed.push(sessionId); return false }
  RelayEngine.prototype.pruneToolResults = function record(agent) { pruned.push(agent.id); return 0 }
  RelayEngine.prototype.queueUsage = function record(sessionId, report) { usageCalls.push(['queue', sessionId, report?.breakdown?.outputTokens]) }
  RelayEngine.prototype.noteUsage = function record(sessionId, report) { usageCalls.push(['immediate', sessionId, report?.breakdown?.outputTokens]) }
  try {
    applyPlugin(ctx, {})
    handlers.get('agent/created')({ agent: world.head })
    usageCalls.length = 0
    world.head.status = 'running'
    const onEvent = handlers.get('session/event')
    onEvent(world.head.session, { type: 'assistant/message', data: { turn: 1, step: 1 } })
    assert.deepEqual(evaluated.at(-1), ['session-head', true], 'an assistant message of a running relay head is judged as a step')
    assert.deepEqual(flushed, ['session-head'], 'held notices are flushed at the step boundary')
    assert.equal(pruned.length, 0, 'no tool result has landed yet')
    const before = evaluated.length
    onEvent(world.head.session, { type: 'tool/call', data: { name: 'pwsh' } })
    assert.equal(evaluated.length, before, 'the step judgment runs once at its boundary, not on every event')
    onEvent(world.head.session, { type: 'tool/result', data: { turn: 1, step: 1 } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(pruned, ['session-head'], 'an oversized tool result is pruned through the native pruner')
    assert.equal(flushed.length, 2)
    assert.equal(evaluated.length, before + 1)
    assert.deepEqual(usageCalls, [['queue', 'session-head', 5]], 'assistant usage samples are buffered on the hot path')
    world.head.status = 'idle'
    handlers.get('agent/status')({ agent: world.head, status: 'idle' })
    assert.deepEqual(flushed, ['session-head', 'session-head', 'session-head'], 'held notices are delivered when the session turns idle')
    assert.deepEqual(evaluated.at(-1), ['session-head', false], 'the idle evaluation runs normally after the flush')
    usageCalls.length = 0
    onEvent(world.head.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(usageCalls, [['immediate', 'session-head', 5]], 'turn/end flushes usage immediately')
  } finally {
    RelayEngine.prototype.evaluate = originalEvaluate
    RelayEngine.prototype.flushNotices = originalFlush
    RelayEngine.prototype.pruneToolResults = originalPrune
    RelayEngine.prototype.queueUsage = originalQueueUsage
    RelayEngine.prototype.noteUsage = originalNoteUsage
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  }
})

await checkAsync('DSH port: a reviewer turn ending or session disposal reaches the engine', async () => {
  const { world } = await launchedWithGoals()
  const handlers = new Map()
  const cleanups = []
  const ctx = {
    logger: { warn: () => {} },
    get: name => (name === 'sessionProjections' ? { getProjections: () => ({ values: {} }) } : world.engine.ctx.get(name)),
    provide: () => {},
    effect: (fn) => { cleanups.push(fn()) },
    on: (event, handler) => { handlers.set(event, handler); return () => {} },
    inject: () => {},
    tools: { register: () => () => {} },
  }
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-apply-home-'))
  const stopped = []
  const originalStopped = RelayEngine.prototype.reviewerStopped
  RelayEngine.prototype.reviewerStopped = function record(sessionId, reason) { stopped.push([sessionId, reason]); return false }
  try {
    applyPlugin(ctx, {})
    const reviewerSession = { id: 'session-reviewer', header: { cwd: world.chain.cwd }, events: [] }
    const reason = { kind: 'aborted', reason: { kind: 'parent' } }
    handlers.get('session/event')(reviewerSession, { type: 'turn/end', data: { reason } })
    assert.deepEqual(stopped, [['session-reviewer', reason]], 'turn/end hands the reviewer and its reason to the engine')
    handlers.get('session/disposed')(reviewerSession)
    assert.deepEqual(stopped.at(-1), ['session-reviewer', 'its session was disposed'])
  } finally {
    RelayEngine.prototype.reviewerStopped = originalStopped
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  }
})

check('token accounting: usage an initializer already had before the chain is kept as offset; only growth is charged', () => {
  const world = fakeWorld({ maxChainTokens: 1000, inputCnyPerMillion: 1, cachedCnyPerMillion: 0.5, outputCnyPerMillion: 2, maxChainCostCny: 0, cooldownMs: 0 })
  const makeAgent = (id) => ({ id, session: { id, header: { cwd: world.chain.cwd } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() {}, inject() {} })
  const first = makeAgent('session-baseline')
  world.setProjectedUsage('session-baseline', { uncachedInputTokens: 400, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 })
  const started = world.engine.start({ agent: first, objective: 'baseline chain', cwd: world.chain.cwd })
  let chain = world.local.readChain(started.chainId)
  assert.equal(chain.tokens ?? 0, 0, 'pre-chain usage is not charged')
  assert.equal(chain.estimates, undefined, 'pre-chain usage has no estimate')
  assert.deepEqual(chain.tokenMarks['session-baseline'].offset, { uncached: 400, cached: 200, cacheWrite: 0, output: 100 })
  // Cumulative usage grows: uncached +100, cached +300, output +50 = 450 tokens.
  world.engine.noteUsage('session-baseline', { breakdown: { uncachedInputTokens: 500, outputTokens: 150, cacheReadTokens: 500, cacheWriteTokens: 0 } })
  chain = world.local.readChain(started.chainId)
  assert.equal(chain.tokens, 450)
  const expectedNano = 350000 // (100*1 + 300*0.5 + 50*2) / 1e6 yuan
  assert.equal(world.engine.detail(started.chainId).chain.estimatedCnyNano, expectedNano)
  world.engine.noteUsage('session-baseline', { breakdown: { uncachedInputTokens: 500, outputTokens: 150, cacheReadTokens: 500, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(started.chainId).tokens, 450, 'the same cumulative usage is not charged twice')

  // A later chain from another session that already carries usage baselines at its own start.
  const second = makeAgent('session-baseline-2')
  world.setProjectedUsage('session-baseline-2', { uncachedInputTokens: 900, outputTokens: 300, cacheReadTokens: 700, cacheWriteTokens: 0 })
  const later = world.engine.start({ agent: second, objective: 'second baseline chain', cwd: world.chain.cwd })
  assert.equal(world.local.readChain(later.chainId).tokens ?? 0, 0)
  world.engine.noteUsage('session-baseline-2', { breakdown: { uncachedInputTokens: 1000, outputTokens: 300, cacheReadTokens: 700, cacheWriteTokens: 0 } })
  assert.equal(world.local.readChain(later.chainId).tokens, 100, 'only growth after this chain started is charged')
})

await checkAsync('finish holds the head goal for the final run and releases it when the finish fails', async () => {
  const setup = () => {
    const world = fakeWorld()
    world.engine.config.pluginVerify = false
    world.engine.config.independentReview = false
    world.engine.config.requireHumanFinish = false
    world.engine.config.requireAcceptance = false
    freezeList(world)
    world.local.patchFeatures(world.chain.chainId, [{ id: 'F001', passes: true, evidence: 'npm test -> exit 0, 3/3 passed' }])
    return world
  }
  const ok = setup()
  const okGoals = withGoals(ok, { 'session-old': goalView() })
  markGoal(ok, 'goal-old')
  let seen
  const realFinish = ok.engine.finish.bind(ok.engine)
  ok.engine.finish = (...args) => {
    seen = { phase: okGoals.views.get('session-old').phase, activation: okGoals.views.get('session-old').activation, marker: ok.local.readChain(ok.chain.chainId).goalPausedByRelay }
    return realFinish(...args)
  }
  const result = await ok.engine.finishVerified({ agent: ok.oldAgent, evidence: 'done' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(seen.phase, 'paused', 'the goal round driver must not wake the head while the final commands run')
  assert.deepEqual(seen.marker, { sessionId: 'session-old', goalId: 'goal-old' })
  assert.equal(okGoals.ops('complete').length, 1)
  assert.ok(auditOf(ok, 'goal.paused').some(record => record.detail.why === 'finish'))

  const bad = setup()
  const badGoals = withGoals(bad, { 'session-old': goalView() })
  markGoal(bad, 'goal-old')
  let badSeen
  bad.engine.finish = () => {
    badSeen = badGoals.views.get('session-old').phase
    throw new Error('finish crashed')
  }
  await assert.rejects(() => bad.engine.finishVerified({ agent: bad.oldAgent, evidence: 'done' }), /finish crashed/)
  assert.equal(badSeen, 'paused')
  assert.equal(badGoals.views.get('session-old').phase, 'active', 'a failed finish hands the goal back')
  assert.equal(badGoals.views.get('session-old').activation, 'armed')
  assert.equal(bad.local.readChain(bad.chain.chainId).goalPausedByRelay ?? null, null)
  assert.equal(badGoals.ops('resume').length, 1)
})

await checkAsync('retiring sessions cancels their active turn through DSH Agent.cancel', async () => {
  const world = fakeWorld()
  const cancelled = []
  world.oldAgent.cancel = (cause, options) => cancelled.push({ id: 'session-old', cause, options })
  await world.engine.handoffNow({ agent: world.oldAgent })
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0].cause.kind, 'hook')
  assert.match(cancelled[0].cause.reason, /relay handoff to session-new/)
  assert.equal(cancelled[0].options.keepInbox, false)

  const reviewWorld = gateWorld({ featureReview: true })
  const revCalls = []
  const originalGet = reviewWorld.engine.ctx.get.bind(reviewWorld.engine.ctx)
  const reviewer = { id: 'session-rev', cancel: (cause, options) => revCalls.push({ cause, options }) }
  reviewWorld.engine.ctx.get = name => name === 'agents'
    ? { get: id => id === 'session-rev' ? reviewer : originalGet('agents').get(id) }
    : originalGet(name)
  reviewWorld.local.update(reviewWorld.chain.chainId, record => {
    record.sessions.push({ sessionId: 'session-rev', role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  assert.equal(reviewWorld.engine.retireFeatureReviewer(reviewWorld.local, reviewWorld.chain.chainId, 'session-rev', 'feature-review-timeout'), true)
  assert.equal(revCalls.length, 1)
  assert.equal(revCalls[0].cause.kind, 'hook')
  assert.match(revCalls[0].cause.reason, /feature-review-timeout/)
})

check('DSH native toolResultPruner is called for relay sessions and failures stay contained', () => {
  const world = fakeWorld()
  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  const seen = []
  world.engine.ctx.get = name => name === 'toolResultPruner'
    ? { pruneSession: session => { seen.push(session.id); return { charsRemoved: 123 } } }
    : originalGet(name)
  assert.equal(world.engine.pruneToolResults(world.oldAgent), 123)
  assert.deepEqual(seen, ['session-old'])
  const warned = []
  world.engine.warn = message => warned.push(message)
  world.engine.ctx.get = name => name === 'toolResultPruner'
    ? { pruneSession: () => { throw new Error('prune failed') } }
    : originalGet(name)
  assert.equal(world.engine.pruneToolResults(world.oldAgent), 0)
  assert.match(warned.join('\n'), /could not prune tool results for session-old: prune failed/)
})

check('cost config: legacy USD settings migrate to CNY peak rates; new fields win; bad values rejected', () => {
  const migrated = resolveConfig({
    maxChainCostUsd: 1.5,
    inputUsdPerMillion: 0.15,
    cachedUsdPerMillion: 0.003,
    outputUsdPerMillion: 0.6,
  })
  assert.ok(Math.abs(migrated.inputCnyPerMillion - 2) < 1e-9, `input migrated: ${migrated.inputCnyPerMillion}`)
  assert.ok(Math.abs(migrated.cachedCnyPerMillion - 0.04) < 1e-9, `cached migrated: ${migrated.cachedCnyPerMillion}`)
  assert.ok(Math.abs(migrated.outputCnyPerMillion - 8) < 1e-9, `output migrated: ${migrated.outputCnyPerMillion}`)
  assert.ok(Math.abs(migrated.maxChainCostCny - 10) < 1e-9, `cap migrated: ${migrated.maxChainCostCny}`)
  assert.equal('inputUsdPerMillion' in migrated, false, 'resolved config exposes only the CNY fields')
  assert.equal('maxChainCostUsd' in migrated, false, 'resolved config exposes only the CNY fields')
  const preferNew = resolveConfig({ inputUsdPerMillion: 0.15, inputCnyPerMillion: 3 })
  assert.equal(preferNew.inputCnyPerMillion, 3, 'a new-format field wins over the legacy one')
  assert.equal(preferNew.cachedCnyPerMillion, 0, 'an overridden legacy triple is not half-migrated')
  const zeros = resolveConfig({ inputUsdPerMillion: 0, cachedUsdPerMillion: 0, outputUsdPerMillion: 0, maxChainCostUsd: 0 })
  assert.equal(zeros.inputCnyPerMillion, 0)
  assert.equal(zeros.maxChainCostCny, 0)
  assert.throws(() => resolveConfig({ maxChainCostCny: -1 }), /maxChainCostCny/)
  assert.throws(() => resolveConfig({ inputCnyPerMillion: '3' }), /Invalid CNY rate/)
  assert.throws(() => resolveConfig({ maxChainCostUsd: -1 }), /maxChainCostUsd/)
  assert.throws(() => resolveConfig({ maxChainCost: 1 }), /not a recognised setting/)
  assert.equal(resolveConfig({}).maxChainCostCny, 0, 'new caps default to no cap and zero rates')
})

// Beijing wall clock to epoch milliseconds; China has no daylight saving time.
const beijing = (year, month, day, hour, minute = 0, second = 0) => Date.UTC(year, month - 1, day, hour - 8, minute, second)

check('DeepSeek off-peak calendar: Beijing weekday windows, weekends and public holidays; unknown years bill peak', () => {
  assert.equal(new Date(Date.UTC(2026, 11, 21)).getUTCDay(), 1, '2026-12-21 is a Monday')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 8, 59, 59)), true, '08:59:59 is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 9)), false, '09:00 is peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 11, 59, 59)), false, '11:59:59 is peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 12)), true, '12:00 is off-peak: the morning window is [9,12)')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 13, 59, 59)), true, 'lunch is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 14)), false, '14:00 is peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 17, 59, 59)), false, '17:59:59 is peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 21, 18)), true, '18:00 is off-peak: the afternoon window is [14,18)')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 12, 20, 10)), true, 'Sunday 10:00 is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 10, 1, 10)), true, 'National Day Thursday is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 2, 23, 10)), true, 'Spring Festival Monday is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2026, 10, 10, 10)), true, 'a make-up workday on Saturday is still off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2027, 6, 9, 10)), true, '2027 Dragon Boat Wednesday is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2027, 10, 4, 10)), true, '2027 National Day Monday is off-peak')
  assert.equal(isDeepSeekOffPeak(beijing(2028, 3, 1, 10)), false, 'an unknown year weekday bills peak')
  assert.equal(isDeepSeekOffPeak(beijing(2028, 3, 4, 10)), true, 'weekends stay off-peak in an unknown year')
  assert.equal(isDeepSeekOffPeak(Number.NaN), false, 'a missing time bills peak')
})

/** Fold events through the projection and return its wire view. */
function foldUsage(events) {
  const definition = relayUsageProjection()
  let state = definition.init()
  for (const event of events) state = definition.apply(state, event)
  return definition.wire.view(state)
}

const sampleUsage = (inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
const messageEvent = (turn, step, time, provider, usage, model = 'deepseek-flash') => ({
  type: 'assistant/message',
  time,
  data: { turn, step, usage, stream: [], message: { source: { provider, model } } },
})
const attemptEvent = (turn, step, time, usage) => ({
  type: 'assistant/attempt',
  time,
  data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] },
})
const zeroUsage = { uncached: 0, cached: 0, cacheWrite: 0, output: 0 }

check('relayUsage projection: attempt start time and provider decide the bucket; replacement and retries are not double counted', () => {
  // A Monday step that starts at 08:59:59 and settles after 09:00 is attributed to its start: off-peak.
  let totals = foldUsage([
    { type: 'step/start', time: beijing(2026, 12, 21, 8, 59, 59), data: { turn: 1, step: 1 } },
    messageEvent(1, 1, beijing(2026, 12, 21, 9, 0, 5), 'deepseek-account', sampleUsage(1000, 500, 2000, 0)),
  ])
  assert.deepEqual(totals.offPeak, { uncached: 1000, cached: 2000, cacheWrite: 0, output: 500 })
  assert.deepEqual(totals.full, zeroUsage)
  // A retry starts a new attempt at llm/retry-started: the first attempt stays peak, the retry is off-peak.
  totals = foldUsage([
    { type: 'step/start', time: beijing(2026, 12, 21, 11, 59, 50), data: { turn: 1, step: 1 } },
    attemptEvent(1, 1, beijing(2026, 12, 21, 11, 59, 59), sampleUsage(100, 10)),
    { type: 'llm/retry', time: beijing(2026, 12, 21, 12, 0, 0), data: { turn: 1, step: 1, provider: 'deepseek-account' } },
    { type: 'llm/retry-started', time: beijing(2026, 12, 21, 12, 0, 1), data: { turn: 1, step: 1, retry: 1 } },
    attemptEvent(1, 1, beijing(2026, 12, 21, 12, 0, 5), sampleUsage(200, 20)),
  ])
  assert.deepEqual(totals.full, { uncached: 100, cached: 0, cacheWrite: 0, output: 10 }, 'the first attempt is full price')
  assert.deepEqual(totals.offPeak, { uncached: 200, cached: 0, cacheWrite: 0, output: 20 }, 'the retried attempt uses the retry start and its provider')
  // The committed message of the retried attempt replaces the attempt sample, not adds to it.
  const withMessage = foldUsage([
    { type: 'step/start', time: beijing(2026, 12, 21, 11, 59, 50), data: { turn: 1, step: 1 } },
    attemptEvent(1, 1, beijing(2026, 12, 21, 11, 59, 59), sampleUsage(100, 10)),
    { type: 'llm/retry', time: beijing(2026, 12, 21, 12, 0, 0), data: { turn: 1, step: 1, provider: 'deepseek-account' } },
    { type: 'llm/retry-started', time: beijing(2026, 12, 21, 12, 0, 1), data: { turn: 1, step: 1, retry: 1 } },
    attemptEvent(1, 1, beijing(2026, 12, 21, 12, 0, 5), sampleUsage(200, 20)),
    messageEvent(1, 1, beijing(2026, 12, 21, 12, 0, 6), 'deepseek-account', sampleUsage(200, 20)),
  ])
  assert.deepEqual(withMessage, totals, 'an equal committed message keeps the totals unchanged')
  // The official API-key route has the same discount; another provider pays full price even on a Sunday.
  totals = foldUsage([
    { type: 'step/start', time: beijing(2026, 12, 20, 10), data: { turn: 1, step: 1 } },
    messageEvent(1, 1, beijing(2026, 12, 20, 10, 0, 1), 'deepseek-official', sampleUsage(10, 5)),
    { type: 'step/start', time: beijing(2026, 12, 20, 11), data: { turn: 2, step: 1 } },
    messageEvent(2, 1, beijing(2026, 12, 20, 11, 0, 1), 'openrouter', sampleUsage(30, 7)),
  ])
  assert.deepEqual(totals.offPeak, { uncached: 10, cached: 0, cacheWrite: 0, output: 5 })
  assert.deepEqual(totals.full, { uncached: 30, cached: 0, cacheWrite: 0, output: 7 })
  // An attempt before any committed message uses the last known route; malformed usage samples are ignored.
  totals = foldUsage([
    { type: 'step/start', time: beijing(2026, 12, 21, 10), data: { turn: 1, step: 1 } },
    attemptEvent(1, 1, beijing(2026, 12, 21, 10, 0, 5), { inputTokens: -1, outputTokens: 5 }),
    messageEvent(1, 1, beijing(2026, 12, 21, 10, 0, 6), 'deepseek-account', sampleUsage(50, 5)),
    { type: 'step/start', time: beijing(2026, 12, 21, 12, 30), data: { turn: 2, step: 1 } },
    attemptEvent(2, 1, beijing(2026, 12, 21, 12, 30, 5), sampleUsage(70, 7)),
  ])
  assert.deepEqual(totals.full, { uncached: 50, cached: 0, cacheWrite: 0, output: 5 })
  assert.deepEqual(totals.offPeak, { uncached: 70, cached: 0, cacheWrite: 0, output: 7 }, 'the attempt inherits deepseek-account from the previous message')
})

check('CNY pricing: official off-peak usage is half price in integer nano-CNY; legacy USD estimates keep their old value', () => {
  const config = { inputCnyPerMillion: 2, cachedCnyPerMillion: 0.04, outputCnyPerMillion: 8 }
  const oneMillion = (bucket) => ({ billing: { full: bucket === 'full' ? { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 0 } : zeroUsage, offPeak: bucket === 'offPeak' ? { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 0 } : zeroUsage } })
  assert.equal(sessionCostNano(oneMillion('full'), config), 2_000_000_000, '1M uncached at peak: 2 yuan')
  assert.equal(sessionCostNano(oneMillion('offPeak'), config), 1_000_000_000, '1M uncached off-peak: 1 yuan')
  assert.equal(sessionCostNano({ billing: { full: zeroUsage, offPeak: { uncached: 0, cached: 1_000_000, cacheWrite: 0, output: 0 } } }, config), 20_000_000, 'cache read at half price: 0.02 yuan')
  assert.equal(sessionCostNano({ uncached: 1, cached: 0, cacheWrite: 0, output: 0 }, { inputCnyPerMillion: 0.02 }), 20, 'one token at 0.02 yuan/M is 20 nano-CNY')
  assert.equal(sessionCostNano({ uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 0, offset: { uncached: 500_000, cached: 0, cacheWrite: 0, output: 0 } }, config), 1_000_000_000, 'a mark without billing buckets prices growth at full rate')
  assert.equal(sessionCostNano({ billing: { full: zeroUsage, offPeak: zeroUsage } }, config), 0)
  assert.equal(sessionCostNano(undefined, config), 0)
  assert.equal(legacyEstimatesNano({ old: 0.42 }), 2_800_000_000, '0.42 USD at 1 CNY = 0.15 USD is 2.80 yuan')
  assert.equal(formatCnyNano(2_800_000_000), '¥2.80')
  assert.equal(formatCnyNano(2_000_000_000), '¥2.00')
  assert.match(formatCnyNano(Number.MAX_SAFE_INTEGER + 10), /^¥\d+\.\d\d$/, 'a malformed huge amount still formats as yuan')
})

check('relay usage: billing buckets price official off-peak at half and new-model usage is repriced from current CNY rates', () => {
  const world = fakeWorld({ inputCnyPerMillion: 2, cachedCnyPerMillion: 0.04, outputCnyPerMillion: 8, maxChainCostCny: 0, cooldownMs: 0 })
  const chainId = world.chain.chainId
  const head = world.local.readChain(chainId).currentSessionId
  world.engine.noteUsage(head, {
    breakdown: { uncachedInputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 100_000 }, offPeak: { ...zeroUsage } },
  })
  // 1M × 2 + 0.1M × 8 = 2.8 yuan at the full rate.
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 2_800_000_000)
  world.engine.noteUsage(head, {
    breakdown: { uncachedInputTokens: 2_000_000, outputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 100_000 }, offPeak: { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 100_000 } },
  })
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 4_200_000_000, 'the off-peak half adds 1.4 yuan')
  const listed = world.engine.status().find(chain => chain.chainId === chainId)
  assert.equal(listed.estimatedCnyNano, 4_200_000_000)
  assert.equal(listed.sessionsDetail.find(session => session.sessionId === head).estimatedCnyNano, 4_200_000_000)
  world.engine.config.outputCnyPerMillion = 16
  // full: 1M×2 + 0.1M×16 = 3.6; off-peak: (2 + 1.6)/2 = 1.8; total 5.4 yuan.
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 5_400_000_000, 'a price change reprices the new model usage on read')
})

check('relay usage: maxChainCostCny blocks with a CNY estimate and names the cap', () => {
  const world = fakeWorld({ inputCnyPerMillion: 2, outputCnyPerMillion: 8, maxChainCostCny: 4, cooldownMs: 0 })
  const chainId = world.chain.chainId
  const head = world.local.readChain(chainId).currentSessionId
  world.engine.noteUsage(head, {
    breakdown: { uncachedInputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 100_000 }, offPeak: { ...zeroUsage } },
  })
  assert.equal(world.local.readChain(chainId).blocker ?? null, null, '2.80 yuan is below the 4 yuan cap')
  world.engine.noteUsage(head, {
    breakdown: { uncachedInputTokens: 2_000_000, outputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    billing: { full: { uncached: 2_000_000, cached: 0, cacheWrite: 0, output: 200_000 }, offPeak: { ...zeroUsage } },
  })
  const chain = world.local.readChain(chainId)
  assert.equal(chain.blocker?.kind, 'external')
  assert.match(chain.blocker.action, /maxChainCostCny/)
  assert.match(chain.blocker.action, /¥5\.60 \/ 上限 ¥4\.00/)
  assert.match(chain.blocker.action, /DSH token 用量和配置单价估算/)
  assert.equal(chain.status, 'paused')
})

check('legacy chains keep frozen USD estimates, exclude old usage from the new model, and price only new growth', () => {
  const world = fakeWorld({ inputCnyPerMillion: 2, cachedCnyPerMillion: 0.04, outputCnyPerMillion: 8, maxChainCostCny: 0, cooldownMs: 0 })
  const chainId = world.chain.chainId
  world.local.update(chainId, record => {
    delete record.costModel
    record.estimates = { 'session-old': 0.42 }
    record.tokenMarks = { 'session-old': { tokens: 330, uncached: 60, cached: 20, cacheWrite: 0, output: 30 } }
  })
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 2_800_000_000, 'the legacy estimate keeps its CNY value')
  // The first billing sample after the upgrade covers pre-upgrade usage: it becomes the offset, not a new charge.
  world.engine.noteUsage('session-old', {
    breakdown: { uncachedInputTokens: 160, outputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0 },
    billing: { full: { uncached: 160, cached: 20, cacheWrite: 0, output: 80 }, offPeak: { ...zeroUsage } },
  })
  let chain = world.local.readChain(chainId)
  assert.equal(chain.estimates['session-old'], 0.42, 'the legacy estimate stays frozen')
  assert.deepEqual(chain.tokenMarks['session-old'].billingOffset, { full: { uncached: 160, cached: 20, cacheWrite: 0, output: 80 }, offPeak: zeroUsage })
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 2_800_000_000, 'pre-upgrade usage is not charged twice')
  // New growth after the upgrade is priced by the new model: +1M uncached at full rate = 2 yuan.
  world.engine.noteUsage('session-old', {
    breakdown: { uncachedInputTokens: 1_000_160, outputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_160, cached: 20, cacheWrite: 0, output: 80 }, offPeak: { ...zeroUsage } },
  })
  chain = world.local.readChain(chainId)
  assert.equal(chain.estimates['session-old'], 0.42)
  assert.equal(world.engine.detail(chainId).chain.estimatedCnyNano, 4_800_000_000, 'frozen legacy 2.80 + new growth 2.00')
  const listed = world.engine.status().find(chain => chain.chainId === chainId)
  assert.equal(listed.sessionsDetail.find(session => session.sessionId === 'session-old').estimatedCnyNano, 4_800_000_000)
})

check('relay usage: an initializer joining a chain keeps pre-chain full/off-peak buckets as its billing offset', () => {
  const world = fakeWorld({ inputCnyPerMillion: 2, cachedCnyPerMillion: 0.04, outputCnyPerMillion: 8, maxChainCostCny: 0, cooldownMs: 0 })
  const makeAgent = (id) => ({ id, session: { id, header: { cwd: world.chain.cwd } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() {}, inject() {} })
  const agent = makeAgent('session-billing-baseline')
  world.setProjectedUsage('session-billing-baseline', { uncachedInputTokens: 400, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 })
  world.setProjectedBilling('session-billing-baseline', { full: { uncached: 400, cached: 200, cacheWrite: 0, output: 100 }, offPeak: { ...zeroUsage } })
  const started = world.engine.start({ agent, objective: 'billing baseline', cwd: world.chain.cwd })
  let chain = world.local.readChain(started.chainId)
  assert.equal(chain.costModel, COST_MODEL)
  assert.equal(world.engine.detail(started.chainId).chain.estimatedCnyNano, 0, 'pre-chain usage is not charged')
  assert.deepEqual(chain.tokenMarks['session-billing-baseline'].billingOffset, { full: { uncached: 400, cached: 200, cacheWrite: 0, output: 100 }, offPeak: zeroUsage })
  world.engine.noteUsage('session-billing-baseline', {
    breakdown: { uncachedInputTokens: 1_000_400, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_400, cached: 200, cacheWrite: 0, output: 100 }, offPeak: { ...zeroUsage } },
  })
  chain = world.local.readChain(started.chainId)
  assert.equal(chain.tokens, 1_000_000)
  assert.equal(world.engine.detail(started.chainId).chain.estimatedCnyNano, 2_000_000_000, 'only post-chain growth is priced')
})

await checkAsync('usage accounting: hot samples are buffered, unchanged samples do not rewrite relay.json, and native contextBreakdown is read', async () => {
  const world = fakeWorld({ cooldownMs: 0 })
  const chainId = world.chain.chainId
  let writes = 0
  const originalWrite = world.local.writeChain.bind(world.local)
  world.local.writeChain = (...args) => { writes += 1; return originalWrite(...args) }
  const breakdown = { uncachedInputTokens: 400, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 }
  world.engine.queueUsage('session-old', { breakdown })
  assert.equal(writes, 0, 'a hot sample is held until the throttle or a durable boundary')
  assert.equal(world.local.readChain(chainId).tokens ?? 0, 0)
  world.engine.flushPendingUsage()
  assert.equal(writes, 1)
  assert.equal(world.local.readChain(chainId).tokens, 700)
  world.engine.noteUsage('session-old', { breakdown })
  assert.equal(writes, 1, 'the same cumulative sample is not written again')
  world.engine.queueUsage('session-old', { breakdown })
  world.engine.flushPendingUsage()
  assert.equal(writes, 1, 'a queued duplicate is skipped too')

  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  world.engine.ctx.get = name => name === 'sessionProjections'
    ? { getProjections: (_session, keys) => ({ values: keys.includes('contextBreakdown') ? { contextBreakdown: { systemTokens: 100, toolsTokens: 200, messageTokens: 300 } } : {} }) }
    : originalGet(name)
  assert.deepEqual(world.engine.contextBreakdownOf(world.oldAgent.session), {
    systemTokens: 100, toolsTokens: 200, messageTokens: 300, totalTokens: 600,
  })
  const snapshot = world.engine.sessionSnapshot({ sessionId: 'session-old', index: 0, role: 'initializer', joinedAt: new Date().toISOString() })
  assert.deepEqual(snapshot.contextBreakdown, { systemTokens: 100, toolsTokens: 200, messageTokens: 300, totalTokens: 600 })
  world.engine.dispose()
})

check('native jobs events keep chain job status incremental and wake an idle owner once on settlement', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const running = { id: 'pwsh-1', kind: 'pwsh', owner: 'session-old', label: 'full rig', status: 'running' }
  let listCalls = 0
  let listener
  let unsubscribed = 0
  const jobs = {
    list(caller) { listCalls += 1; return caller === 'session-old' ? [running] : [] },
    events: { subscribe(filter, fn) { assert.deepEqual(filter, { owners: 'all' }); listener = fn; return () => { unsubscribed += 1 } } },
  }
  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  world.engine.ctx.get = name => {
    if (name === 'jobs') return jobs
    if (name === 'agents') return { ...originalGet(name), list: () => [world.oldAgent] }
    return originalGet(name)
  }
  const off = world.engine.observeJobs(jobs)
  const summary = () => world.engine.status().find(item => item.chainId === chainId)
  assert.deepEqual(summary().jobs, { running: 1, labels: ['full rig'] })
  const callsAfterSeed = listCalls
  world.engine.statusCache = null
  assert.deepEqual(summary().jobs, { running: 1, labels: ['full rig'] })
  assert.equal(listCalls, callsAfterSeed, 'later reads use the event-fed cache instead of jobs.list per session')
  listener({ type: 'progress', job: { ...running, progress: 'step 2' } })
  listener({ type: 'settled', job: { ...running, status: 'completed' } })
  assert.equal(world.engine.jobsOf(world.local.readChain(chainId)), null)
  const told = []
  world.oldAgent.followup = message => told.push(message.content[0].text)
  listener({ type: 'registered', job: { id: 'pwsh-2', kind: 'pwsh', owner: 'session-old', label: 'tests', status: 'running' } })
  listener({ type: 'settled', job: { id: 'pwsh-2', kind: 'pwsh', owner: 'session-old', label: 'tests', status: 'completed' } })
  assert.equal(told.length, 1, 'an idle owner is woken once for a settled job')
  assert.match(told[0], /^<relay_job_settled>[\s\S]*tests/)
  off()
  assert.equal(unsubscribed, 1)
  assert.equal(world.engine.jobsObserved, false)
})

await checkAsync('native compaction fallback: /relay compact runs through agent.runMaintenance and reports a no-op', async () => {
  const world = fakeWorld()
  const calls = []
  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  world.engine.ctx.get = name => name === 'compaction'
    ? { async compactNow(agent, signal) { calls.push({ agent: agent.id, aborted: signal?.aborted === true }); return { summary: [{ type: 'text', text: 'summary' }] } } }
    : originalGet(name)
  let maintenance = 0
  world.oldAgent.runMaintenance = async task => { maintenance += 1; return task({ aborted: false }) }
  const result = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'compact'))
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Compacted session-old/)
  assert.equal(maintenance, 1)
  assert.deepEqual(calls, [{ agent: 'session-old', aborted: false }])
  world.engine.ctx.get = name => name === 'compaction' ? { async compactNow() { return null } } : originalGet(name)
  const none = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'compact'))
  assert.equal(none.kind, 'success')
  assert.match(none.text, /Nothing to compact/)
  world.oldAgent.runMaintenance = async () => { throw new Error('session is active') }
  const failed = await handleRelayCommand(world.engine, commandInvocation(world.oldAgent, 'compact'))
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /native compaction did not run: session is active/)
})

await checkAsync('retiring a session drops held notices and inbox; pruner skips small results and records savings', async () => {
  const world = fakeWorld()
  let inboxCleared = 0
  world.oldAgent.inbox.clear = () => { inboxCleared += 1 }
  world.oldAgent.cancel = () => {}
  world.oldAgent.status = 'running'
  world.engine.notifyAgent(world.oldAgent, '<relay_a>held</relay_a>')
  assert.equal(world.engine.pendingNotices.get('session-old').length, 1)
  world.engine.cancelAgent('session-old', 'test retire')
  assert.equal(world.engine.pendingNotices.has('session-old'), false)
  assert.equal(inboxCleared, 1)

  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  let pruneCalls = 0
  const pruner = {
    config: { thresholdChars: 100, headChars: 50, tailChars: 20 },
    measureContent: blocks => blocks.reduce((total, block) => total + (block.text?.length ?? 0), 0),
    pruneSession: () => { pruneCalls += 1; return { charsRemoved: 500 } },
  }
  world.engine.ctx.get = name => name === 'toolResultPruner' ? pruner : originalGet(name)
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'small' }] }), 0)
  assert.equal(pruneCalls, 0, 'a small result does not scan the whole surface')
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'x'.repeat(200) }] }), 500)
  assert.equal(pruneCalls, 1)
  assert.deepEqual(world.engine.pruneStats.get('session-old'), { runs: 1, charsRemoved: 500 })
  const snapshot = world.engine.sessionSnapshot({ sessionId: 'session-old', index: 0, role: 'initializer', joinedAt: new Date().toISOString() })
  assert.equal(snapshot.pruneSavedChars, 500)
  assert.equal(world.engine.pruneToolResults(world.oldAgent), 500, 'a legacy call without blocks still scans')
  assert.equal(pruneCalls, 2)
})

await checkAsync('scoped native services: pruner and compaction resolve from the agent preset context when the plugin root has none', async () => {
  const world = fakeWorld()
  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  world.engine.ctx.get = name => (name === 'toolResultPruner' || name === 'compaction') ? undefined : originalGet(name)
  let pruneCalls = 0
  const pruner = {
    config: { thresholdChars: 10, headChars: 6, tailChars: 2 },
    measureContent: blocks => blocks.reduce((total, block) => total + (block.text?.length ?? 0), 0),
    pruneSession: () => { pruneCalls += 1; return { charsRemoved: 20 } },
  }
  const compactionCalls = []
  world.oldAgent.ctx = {
    get: name => name === 'toolResultPruner'
      ? pruner
      : name === 'compaction'
        ? { async compactNow(agent, signal) { compactionCalls.push({ agent: agent.id, aborted: signal?.aborted === true }); return { summary: [] } } }
        : undefined,
  }
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'small' }] }), 0)
  assert.equal(pruneCalls, 0, 'a small result skips the scoped pruner too')
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'x'.repeat(20) }] }), 20)
  assert.equal(pruneCalls, 1, 'the pruner comes from the agent preset scope, not the disabled root')
  assert.deepEqual(world.engine.pruneStats.get('session-old'), { runs: 1, charsRemoved: 20 })
  let maintenance = 0
  world.oldAgent.runMaintenance = async task => { maintenance += 1; return task({ aborted: false }) }
  const compacted = await world.engine.compactNow({ agent: world.oldAgent })
  assert.equal(compacted.compacted, true)
  assert.equal(compacted.chainId, world.chain.chainId)
  assert.equal(maintenance, 1)
  assert.deepEqual(compactionCalls, [{ agent: 'session-old', aborted: false }])
  world.oldAgent.ctx = { get: () => { throw new Error('scope is torn down') } }
  world.engine.ctx.get = originalGet
  world.engine.ctx.get = name => name === 'toolResultPruner'
    ? { ...pruner, pruneSession: () => ({ charsRemoved: 7 }) }
    : originalGet(name)
  assert.equal(world.engine.pruneToolResults(world.oldAgent), 7, 'a failing scoped lookup falls back to the root service')
  world.engine.dispose()
})

await checkAsync('preset-isolated services: native agentPresets.serviceFor bridges the isolate realm to toolResultPruner and compaction', async () => {
  const world = fakeWorld()
  const originalGet = world.engine.ctx.get.bind(world.engine.ctx)
  let pruneCalls = 0
  const pruner = {
    config: { thresholdChars: 10, headChars: 6, tailChars: 2 },
    measureContent: blocks => blocks.reduce((total, block) => total + (block.text?.length ?? 0), 0),
    pruneSession: () => { pruneCalls += 1; return { charsRemoved: 20 } },
  }
  const compactionCalls = []
  const agentPresets = {
    serviceFor(agent, name) {
      assert.equal(agent, world.oldAgent)
      if (name === 'toolResultPruner') return pruner
      if (name === 'compaction') {
        return { async compactNow(target, signal) { compactionCalls.push({ agent: target.id, aborted: signal?.aborted === true }); return { summary: [] } } }
      }
      return undefined
    },
  }
  world.engine.ctx.get = name => name === 'agentPresets'
    ? agentPresets
    : (name === 'toolResultPruner' || name === 'compaction') ? undefined : originalGet(name)
  // The agent context is inside the preset scope's child chain and cannot reach an
  // isolated sibling service; the native registry's serviceFor is the bridge.
  world.oldAgent.ctx = { get: () => undefined }
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'x'.repeat(20) }] }), 20)
  assert.equal(pruneCalls, 1)
  assert.equal(world.engine.pruneToolResults(world.oldAgent, { blocks: [{ type: 'text', text: 'small' }] }), 0)
  assert.equal(pruneCalls, 1)
  let maintenance = 0
  world.oldAgent.runMaintenance = async task => { maintenance += 1; return task({ aborted: false }) }
  const compacted = await world.engine.compactNow({ agent: world.oldAgent })
  assert.equal(compacted.compacted, true)
  assert.equal(maintenance, 1)
  assert.deepEqual(compactionCalls, [{ agent: 'session-old', aborted: false }])
  world.engine.dispose()
})

await checkAsync('approval auto-resumes a worker blocked on verify approval, clearing only that blocker', async () => {
  const world = gateWorld({ featureReview: false })
  const chainId = world.chain.chainId
  await world.engine.spawn({ agent: world.oldAgent, features: ['F001'] })
  const workerId = world.local.readChain(chainId).sessions.find(session => session.parentSessionId === 'session-old').sessionId
  assert.equal(workerId, 'session-new')
  const workerCalls = []
  world.newAgent.followup = (message) => { workerCalls.push(message?.content?.[0]?.text ?? '') }
  const refused = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, { agent: world.newAgent })
  assert.equal(refused.code, 'verify_unapproved', JSON.stringify(refused))
  world.engine.checkpoint({ agent: world.newAgent, blocked: true, blocker: { kind: 'external', who: 'human', action: 'approve the verify command in the panel' }, note: 'waiting for approval' })
  let worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker.waitsFor, 'verify-approval', 'the blocker remembers it waits on verify approval')
  const approved = world.remote.approveCommands(chainId, [FLAG_CMD])
  assert.ok(approved.resumed.some(item => item.sessionId === workerId), 'the approval resumes the blocked worker')
  worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker, null, 'the verify-approval blocker is cleared by the approval itself')
  assert.ok(world.local.readAudit(chainId, 100).some(record => record.kind === 'blocker.cleared' && record.detail?.sessionId === workerId), 'the clearance is audited')
  assert.ok(workerCalls.some(text => /relay_blocker_cleared|relay_worker_continue/.test(text)), JSON.stringify(workerCalls))
  // An unrelated external blocker on the same worker is not cleared by a later approval.
  world.engine.checkpoint({ agent: world.newAgent, blocked: true, blocker: { kind: 'external', who: 'human', action: 'rotate the staging password' }, note: 'waiting for password' })
  worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker.waitsFor, undefined, 'a blocker not waiting on verify approval carries no such marker')
  world.remote.approveCommands(chainId, [FLAG_CMD])
  worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker.action, 'rotate the staging password', 'an unrelated blocker stays')
})

await checkAsync('native subagent hosts a feature reviewer under the live head, registers it in the chain, and releases its activation on retirement', async () => {
  const world = gateWorld({ featureReview: true })
  const originalGet = world.engine.ctx.get
  const started = []
  const disposed = []
  let finishResult
  const result = new Promise(resolve => { finishResult = resolve })
  const subagents = {
    async startActivation(spec) {
      started.push(spec)
      return { childId: spec.childId, name: 'agent-1', messageId: 'm1', result, dispose: async () => { disposed.push(spec.childId) } }
    },
  }
  world.engine.ctx.get = name => (name === 'subagents' ? subagents : originalGet(name))
  const callsBefore = world.calls.length
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const until = async (predicate) => { for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(predicate()) }
  await until(() => started.length === 1)
  const spec = started[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.parent.id, 'session-old', 'the live chain head is the native parent')
  assert.match(spec.childId, /^session-/)
  assert.equal(spec.delivery, 'caller', 'review verdicts return through relay_review, not the parent notice channel')
  assert.match(spec.prompt[0].text, /<relay_feature_review>/)
  const newCalls = world.calls.slice(callsBefore)
  assert.equal(newCalls.some(call => call.kind === 'create'), false, 'no separate top-level session is opened for the reviewer')
  assert.equal(newCalls.some(call => call.kind === 'prompt'), false, 'the prompt goes through startActivation, not sessionController.prompt')
  const entry = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === spec.childId)
  assert.equal(entry?.role, 'reviewer')
  assert.equal(entry?.featureReview, 'F001')
  assert.ok(world.local.readAudit(world.chain.chainId, 100).some(record => record.kind === 'feature-review.started' && record.detail?.sessionId === spec.childId))
  const child = { id: spec.childId, session: { id: spec.childId, header: { cwd: world.chain.cwd, delegationDepth: 1 } } }
  const verdict = await world.tool('relay_review').execute({ verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'fine', requirementsCheck: 'SPEC.md requirements are met', readScope: 'full' }, { agent: child })
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  const stranger = { id: 'session-other-subagent', session: { id: 'session-other-subagent', header: { cwd: world.chain.cwd, delegationDepth: 1 } } }
  const refused = await world.tool('relay_status').execute({}, { agent: stranger })
  assert.equal(refused.code, 'subagent_caller', 'a delegated subagent that is not a registered reviewer is still refused')
  await until(() => disposed.includes(spec.childId))
  await world.engine.featureReviewQueues.get(world.chain.chainId)
  finishResult({ stopReason: 'completed' })
})

await checkAsync('a native final reviewer whose activation settles without a verdict pauses the chain for a retry', async () => {
  const world = gateWorld()
  const originalGet = world.engine.ctx.get
  const started = []
  const disposed = []
  let finishResult
  const result = new Promise(resolve => { finishResult = resolve })
  const subagents = {
    async startActivation(spec) {
      started.push(spec)
      return { childId: spec.childId, name: 'agent-1', messageId: 'm1', result, dispose: async () => { disposed.push(spec.childId) } }
    },
  }
  world.engine.ctx.get = name => (name === 'subagents' ? subagents : originalGet(name))
  await passAll(world)
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.status, 'reviewing')
  assert.equal(started.length, 1)
  const childId = started[0].childId
  assert.equal(world.local.readChain(world.chain.chainId).review.sessionId, childId)
  finishResult({ stopReason: 'completed' })
  for (let i = 0; i < 100 && world.status() === 'reviewing'; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  const chain = world.local.readChain(world.chain.chainId)
  assert.equal(chain.status, 'paused')
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError, /ended without a verdict/)
  assert.equal(world.engine.reviewerActivations.has(childId), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(disposed.includes(childId))
})

await checkAsync('ensureHeadGoal gives a single-chain head a native goal and leaves an existing user goal alone', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const id = world.engine.ensureHeadGoal(world.local.readChain(chainId), world.local, world.oldAgent)
  assert.equal(id, 'goal-seeded')
  const entry = world.local.readChain(chainId).sessions.find(session => session.sessionId === 'session-old')
  assert.equal(entry.goalId, 'goal-seeded')
  assert.equal(entry.goalSeeded, true)
  assert.equal(world.calls.filter(call => call.kind === 'goal-create').length, 1)
  const again = world.engine.ensureHeadGoal(world.local.readChain(chainId), world.local, world.oldAgent)
  assert.equal(again, undefined)
  assert.equal(world.calls.filter(call => call.kind === 'goal-create').length, 1)
})

check('DSH port: every chain member gets a native guard refusing direct writes to sealed truth files', () => {
  const world = fakeWorld({ workerMcp: 'relay', cooldownMs: 0 })
  const chainId = world.chain.chainId
  const guards = []
  const agent = {
    id: 'session-old',
    session: { id: 'session-old', header: { cwd: world.chain.cwd } },
    ctx: { get: name => (name === 'tools' ? {
      getAll: () => ['read', 'write', 'edit', 'apply_patch', 'relay_checkpoint'].map(name => ({ name })),
      names: () => ({ restrictable: ['read', 'write', 'edit', 'apply_patch', 'relay_checkpoint'] }),
      restrict: () => () => {},
      guard: guard => { guards.push(guard); return () => {} },
    } : undefined) },
  }
  world.engine.members.set('session-old', { chainId, truthDir: world.local.truthDir })
  applyNativeToolPolicy(world.engine.ctx, world.engine, agent)
  const truthDir = join(world.chain.cwd, '.relay', chainId)
  const guard = guards.at(-1)
  assert.equal(typeof guard, 'function')
  assert.match(guard({ name: 'write', arguments: { file_path: join(truthDir, 'features.json') } }), /truth_source_protected/)
  assert.match(guard({ name: 'edit', arguments: { file_path: join(truthDir, 'features.json') } }), /truth_source_protected/)
  assert.match(guard({ name: 'write', arguments: { file_path: join(truthDir, 'relay.json') } }), /truth_source_protected/)
  assert.match(guard({ name: 'apply_patch', arguments: { input: `*** Begin Patch\n*** Update File: .relay/${chainId}/features.json\n@@\n` } }), /truth_source_protected/, 'relative paths resolve against the session cwd')
  assert.equal(guard({ name: 'write', arguments: { file_path: join(truthDir, 'PROGRESS.md') } }), undefined, 'progress notes stay writable')
  assert.equal(guard({ name: 'write', arguments: { file_path: join(world.chain.cwd, 'src', 'app.js') } }), undefined)
  world.engine.dispose()
})

check('truth tamper audit records before/after hashes and a compact diff summary', () => {
  const world = sealedWorld()
  handEditFeatures(world, (document) => {
    document.features[0].passes = true
    document.features[0].evidence = 'npm test exit 0: 12/12 passed'
  })
  world.local.readFeatures(world.chain.chainId)
  const record = world.local.readAudit(world.chain.chainId, 100).find(entry => entry.kind === 'truth.tampered')
  const evidence = record?.detail?.evidence?.find(entry => entry.file === 'features.json')
  assert.ok(evidence !== undefined, JSON.stringify(record))
  assert.match(evidence.sealedSha256, /^[0-9a-f]{64}$/)
  assert.match(evidence.diskSha256, /^[0-9a-f]{64}$/)
  assert.notEqual(evidence.sealedSha256, evidence.diskSha256)
  assert.ok(evidence.lines.removed >= 1 && evidence.lines.added >= 1)
  assert.equal(typeof evidence.firstDiff?.removed, 'string')
  assert.equal(typeof evidence.firstDiff?.added, 'string')
  assert.ok(evidence.lines.removed + evidence.lines.added >= 2, JSON.stringify(evidence.lines))
  assert.equal(evidence.state, 'changed')
})

check('truth tamper audit diffs JSON by content, not by key order or layout', () => {
  const world = sealedWorld()
  const chainId = world.chain.chainId
  const chainPath = world.local.paths(chainId).chain
  const record = JSON.parse(readFileSync(chainPath, 'utf8'))
  // The incident: a worktree move rewrote relay.json outside the plugin with only the location fields changed.
  const moved = join(workspace, 'moved-worktree')
  record.cwd = moved
  record.truthDir = join(moved, '.relay')
  writeFileSync(chainPath, `${JSON.stringify(record, null, 2)}\n`)
  world.local.readChain(chainId)
  const audit = world.local.readAudit(chainId, 100).find(entry => entry.kind === 'truth.tampered')
  const evidence = audit?.detail?.evidence?.find(entry => entry.file === 'relay.json')
  assert.ok(evidence !== undefined, JSON.stringify(audit))
  assert.equal(evidence.state, 'changed')
  assert.match(evidence.firstDiff?.removed ?? '', /"cwd":/, 'the first diff names a field that really changed, not key order')
  assert.match(evidence.firstDiff?.added ?? '', new RegExp(`"cwd":.*moved-worktree`))
  assert.ok(evidence.lines.removed < evidence.lines.sealed - 1, `not a whole-file rewrite: ${JSON.stringify(evidence.lines)}`)
  assert.ok(evidence.lines.added < evidence.lines.disk - 1, `not a whole-file rewrite: ${JSON.stringify(evidence.lines)}`)
})

await checkAsync('verify result cache reuses a passing run on identical worktree content and invalidates on any file change', async () => {
  const world = gitGateWorld()
  const chainId = world.chain.chainId
  const real = world.engine.runCommand
  const runs = []
  world.engine.runCommand = (command, options) => { runs.push(command); return real(command, options) }
  world.remote.approveCommands(chainId, [FLAG_CMD])
  await world.engine.verifyIdle(chainId)
  assert.equal(runs.length, 1, 'the baseline ran the shared command once')
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true, evidence: 'exit 0, verified' }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(runs.length, 1, 'F001 reused the passing baseline run on unchanged content')
  const ran = world.engine.audit(chainId).filter(record => record.kind === 'verify.ran').at(-1)
  assert.equal(ran.detail.runs[0].reused, true)
  assert.equal(ran.detail.runs[0].exitCode, 0)
  assert.ok(world.feature('F001').passes)
  writeFileSync(join(world.chain.cwd, 'new-file.txt'), 'changed code\n')
  const second = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F002', passes: true, evidence: 'exit 0, verified' }] }, world.head)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(runs.length, 2, 'an untracked file changed the worktree content, so the command ran again')
  const ranSecond = world.engine.audit(chainId).filter(record => record.kind === 'verify.ran').at(-1)
  assert.equal(ranSecond.detail.runs[0].reused, undefined)
  world.engine.dispose()
})

await checkAsync('the verify fingerprint includes ignored generated files but skips dependency and cache trees', async () => {
  const { completeContentFingerprint } = await import('../lib/verify.js')
  const world = gitGateWorld()
  const cwd = world.chain.cwd
  const truthDir = world.local.truthDir
  writeFileSync(join(cwd, '.gitignore'), 'ignored.env\ndist/\n.next/\nnode_modules/\n')
  writeFileSync(join(cwd, 'ignored.env'), 'A=1\n')
  mkdirSync(join(cwd, 'dist'), { recursive: true })
  writeFileSync(join(cwd, 'dist', 'out.js'), 'v1\n')
  mkdirSync(join(cwd, '.next', 'cache'), { recursive: true })
  writeFileSync(join(cwd, '.next', 'cache', 'data'), 'one\n')
  mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), 'one\n')
  const first = completeContentFingerprint(cwd, truthDir)
  assert.equal(typeof first, 'string', 'the fingerprint is computed')
  writeFileSync(join(cwd, '.next', 'cache', 'data'), 'two\n')
  writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), 'two\n')
  assert.equal(completeContentFingerprint(cwd, truthDir), first, 'dependency and cache trees do not change the fingerprint')
  writeFileSync(join(cwd, 'dist', 'out.js'), 'v2\n')
  assert.notEqual(completeContentFingerprint(cwd, truthDir), first, 'generated sources still change it')
  writeFileSync(join(cwd, 'ignored.env'), 'A=2\n')
  assert.notEqual(completeContentFingerprint(cwd, truthDir), first, 'ignored env files still change it')
  world.engine.dispose()
})

await checkAsync('approving a verify command a worker already reported done skips the duplicate baseline run', async () => {
  const world = gateWorld()
  const real = world.engine.runCommand.bind(world.engine)
  let runs = 0
  world.engine.runCommand = (command, options) => { runs += 1; return real(command, options) }
  world.engine.awaitingHuman.set(world.chain.chainId, new Set(['F001', 'F002']))
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyIdle(world.chain.chainId)
  assert.equal(runs, 0, 'the waiting workers run the command themselves after approval')
  // A feature nobody reported done is still baselined as before.
  const other = gateWorld()
  const otherReal = other.engine.runCommand.bind(other.engine)
  let otherRuns = 0
  other.engine.runCommand = (command, options) => { otherRuns += 1; return otherReal(command, options) }
  other.engine.awaitingHuman.set(other.chain.chainId, new Set(['F001']))
  other.remote.approveCommands(other.chain.chainId, [FLAG_CMD])
  await other.engine.verifyIdle(other.chain.chainId)
  assert.equal(otherRuns, 1, 'the feature whose worker is not waiting still gets its baseline')
})

await checkAsync('a verify proposal approved by a human clears the waiting worker blocker just like a command approval', async () => {
  const world = gateWorld({ featureReview: false })
  const chainId = world.chain.chainId
  await world.engine.spawn({ agent: world.oldAgent, features: ['F001'] })
  const workerId = world.local.readChain(chainId).sessions.find(session => session.parentSessionId === 'session-old').sessionId
  world.remote.approveCommands(chainId, [FLAG_CMD])
  const proposed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', verify: 'node -e "process.exit(3)"' }] }, { agent: world.newAgent })
  assert.ok(Array.isArray(proposed.verifyProposed) && proposed.verifyProposed.includes('F001'), JSON.stringify(proposed))
  assert.ok(world.local.readChain(chainId).verifyProposals.F001)
  world.engine.checkpoint({ agent: world.newAgent, blocked: true, blocker: { kind: 'external', who: 'human', action: 'approve the verify proposal in the panel' }, note: 'waiting for proposal approval' })
  let worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker.waitsFor, 'verify-approval', 'an open proposal also counts as waiting for approval')
  const decided = world.remote.decideVerifyProposal(chainId, 'F001', true)
  assert.equal(decided.approved, true)
  assert.ok(decided.resumed.some(item => item.sessionId === workerId))
  worker = world.local.readChain(chainId).sessions.find(session => session.sessionId === workerId)
  assert.equal(worker.blocker, null)
  assert.equal(world.local.readChain(chainId).verifyProposals.F001, undefined)
})

await checkAsync('cancelling a review releases the native reviewer activation', async () => {
  const world = fakeWorld({ pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false })
  const chainId = world.chain.chainId
  world.local.update(chainId, (record) => {
    record.status = 'reviewing'
    record.review = { round: 1, sessionId: 'session-rev', startedAt: new Date().toISOString() }
    record.sessions.push({ sessionId: 'session-rev', role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  let aborted = 0
  let disposed = 0
  const fake = {
    abort: { abort: () => { aborted += 1 } },
    activation: { dispose: async () => { disposed += 1 } },
  }
  world.engine.reviewerActivations.set('session-rev', fake)
  world.engine.setPaused({ chainId, paused: true })
  assert.equal(aborted, 1, 'the activation abort signal is fired')
  assert.equal(disposed, 1, 'the activation is disposed')
  assert.equal(world.engine.reviewerActivations.has('session-rev'), false)
  assert.equal(world.local.readChain(chainId).sessions.find(session => session.sessionId === 'session-rev').retireReason, 'review-cancelled')
})

await checkAsync('verify cache key includes RELAY_BASE and ignored-file changes invalidate a cached pass', async () => {
  const world = gitGateWorld()
  const chainId = world.chain.chainId
  const key = world.engine.verifyCacheKey(world.chain.cwd, 'cmd', 'fp', world.local.readChain(chainId), world.local)
  const other = { ...world.local.readChain(chainId), baseCommit: 'different-base-commit' }
  assert.notEqual(world.engine.verifyCacheKey(world.chain.cwd, 'cmd', 'fp', other, world.local), key, 'two chains with different RELAY_BASE must not share a cached run')
  writeFileSync(join(world.chain.cwd, '.gitignore'), 'ignored.env\n')
  const real = world.engine.runCommand
  let runs = 0
  world.engine.runCommand = (command, options) => { runs += 1; return real(command, options) }
  world.remote.approveCommands(chainId, [FLAG_CMD])
  await world.engine.verifyIdle(chainId)
  assert.equal(runs, 1)
  const chain = world.local.readChain(chainId)
  await world.engine.runCommands(chain, [FLAG_CMD], chain.cwd)
  assert.equal(runs, 1, 'unchanged worktree reuses the cached pass')
  writeFileSync(join(world.chain.cwd, 'ignored.env'), 'SECRET=changed\n')
  await world.engine.runCommands(chain, [FLAG_CMD], chain.cwd)
  assert.equal(runs, 2, 'a gitignored file change invalidates the cached pass')
})

await checkAsync('verify cache: scoped to feature files, survives truth writes and unrelated feature files, invalidates on shared or ignored changes', async () => {
  const CMD1 = "node -e \"process.exit(require('fs').existsSync('f1.flag') ? 1 : 0)\""
  const CMD2 = "node -e \"process.exit(require('fs').existsSync('f2.flag') ? 1 : 0)\""
  const world = gateWorld({}, { features: [
    { id: 'F001', title: 'first', verify: CMD1, files: ['a.txt'] },
    { id: 'F002', title: 'second', verify: CMD2, files: ['b.txt'] },
  ] })
  const chainId = world.chain.chainId
  const git = (...args) => execFileSync('git', args, { cwd: world.chain.cwd, stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  writeFileSync(join(world.chain.cwd, 'a.txt'), 'a1\n')
  writeFileSync(join(world.chain.cwd, 'b.txt'), 'b1\n')
  writeFileSync(join(world.chain.cwd, 'shared.txt'), 's1\n')
  writeFileSync(join(world.chain.cwd, '.gitignore'), '.env\n')
  git('add', 'a.txt', 'b.txt', 'shared.txt', '.gitignore')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
  const real = world.engine.runCommand
  const ran = []
  world.engine.runCommand = (command, options) => { ran.push(command); return real(command, options) }
  world.remote.approveCommands(chainId, [CMD1, CMD2])
  await world.engine.verifyIdle(chainId)
  assert.equal(ran.filter(command => command === CMD1).length, 1, 'baseline ran CMD1 once')
  ran.length = 0
  const chain = world.local.readChain(chainId)
  await world.engine.runCommands(chain, [CMD1], chain.cwd)
  assert.equal(ran.length, 0, 'same content reuses the cached pass')
  // A truth write (every checkpoint) changes features.json but not what the command reads.
  world.local.patchFeatures(chainId, [{ id: 'F002', notes: 'truth write' }])
  await world.engine.runCommands(world.local.readChain(chainId), [CMD1], chain.cwd)
  assert.equal(ran.length, 0, 'a features.json write no longer invalidates the verify cache')
  // Another feature's own file changed: CMD1 does not read it, CMD2 does.
  writeFileSync(join(world.chain.cwd, 'b.txt'), 'b2\n')
  await world.engine.runCommands(world.local.readChain(chainId), [CMD1], chain.cwd)
  assert.equal(ran.length, 0, 'an unrelated feature file does not invalidate CMD1')
  await world.engine.runCommands(world.local.readChain(chainId), [CMD2], chain.cwd)
  assert.deepEqual(ran, [CMD2], 'the owning feature file change reruns CMD2')
  // A shared (unowned) file changed: everything runs again.
  ran.length = 0
  writeFileSync(join(world.chain.cwd, 'shared.txt'), 's2\n')
  await world.engine.runCommands(world.local.readChain(chainId), [CMD1], chain.cwd)
  assert.deepEqual(ran, [CMD1], 'a shared file outside every feature files invalidates CMD1')
  // An ignored file changed: everything runs again.
  ran.length = 0
  writeFileSync(join(world.chain.cwd, '.env'), 'SECRET=changed\n')
  await world.engine.runCommands(world.local.readChain(chainId), [CMD1], chain.cwd)
  assert.deepEqual(ran, [CMD1], 'an ignored file change invalidates CMD1')
})

await checkAsync('baseline trial skips feature commands whose test is not written yet and uses the short trial timeout', async () => {
  assert.equal(resolveConfig({}).baselineTrialTimeoutSeconds, 120)
  assert.throws(() => resolveConfig({ baselineTrialTimeoutSeconds: 3 }), /baselineTrialTimeoutSeconds/)
  const world = gateWorld({ featureReview: false }, { features: [{ id: 'F001', title: 'first', verify: 'node test/new.test.mjs', files: ['test/new.test.mjs'] }] })
  const chainId = world.chain.chainId
  world.engine.config = { ...world.engine.config, baselineTrialTimeoutSeconds: 17 }
  const real = world.engine.runCommand
  const calls = []
  world.engine.runCommand = (command, options) => { calls.push({ command, timeoutMs: options?.timeoutMs }); return real(command, options) }
  world.remote.approveCommands(chainId, ['node test/new.test.mjs'])
  await world.engine.verifyIdle(chainId)
  assert.deepEqual(calls, [], 'the baseline does not run a test file that does not exist yet')
  const skipped = world.engine.audit(chainId).find(record => record.kind === 'verify.baseline-skipped')
  assert.equal(skipped?.detail?.reason, 'inputs-not-yet-written')
  assert.deepEqual(skipped?.detail?.missing, ['test/new.test.mjs'])
  // Once written, the real checkpoint runs it and records the exit code.
  mkdirSync(join(world.chain.cwd, 'test'), { recursive: true })
  writeFileSync(join(world.chain.cwd, 'test', 'new.test.mjs'), 'process.exit(0)\n')
  world.remote.approveCommands(chainId, ['node test/new.test.mjs'])
  await world.engine.verifyIdle(chainId)
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(world.feature('F001').passes, true)
  // An existing-input feature command runs its baseline with the short trial limit.
  const timed = gateWorld({ featureReview: false }, { features: [{ id: 'F002', title: 'second', verify: 'node test/old.test.mjs', files: ['test/old.test.mjs'] }] })
  mkdirSync(join(timed.chain.cwd, 'test'), { recursive: true })
  writeFileSync(join(timed.chain.cwd, 'test', 'old.test.mjs'), 'process.exit(0)\n')
  timed.engine.config = { ...timed.engine.config, baselineTrialTimeoutSeconds: 17, verifyTimeoutSeconds: 900 }
  const realTimed = timed.engine.runCommand
  const seen = []
  timed.engine.runCommand = (command, options) => { seen.push({ command, timeoutMs: options?.timeoutMs }); return realTimed(command, options) }
  timed.remote.approveCommands(timed.chain.chainId, ['node test/old.test.mjs'])
  await timed.engine.verifyIdle(timed.chain.chainId)
  assert.equal(seen.find(call => call.command === 'node test/old.test.mjs')?.timeoutMs, 17_000, 'a feature trial is capped by baselineTrialTimeoutSeconds')
  // verifyFull keeps the full verifyTimeoutSeconds for its timing run.
  const full = gateWorld({ featureReview: false }, { verifyFull: FLAG_CMD })
  full.engine.config = { ...full.engine.config, baselineTrialTimeoutSeconds: 17, verifyTimeoutSeconds: 900 }
  const realFull = full.engine.runCommand
  const fullSeen = []
  full.engine.runCommand = (command, options) => { fullSeen.push({ command, timeoutMs: options?.timeoutMs }); return realFull(command, options) }
  full.remote.approveCommands(full.chain.chainId, [FLAG_CMD])
  await full.engine.verifyIdle(full.chain.chainId)
  assert.equal(fullSeen.find(call => call.command === FLAG_CMD)?.timeoutMs, 900_000, 'verifyFull timing is not shortened')
})

check('truth guard follows the session current working directory and trimmed patch headers', () => {
  const world = fakeWorld({ cooldownMs: 0 })
  const chainId = world.chain.chainId
  const guards = []
  const agent = {
    id: 'session-old',
    session: { id: 'session-old', header: { cwd: world.chain.cwd } },
    ctx: { get: name => (name === 'tools' ? {
      getAll: () => ['read', 'write', 'edit', 'apply_patch', 'relay_checkpoint'].map(name => ({ name })),
      names: () => ({ restrictable: ['read', 'write', 'edit', 'apply_patch', 'relay_checkpoint'] }),
      restrict: () => () => {},
      guard: guard => { guards.push(guard); return () => {} },
    } : undefined) },
  }
  world.engine.members.set('session-old', { chainId, truthDir: world.local.truthDir })
  applyNativeToolPolicy(world.engine.ctx, world.engine, agent)
  const guard = guards.at(-1)
  const truthDir = join(world.chain.cwd, '.relay', chainId)
  assert.match(guard({ name: 'apply_patch', arguments: { input: `*** Begin Patch\n  *** Update File: .relay/${chainId}/features.json\n@@\n` } }), /truth_source_protected/, 'an indented patch header is still recognised')
  const originalGet = world.engine.ctx.get
  world.engine.ctx.get = name => (name === 'workingDirectory' ? { get: () => join(world.chain.cwd, '.relay') } : originalGet(name))
  assert.match(guard({ name: 'write', arguments: { file_path: `${chainId}/features.json` } }), /truth_source_protected/, 'a relative path resolves against the current working directory, not the original header cwd')
  world.engine.ctx.get = originalGet
  world.engine.dispose()
})

check('worktree settings: validate relative paths and parse comma/space separated lists', () => {
  const config = resolveConfig({ worktreeSymlinkDirectories: 'node_modules, dist', worktreeSparsePaths: 'src\\app packages\\web' })
  assert.deepEqual(parseWorktreePathList(config.worktreeSymlinkDirectories), ['node_modules', 'dist'])
  assert.deepEqual(parseWorktreePathList(config.worktreeSparsePaths), ['src/app', 'packages/web'])
  assert.throws(() => resolveConfig({ worktreeSymlinkDirectories: '../secret' }), /relative paths inside the repository/)
  assert.throws(() => resolveConfig({ worktreeSparsePaths: 'C:/absolute' }), /relative paths inside the repository/)
})

await checkAsync('DSH #111: group worktree links directories, honors sparse paths, copies .worktreeinclude, and unlinks before cleanup', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'relay-wt-repo-'))
  const wtRoot = mkdtempSync(join(tmpdir(), 'relay-wt-root-'))
  try {
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'docs'), { recursive: true })
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'src', 'a.txt'), 'a\n')
    writeFileSync(join(repo, 'docs', 'b.txt'), 'b\n')
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    writeFileSync(join(repo, '.env.local'), 'SECRET=1\n')
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.env.local\n')
    writeFileSync(join(repo, '.worktreeinclude'), '.env.local\n')
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true })
    git('init', '-q')
    git('add', 'src/a.txt', 'docs/b.txt', '.gitignore')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
    const tree = await createGroupWorktree({ cwd: repo, chainId: 'chain-abc12345', groupId: 'G1', worktreeRoot: wtRoot, symlinkDirectories: ['node_modules'], sparsePaths: ['src'] })
    assert.deepEqual(tree.linked, ['node_modules'])
    assert.equal(tree.included.copied, 1)
    assert.equal(readFileSync(join(tree.path, '.env.local'), 'utf8'), 'SECRET=1\n')
    assert.equal(existsSync(join(tree.path, 'src', 'a.txt')), true)
    assert.equal(existsSync(join(tree.path, 'docs', 'b.txt')), false, 'sparse checkout leaves out docs')
    assert.equal(readFileSync(join(tree.path, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 1\n')
    const { leftover } = await cleanupGroupWorktree({ cwd: repo, path: tree.path, branch: tree.branch })
    assert.equal(existsSync(tree.path), false)
    if (leftover !== null) await removeFolder(leftover)
    assert.equal(existsSync(join(repo, 'node_modules', 'pkg', 'index.js')), true, 'cleanup unlinks before remove: the main checkout stays intact')
    assert.equal(existsSync(join(repo, 'src', 'a.txt')), true)
  } finally {
    await removeFolder(repo).catch(() => {})
    await removeFolder(wtRoot).catch(() => {})
  }
})

check('budget hard stop: reaching maxChainTokens cancels a live chain session with a hook cause and records it', () => {
  const world = fakeWorld({ maxChainTokens: 100, cooldownMs: 0 })
  const chainId = world.chain.chainId
  const canceled = []
  world.oldAgent.status = 'running'
  world.oldAgent.cancel = cause => { canceled.push(cause) }
  world.engine.noteUsage('session-old', {
    breakdown: { uncachedInputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    billing: { full: { uncached: 1_000_000, cached: 0, cacheWrite: 0, output: 100_000 }, offPeak: { ...zeroUsage } },
  })
  assert.equal(canceled.length, 1)
  assert.equal(canceled[0].kind, 'hook')
  assert.match(canceled[0].reason, /maxChainTokens/)
  const stopped = world.local.readAudit(chainId, 200).filter(record => record.kind === 'chain.budget-stopped')
  assert.equal(stopped.length, 1)
  assert.deepEqual(stopped[0].detail.sessions, ['session-old'])
  assert.match(world.local.readChain(chainId).blocker?.action ?? '', /maxChainTokens/)
})

await checkAsync('GitHub #116 6.5: head approves a worker tool call through DSH approval/request; a human answer wins when it comes first', async () => {
  const world = spawnWorld({ headApprovesWorkers: true })
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  const request = { agent: world.child, toolName: 'bash', callId: 'call-1', reason: 'run the tests', signal: new AbortController().signal }
  let answerHuman
  const outcome = handleApprovalRequest(world.engine.ctx, world.engine, request, () => new Promise(resolve => { answerHuman = resolve }))
  await new Promise(resolve => setTimeout(resolve, 0))
  const told = world.calls.filter(call => call.kind === 'followup' && call.sessionId === 'session-parent' && call.text.includes('<relay_worker_approval>')).at(-1)
  assert.ok(told !== undefined, 'the head is told about the waiting worker approval')
  const approvalId = /approvalId=(ap-[0-9a-f]+)/.exec(told.text)?.[1]
  assert.ok(approvalId)
  assert.equal(world.engine.decideWorkerApproval({ agent: world.parent, approvalId, allow: true }).decided, true)
  assert.equal(await outcome, 'allowed-once')
  assert.equal(world.engine.audit(world.chain.chainId).filter(record => record.kind === 'approval.decided-by-head').length, 1)
  // A human answering first settles the approval and the head can no longer answer the same id.
  const second = { agent: world.child, toolName: 'bash', callId: 'call-2', reason: 'another call', signal: new AbortController().signal }
  const secondOutcome = handleApprovalRequest(world.engine.ctx, world.engine, second, () => Promise.resolve('rejected'))
  assert.equal(await secondOutcome, 'rejected')
  const lastTold = world.calls.filter(call => call.kind === 'followup' && call.sessionId === 'session-parent' && call.text.includes('<relay_worker_approval>')).at(-1)
  const secondId = /approvalId=(ap-[0-9a-f]+)/.exec(lastTold.text)?.[1]
  assert.throws(() => world.engine.decideWorkerApproval({ agent: world.parent, approvalId: secondId, allow: true }), /no tool call waits/)
  world.engine.clearChainTimers(world.local.readChain(world.chain.chainId))
})

await checkAsync('write faults: logged failures surface on the chain detail, inbox and dismiss through the remote', async () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  world.engine.noteWriteFault(chainId, 'audit', new Error('ENOSPC: no space left'))
  const status = world.engine.status().find(chain => chain.chainId === chainId)
  assert.equal(status.writeFault.count, 1)
  assert.deepEqual(status.writeFault.whats, ['audit'])
  assert.equal(world.engine.detail(chainId).writeFault.reason, 'ENOSPC: no space left')
  const items = waitingItems(world.engine.status(), { detail: id => world.engine.detail(id), headGone: () => false })
  const item = items.find(entry => entry.kind === 'write-fault')
  assert.ok(item !== undefined)
  assert.match(item.text, /写盘失败 1 次/)
  assert.equal(item.action.type, 'dismiss-write-fault')
  const remote = new RelayRemote(world.engine)
  assert.equal(remote.dismissWriteFault(chainId).dismissed, true)
  assert.equal(world.engine.detail(chainId).writeFault, null)
  world.engine.dispose()
})

check('relay-metrics: DSH audit records produce wait, flaky, stopped-early and wait-cost metrics', () => {
  const audit = [
    { at: '2026-12-21T00:00:00.000Z', kind: 'chain.started' },
    { at: '2026-12-21T00:01:00.000Z', kind: 'session.continued', detail: { idleMs: 120_000 } },
    { at: '2026-12-21T00:02:00.000Z', kind: 'verify.waited', detail: { waitedMs: 180_000 } },
    { at: '2026-12-21T00:03:00.000Z', kind: 'handoff.first-edit', detail: { ms: 5000 } },
    { at: '2026-12-21T00:04:00.000Z', kind: 'verify.flaky', detail: { command: 'npm test', exitCode: 1 } },
    { at: '2026-12-21T00:05:00.000Z', kind: 'verify.final', detail: { runs: [{ command: 'a', exitCode: 0, durationMs: 1000 }, { command: 'b', exitCode: null, stoppedEarly: true }] } },
    { at: '2026-12-21T00:06:00.000Z', kind: 'cluster.cleanup-reclaimed', detail: { freedMiB: 42 } },
    { at: '2026-12-21T00:07:00.000Z', kind: 'chain.budget-stopped', detail: { sessions: ['session-old'] } },
    { at: '2026-12-21T00:10:00.000Z', kind: 'chain.finished', detail: { evidence: 'done' } },
  ]
  const metrics = chainMetrics({ audit })
  assert.equal(metrics.waits.continueIdleMinutes, 2)
  assert.equal(metrics.waits.verifyQueueMinutes, 3)
  assert.deepEqual(metrics.waits.handoffFirstEdit, { count: 1, medianSeconds: 5 })
  assert.equal(metrics.flaky, 1)
  assert.equal(metrics.stoppedEarly, 1)
  assert.equal(metrics.cleanupReclaimedMiB, 42)
  assert.equal(metrics.budgetStops, 1)
  assert.equal(metrics.verify.runs, 1, 'a command stopped before running is not counted as a run')
})

await checkAsync('GitHub #116 8.8: branchCommitCount outside HEAD ignores commits the workspace already holds', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'relay-count-'))
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git('add', 'a.txt')
    git('commit', '-q', '-m', 'base')
    const base = git('rev-parse', 'HEAD').toString().trim()
    git('checkout', '-q', '-b', 'group')
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    git('add', 'b.txt')
    git('commit', '-q', '-m', 'group work')
    assert.equal(await branchCommitCount({ cwd: repo, base, branch: 'group' }), 1)
    git('checkout', '-q', 'main')
    git('merge', '-q', '--no-ff', 'group', '-m', 'merge group')
    assert.equal(await branchCommitCount({ cwd: repo, base, branch: 'group', outside: 'HEAD' }), 0, 'the workspace already holds the group commit')
  } finally {
    await removeFolder(repo).catch(() => {})
  }
})

check('GitHub #116 8.9: autoPickRecommended is a boolean config with default true', () => {
  assert.equal(resolveConfig({}).autoPickRecommended, true)
  assert.equal(resolveConfig({ autoPickRecommended: false }).autoPickRecommended, false)
  assert.throws(() => resolveConfig({ autoPickRecommended: 'yes' }), /autoPickRecommended must be a boolean/)
})

check('no-baseline hold: backlog/todo/issue/notes documents are not design documents; design and PRD documents still are', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-docs-'))
  try {
    mkdirSync(join(dir, 'docs', 'backlog'), { recursive: true })
    for (const file of ['docs/open-issues-backlog.md', 'docs/backlog/B-257.md', 'docs/design.md', 'PRD.md', 'README.zh.md', 'docs/todo.md', 'docs/progress.md']) {
      writeFileSync(join(dir, file), '# doc\n')
    }
    const text = '参照 docs/open-issues-backlog.md、docs/backlog/B-257.md、docs/design.md、PRD.md、README.zh.md、docs/todo.md、docs/progress.md 完成'
    assert.deepEqual(namedDocuments(dir, text), ['docs/design.md', 'PRD.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('GitHub #117: cleanupGroupWorktree unlinks session-made links pointing outside before removing the worktree', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'relay-wt117-'))
  const wtRoot = mkdtempSync(join(tmpdir(), 'relay-wt117-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'relay-wt117-out-'))
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git('add', 'a.txt')
    git('commit', '-q', '-m', 'base')
    writeFileSync(join(outside, 'precious.txt'), 'keep me\n')
    const tree = await createGroupWorktree({ cwd: repo, chainId: 'chain-117test', groupId: 'G1', worktreeRoot: wtRoot })
    symlinkSync(outside, join(tree.path, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir')
    const walked = unlinkOutsideLinks(tree.path)
    assert.equal(walked.clear, true)
    assert.equal(walked.links.includes('linked-out'), true)
    assert.equal(existsSync(join(tree.path, 'linked-out')), false)
    assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep me\n', 'the outside target is untouched')
    const result = await cleanupGroupWorktree({ cwd: repo, path: tree.path, branch: tree.branch })
    assert.equal(existsSync(tree.path), false)
    assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep me\n')
    if (result.leftover !== null) await removeFolder(result.leftover)
  } finally {
    await removeFolder(repo).catch(() => {})
    await removeFolder(wtRoot).catch(() => {})
    await removeFolder(outside).catch(() => {})
  }
})

check('GitHub #118: feature review prompt carries rulings that name the feature or its splitFrom, including overturned ones', () => {
  const truthDir = join(workspace, '.relay-test-118')
  const text = renderFeatureReviewPrompt({
    chain: { chainId: 'chain-118', objective: 'test objective' },
    truthDir,
    feature: { id: 'F07', title: 'feature seven', acceptance: ['observable'], verify: 'true', files: ['src/a.js'] },
    baseCommit: 'abc1234',
    rulings: [
      { id: 'R1', summary: 'F07 must show the notice', status: 'confirmed' },
      { id: 'R2', summary: 'F070 is a different feature', status: 'confirmed' },
      { id: 'R3', summary: 'split from F06: F07 keeps the old format', status: 'overturned', note: 'use the new format' },
      { id: 'R4', summary: 'F07 related but ignored status', status: 'overturned', note: 'old wording from R4' },
      { id: 'R5', summary: 'F06 split source ruling', status: 'recorded' },
    ],
  })
  // feature.splitFrom names F06
  const withSplit = renderFeatureReviewPrompt({
    chain: { chainId: 'chain-118', objective: 'test objective' },
    truthDir,
    feature: { id: 'F07', title: 'feature seven', splitFrom: 'F06', acceptance: ['observable'], verify: 'true' },
    baseCommit: 'abc1234',
    rulings: [
      { id: 'R1', summary: 'F07 must show the notice', status: 'confirmed' },
      { id: 'R2', summary: 'F070 is a different feature', status: 'confirmed' },
      { id: 'R3', summary: 'F06 split source ruling', status: 'overturned', note: 'use the new format' },
    ],
  })
  assert.ok(withSplit.includes('R1 (confirmed by a human): F07 must show the notice'))
  assert.ok(withSplit.includes('R3 (overturned by a human; what they want instead counts)') && withSplit.includes('instead: use the new format'))
  assert.equal(withSplit.includes('F070'), false, 'a whole feature id only: F070 is not F07')
  assert.ok(withSplit.includes('decisions.md'))
  assert.ok(text.length > 0)
  const withPrevious = renderFeatureReviewPrompt({
    chain: { chainId: 'chain-118', objective: 'test objective' },
    truthDir,
    feature: { id: 'F07', title: 'feature seven', acceptance: ['observable'], verify: 'true', files: ['src/a.js'] },
    baseCommit: 'abc1234',
    previousReview: { verdict: 'mismatch', findings: 'prior finding text', at: '2026-12-23T00:00:00.000Z' },
  })
  assert.ok(withPrevious.includes('previous feature review') && withPrevious.includes('prior finding text') && withPrevious.includes('First check each prior finding'))
})

check('GitHub #119: upkeep notice says what merge happened before it', () => {
  const text = renderUpkeepNotice({
    chainId: 'chain-119',
    after: 'merging group G1',
    upkeep: { results: [{ name: 'statusCheck', command: 'true', exitCode: 0, timedOut: false, tail: '' }], skipped: [] },
  })
  assert.match(text, /ran the upkeep commands after merging group G1/)
  assert.match(text, /A failure here is the merged result's/)
})

check('GitHub #116 8.9: a full-access session auto-picks the recommended blocker option as a user-visible ruling; options with does still wait', () => {
  const world = fakeWorld()
  const chainId = world.chain.chainId
  const originalGet = world.engine.ctx.get
  let preset = { name: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' }
  world.engine.ctx.get = name => name === 'permissionPresets' ? { current: () => preset.name, resolve: () => preset } : originalGet(name)
  assert.equal(world.engine.runsWithoutPermissionPrompts(world.oldAgent), true)
  const picked = world.engine.checkpoint({
    agent: world.oldAgent,
    blocker: { kind: 'decision', action: 'which queue', options: ['redis', 'sqs'], recommend: { option: 1, why: 'already running' } },
  })
  assert.equal(picked.blocker, null, 'the blocker is not raised')
  assert.equal(picked.autoPicked.option, 1)
  assert.match(picked.autoPicked.note, /DSH full-access preset/)
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'blocker.auto-picked' && record.detail.choice === 0))
  const chain = world.local.readChain(chainId)
  const ruling = Object.values(chain.rulings ?? {}).find(entry => entry.userVisible === true && entry.summary.includes('自动采用推荐'))
  assert.ok(ruling !== undefined, 'the pick is recorded as a userVisible ruling')
  assert.equal(chain.status, 'active', 'the chain is not paused by an auto-picked blocker')
  // An option that accepts coverage or waives verifyFull stays with a human.
  const held = world.engine.checkpoint({
    agent: world.oldAgent,
    blocker: { kind: 'decision', action: 'waive suite', options: [{ label: 'waive', does: { waiveVerifyFull: 'CI outage' } }, { label: 'wait' }], recommend: { option: 1, why: 'faster' } },
  })
  assert.ok(held.blocker !== null && held.blocker !== undefined, 'an option with does still raises the blocker')
  // Another permission preset (with prompts) keeps waiting for a human.
  preset = { name: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' }
  world.engine.recordBlocker(world.local, chainId, null)
  assert.equal(world.engine.runsWithoutPermissionPrompts(world.oldAgent), false)
  const waiting = world.engine.checkpoint({
    agent: world.oldAgent,
    blocker: { kind: 'decision', action: 'which queue', options: ['redis', 'sqs'], recommend: { option: 2, why: 'simpler' } },
  })
  assert.ok(waiting.blocker !== null && waiting.blocker !== undefined, 'a session with permission prompts still waits')
  world.engine.ctx.get = originalGet
  world.engine.dispose()
})

/** Poll a condition driven by real timers in the aftercare checks. */
async function waitFor(predicate, message, timeoutMs = 1500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(predicate(), message)
}

check('aftercare config: off by default; enabling needs a prompt file and an absolute cwd', () => {
  const defaults = resolveConfig({})
  assert.equal(defaults.aftercareEnabled, false)
  assert.equal(defaults.aftercarePromptFile, '')
  assert.throws(() => resolveConfig({ aftercareEnabled: true }), /aftercarePromptFile is required/)
  assert.throws(() => resolveConfig({ aftercareCwd: 'relative/path' }), /aftercareCwd must be an absolute path/)
  assert.throws(() => resolveConfig({ aftercareEnabled: 'yes' }), /aftercareEnabled must be a boolean/)
  const ok = resolveConfig({ aftercareEnabled: true, aftercarePromptFile: 'prompt.md', aftercareCwd: workspace, aftercareAgentPreset: 'standard' })
  assert.equal(ok.aftercareEnabled, true)
  assert.equal(ok.aftercarePromptFile, 'prompt.md')
})

await checkAsync('aftercare: a reviewed chain waiting for a human triggers nothing; human acceptance opens one fresh session with the prompt and chain facts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-aftercare-home-'))
  const promptFile = join(home, 'prompt.md')
  writeFileSync(promptFile, '# 复盘提示词\n只复盘这一条链。\n')
  const aftercareCwd = mkdtempSync(join(tmpdir(), 'relay-aftercare-cwd-'))
  const world = gateWorld({ aftercareEnabled: true, aftercarePromptFile: promptFile, aftercareCwd, aftercareAgentPreset: 'standard' }, {}, { aftercare: { home, retryMs: 20 } })
  try {
    await passAll(world)
    await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
    assert.equal(world.status(), 'reviewing')
    await world.tool('relay_review').execute({
      verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
      summary: 'built as designed', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
    }, { agent: world.newAgent })
    await finalRunSettled(world)
    assert.equal(world.status(), 'awaiting_acceptance')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(world.calls.filter(call => call.kind === 'create' && call.cwd === aftercareCwd).length, 0, 'no aftercare session before done')
    assert.equal(world.calls.some(call => typeof call.text === 'string' && call.text.includes('【任务链结束触发】')), false)
    world.remote.acceptChain(world.chain.chainId)
    assert.equal(world.status(), 'done')
    const stateFile = join(home, 'trigger.json')
    await waitFor(() => existsSync(stateFile) && JSON.parse(readFileSync(stateFile, 'utf8')).triggered?.[world.chain.chainId] !== undefined, 'aftercare should be sent after acceptance')
    const creates = world.calls.filter(call => call.kind === 'create' && call.cwd === aftercareCwd)
    assert.equal(creates.length, 1, 'one fresh follow-up session')
    const prompts = world.calls.filter(call => call.kind === 'prompt' && typeof call.text === 'string' && call.text.includes('【任务链结束触发】'))
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0].text.includes(world.chain.chainId))
    assert.ok(prompts[0].text.includes(world.chain.cwd))
    assert.ok(prompts[0].text.includes('完成证据: all done'))
    assert.ok(prompts[0].text.includes('# 复盘提示词') && prompts[0].text.includes('只复盘这一条链。'))
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.deepEqual(state.pending, [])
    assert.equal(state.triggered[world.chain.chainId].sessionId, 'session-new')
    assert.equal(state.active.chainId, world.chain.chainId)
    // Finishing the same chain again (a duplicate enqueue) must not open another session.
    world.engine.aftercare.enqueue(world.local.readChain(world.chain.chainId), world.local, 'again')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(world.calls.filter(call => call.kind === 'create' && call.cwd === aftercareCwd).length, 1)
    assert.equal(world.calls.filter(call => call.kind === 'prompt' && typeof call.text === 'string' && call.text.includes('【任务链结束触发】')).length, 1)
  } finally {
    world.engine.dispose()
  }
})

await checkAsync('aftercare: two finished chains run one at a time; the queued one starts after the first review turn ends', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-aftercare-queue-'))
  const promptFile = join(home, 'prompt.md')
  writeFileSync(promptFile, '队列复盘提示\n')
  const world = fakeWorld({ aftercareEnabled: true, aftercarePromptFile: promptFile, aftercareAgentPreset: 'standard' }, { aftercare: { home, retryMs: 5 } })
  try {
    const first = world.local.readChain(world.chain.chainId)
    world.local.update(first.chainId, record => { record.status = 'done' })
    const second = world.local.create({ objective: 'second chain', cwd: world.chain.cwd, maxHandoffs: 4 })
    world.local.update(second.chainId, record => { record.status = 'done' })
    const controller = world.engine.ctx.get('sessionController')
    const seen = []
    let created = 0
    controller.create = async (request) => {
      const sessionId = `session-aftercare-${++created}`
      seen.push({ kind: 'create', sessionId, request })
      return { sessionId }
    }
    controller.prompt = async (request) => {
      seen.push({ kind: 'prompt', sessionId: request.sessionId, text: request.content[0].text })
      return { accepted: true }
    }
    world.engine.aftercare.enqueue(first, world.local, 'evidence-1')
    await waitFor(() => seen.filter(item => item.kind === 'prompt').length === 1, 'first follow-up should start')
    assert.equal(seen[0].request.cwd, world.chain.cwd, 'empty aftercareCwd uses the finished chain workspace')
    assert.ok(seen[1].text.includes(first.chainId) && !seen[1].text.includes(second.chainId))
    // The second chain finishes while the first review session is still active.
    world.engine.aftercare.enqueue(second, world.local, 'evidence-2')
    world.engine.aftercare.enqueue(second, world.local, 'evidence-2 duplicate')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(seen.filter(item => item.kind === 'create').length, 1, 'the second chain waits while the first review session is active')
    assert.equal(seen.filter(item => item.kind === 'prompt').length, 1)
    world.engine.aftercare.noteEvent({ id: 'session-aftercare-1' }, { type: 'turn/end' })
    await waitFor(() => seen.filter(item => item.kind === 'prompt').length === 2, 'second follow-up should start after turn/end')
    assert.equal(seen.filter(item => item.kind === 'create').length, 2)
    assert.ok(seen[3].text.includes(second.chainId) && seen[3].text.includes('evidence-2'))
    const state = JSON.parse(readFileSync(join(home, 'trigger.json'), 'utf8'))
    assert.deepEqual(state.pending, [])
    assert.equal(state.active.chainId, second.chainId)
    assert.equal(state.triggered[first.chainId].sessionId, 'session-aftercare-1')
    assert.equal(state.triggered[second.chainId].sessionId, 'session-aftercare-2')
    // A second turn on the already released first session must not release the active second one.
    world.engine.aftercare.noteEvent({ id: 'session-aftercare-1' }, { type: 'turn/end' })
    assert.equal(JSON.parse(readFileSync(join(home, 'trigger.json'), 'utf8')).active.chainId, second.chainId)
  } finally {
    world.engine.dispose()
  }
})

await checkAsync('aftercare: a failed session create stays pending, retries, and succeeds; state survives an engine rebuild', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-aftercare-retry-'))
  const promptFile = join(home, 'prompt.md')
  writeFileSync(promptFile, '失败重试提示\n')
  const world = fakeWorld({ aftercareEnabled: true, aftercarePromptFile: promptFile }, { aftercare: { home, retryMs: 10 } })
  const stateFile = join(home, 'trigger.json')
  const controller = world.engine.ctx.get('sessionController')
  let attempts = 0
  controller.create = async () => {
    attempts += 1
    if (attempts < 3) throw new Error('no capacity')
    return { sessionId: 'session-aftercare-ok' }
  }
  const prompts = []
  controller.prompt = async (request) => { prompts.push(request.content[0].text); return { accepted: true } }
  world.local.update(world.chain.chainId, record => { record.status = 'done' })
  world.engine.aftercare.enqueue(world.local.readChain(world.chain.chainId), world.local, 'retry evidence')
  await waitFor(() => existsSync(stateFile) && JSON.parse(readFileSync(stateFile, 'utf8')).pending[0]?.attempts === 1, 'first failure should be recorded')
  let state = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(state.pending.length, 1)
  assert.match(state.pending[0].lastError, /no capacity/)
  assert.equal(state.triggered[world.chain.chainId], undefined)
  await waitFor(() => {
    if (!existsSync(stateFile)) return false
    const current = JSON.parse(readFileSync(stateFile, 'utf8'))
    return current.triggered?.[world.chain.chainId]?.sessionId === 'session-aftercare-ok'
  }, 'retry should eventually send the follow-up')
  assert.equal(attempts, 3)
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes('retry evidence'))
  state = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.deepEqual(state.pending, [])

  // A pending entry saved before a reload is picked up by the rebuilt engine's resume().
  world.engine.aftercare.noteEvent({ id: 'session-aftercare-ok' }, { type: 'turn/end' })
  world.engine.dispose()
  const originalCreate = controller.create
  controller.create = async () => { throw new Error('offline during reload') }
  const newChain = world.local.create({ objective: 'pending before reload', cwd: world.chain.cwd, maxHandoffs: 4 })
  world.local.update(newChain.chainId, record => { record.status = 'done' })
  const failing = world.rebuild()
  try {
    failing.aftercare.enqueue(world.local.readChain(newChain.chainId), world.local, 'before reload')
    await waitFor(() => {
      const current = JSON.parse(readFileSync(stateFile, 'utf8'))
      return current.pending.some(item => item.chainId === newChain.chainId && item.attempts === 1)
    }, 'pending should be persisted with its failure')
  } finally {
    failing.dispose()
  }
  controller.create = originalCreate
  const restarted = world.rebuild()
  try {
    restarted.aftercare.resume()
    await waitFor(() => JSON.parse(readFileSync(stateFile, 'utf8')).triggered?.[newChain.chainId] !== undefined, 'resume should deliver the pending follow-up')
    assert.ok(prompts.some(text => text.includes(newChain.chainId) && text.includes('before reload')))
  } finally {
    restarted.dispose()
  }
})

// ---- #120: reported problems, failure limits, finish order, feature size ----

/** Wait until a condition holds (at most a few seconds). */
async function until(condition, ms = 20_000) {
  for (let end = Date.now() + ms; Date.now() < end;) {
    if (condition()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return condition()
}

await checkAsync('#120 1: problems are reported, deduplicated, decided by the head, reported by a human, and listed in views', async () => {
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  const chainId = world.chain.chainId
  const checkpoint = args => world.tool('relay_checkpoint').execute(args, world.head)
  const missing = await checkpoint({ problems: [{ what: 'average off by one', where: 'src/util.js average' }] })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /lacks evidence/)
  const reported = await checkpoint({ problems: [{ what: 'average off by one', where: 'src/util.js average', evidence: 'n=3 returns 1' }] })
  assert.equal(reported.ok, true, JSON.stringify(reported))
  assert.deepEqual(reported.problemsReported, ['P1'])
  assert.deepEqual(reported.openProblems.map(problem => problem.id), ['P1'])
  const again = await checkpoint({ problems: [{ what: 'average off by one', where: 'src/util.js average', evidence: 'same' }] })
  assert.deepEqual(again.problemsReported, ['P1'], 'the same what and where keeps its number')
  assert.equal(world.local.readChain(chainId).problemCounter, 1)
  // The head alone decides, and pointing at a feature that already passes would leave the problem with nobody to fix it.
  const alreadyPassed = await checkpoint({ problemDecisions: [{ id: 'P1', verdict: 'feature', feature: 'F001' }] })
  assert.equal(alreadyPassed.ok, false)
  assert.match(alreadyPassed.message, /passes already/)
  const noReason = await checkpoint({ problemDecisions: [{ id: 'P1', verdict: 'not_real' }] })
  assert.equal(noReason.ok, false)
  assert.match(noReason.message, /needs a reason/)
  const decided = await checkpoint({ problemDecisions: [{ id: 'P1', verdict: 'not_real', reason: 'checked util.js: divides by length, not length - 1' }] })
  assert.equal(decided.ok, true, JSON.stringify(decided))
  assert.deepEqual(decided.problemsDecided, ['P1'])
  assert.equal(world.local.readChain(chainId).problems.P1.status, 'decided')
  assert.match(readFileSync(world.local.paths(chainId).decisions, 'utf8'), /problem P1 .*not real/)
  const twice = await checkpoint({ problemDecisions: [{ id: 'P1', verdict: 'elsewhere', ref: 'issue-9' }] })
  assert.equal(twice.ok, false)
  assert.match(twice.message, /decided already/)
  // A human reports from the pane: only what is wrong is needed; an empty one is refused.
  assert.throws(() => world.remote.reportProblem(chainId, '   '), /say what is wrong/)
  const human = world.remote.reportProblem(chainId, 'the button does nothing')
  assert.equal(human.id, 'P2')
  const detail = world.remote.chainDetail(chainId)
  const p2 = detail.problems.find(problem => problem.id === 'P2')
  assert.equal(p2.role, 'human')
  assert.equal(p2.status, 'open')
  assert.equal(p2.where, '')
  // Deciding a problem as a feature added in the same checkpoint is allowed.
  const asFeature = await checkpoint({
    addFeatures: [{ id: 'F003', title: 'make the button work' }],
    reason: 'reported by a human as a problem',
    problemDecisions: [{ id: 'P2', verdict: 'feature', feature: 'F003' }],
  })
  assert.equal(asFeature.ok, true, JSON.stringify(asFeature))
  assert.deepEqual(asFeature.problemsDecided, ['P2'])
  const reportedIcon = await checkpoint({ problems: [{ what: 'broken icon', where: 'src/icon.js', evidence: '404' }] })
  assert.equal(reportedIcon.ok, true, JSON.stringify(reportedIcon))
  assert.deepEqual(reportedIcon.problemsReported, ['P3'])
  const elsewhere = await checkpoint({ problemDecisions: [{ id: 'P3', verdict: 'elsewhere', ref: 'issue-12' }] })
  assert.equal(elsewhere.ok, true, JSON.stringify(elsewhere))
  assert.deepEqual(elsewhere.problemsDecided, ['P3'])
  assert.equal(world.local.readChain(chainId).problems.P3.ref, 'issue-12')
  assert.equal(world.engine.audit(chainId).filter(record => record.kind === 'problems.reported').length, 3)
  // The cap of open problems; a review is never refused for it.
  const full = { problems: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`P${index + 1}`, { what: `w${index}`, where: `f${index}`, evidence: 'e', status: 'open' }])) }
  assert.match(world.engine.problemsProblem(full, [{ what: 'new', where: 'x', evidence: 'e' }]), /at most 100/)
  assert.equal(world.engine.problemsProblem(full, [{ what: 'new', where: 'x', evidence: 'e' }], { capped: false }), undefined)
})

await checkAsync('#120 1: a finish result lists the open problems; problems reported during review are held and delivered when the chain is back at work', async () => {
  const finishWorld = gateWorld({ independentReview: false })
  await passAll(finishWorld)
  await finishWorld.tool('relay_checkpoint').execute({ problems: [{ what: 'stray bug', where: 'src/a.js fn', evidence: 'seen' }] }, finishWorld.head)
  const finished = await finishWorld.tool('relay_finish').execute({ evidence: 'all done' }, finishWorld.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.deepEqual(finished.openProblems.map(problem => problem.id), ['P1'])
  assert.match(finished.openProblemsNote, /not verified yet/)

  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const chainId = world.chain.chainId
  const reported = world.remote.reportProblem(chainId, 'held bug')
  assert.deepEqual(world.local.readChain(chainId).problemsHeld, [reported.id])
  assert.equal(world.calls.filter(call => call.kind === 'followup' && /<relay_problems>/.test(call.text ?? '')).length, 0, 'the head is not woken while the chain is under review')
  const failed = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'mismatch', findings: 'F001 is not done' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'not yet', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(failed.outcome, 'failed')
  assert.equal(world.status(), 'active')
  await until(() => world.calls.some(call => call.kind === 'followup' && /<relay_problems>/.test(call.text ?? '') && /held bug/.test(call.text ?? '')))
  assert.ok(world.calls.some(call => call.kind === 'followup' && /<relay_problems>/.test(call.text ?? '') && /held bug/.test(call.text ?? '')))
  assert.equal(world.local.readChain(chainId).problemsHeld, undefined)
})

await checkAsync('#120 1: a reviewer reports problems with its review; the acceptance to-do lists the unverified ones', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'fine', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
    problems: [{ what: 'dead code in util', where: 'src/util.js unused', evidence: 'nothing imports it' }],
  }, { agent: world.newAgent })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.problemsReported, ['P1'])
  await finalRunSettled(world)
  assert.equal(world.status(), 'awaiting_acceptance')
  const chainId = world.chain.chainId
  assert.equal(world.local.readChain(chainId).problems.P1.role, 'review')
  const detail = world.remote.chainDetail(chainId)
  const items = waitingItems([world.engine.status().find(item => item.chainId === chainId)], {
    detail: () => detail,
    headGone: () => false,
  })
  const accept = items.find(item => item.kind === 'review')
  assert.ok(accept !== undefined)
  assert.match(accept.text, /还有 1 条发现的问题没核实/)
  assert.match(accept.text, /P1 dead code in util/)
})

await checkAsync('#120 2: failed verify runs add up; at three a feature must be replanned before it is passed or delegated', async () => {
  const world = gateWorld({ independentReview: false })
  const chainId = world.chain.chainId
  world.remote.approveCommands(chainId, [FLAG_CMD])
  world.fail(true)
  const checkpoint = args => world.tool('relay_checkpoint').execute(args, world.head)
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const failed = await checkpoint({ features: [{ id: 'F001', passes: true }] })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'verify_failed')
    assert.match(failed.message, new RegExp(`F001: ${attempt} failed verify run`))
  }
  const attempts = world.local.readChain(chainId).attempts.F001
  assert.equal(attempts.verifies, 3)
  assert.equal(attempts.hold, 'replan')
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature.replan-needed' && record.detail.id === 'F001'))
  assert.ok(world.calls.some(call => call.kind === 'followup' && /<relay_replan>/.test(call.text ?? '') && /F001/.test(call.text ?? '')))
  const fourth = await checkpoint({ features: [{ id: 'F001', passes: true }] })
  assert.equal(fourth.code, 'replan_required')
  const spawn = await world.tool('relay_spawn').execute({ features: ['F001'] }, world.head)
  assert.equal(spawn.code, 'replan_required')
  assert.match(spawn.message, /must be replanned/)
  // The same change as the last replan is refused.
  const replanned = await checkpoint({ replan: [{ id: 'F001', cause: 'fixture was wrong', change: 'fix the fixture first' }] })
  assert.equal(replanned.ok, true, JSON.stringify(replanned))
  assert.deepEqual(replanned.replanned, ['F001'])
  const after = world.local.readChain(chainId).attempts.F001
  assert.deepEqual([after.reviews, after.verifies, after.replans, after.hold], [0, 0, 1, undefined])
  assert.match(readFileSync(world.local.paths(chainId).decisions, 'utf8'), /replan 1 of F001/)
  for (let attempt = 1; attempt <= 3; attempt += 1) await checkpoint({ features: [{ id: 'F001', passes: true }] })
  const same = await checkpoint({ replan: [{ id: 'F001', cause: 'fixture was wrong', change: 'fix the fixture first' }] })
  assert.equal(same.ok, false)
  assert.match(same.message, /same as at its last replan/)
  // Splitting it with addFeatures counts as a replan too.
  const split = await checkpoint({ addFeatures: [{ id: 'F003', title: 'part of F001', splitFrom: 'F001' }], reason: 'split the feature' })
  assert.equal(split.ok, true, JSON.stringify(split))
  assert.deepEqual(split.replanned, ['F001'])
  const splitAttempts = world.local.readChain(chainId).attempts.F001
  assert.equal(splitAttempts.replans, 2)
  assert.equal(splitAttempts.hold, undefined)
  assert.match(readFileSync(world.local.paths(chainId).decisions, 'utf8'), /replan 2 of F001: cause — split the feature; change — split into F003/)
  // A feature delegated with a replan carries why it failed, what changed and the last review.
  world.local.update(chainId, record => { record.attempts = { ...(record.attempts ?? {}), F002: { reviews: 1, verifies: 0, replans: 1, cause: 'fixture had 3 rows', change: 'fix the fixture first', lastReview: 'feature review mismatch: no header' } } })
  const delegation = await world.tool('relay_spawn').execute({ features: ['F002'] }, world.head)
  assert.equal(delegation.ok, true, JSON.stringify(delegation))
  const spawnPrompt = world.calls.filter(call => call.kind === 'prompt').at(-1)?.text ?? ''
  assert.match(spawnPrompt, /replanned \(1\): it failed before because fixture had 3 rows/)
  assert.match(spawnPrompt, /what is different now: fix the fixture first/)
  assert.match(spawnPrompt, /the last review said: feature review mismatch: no header/)
})

await checkAsync('#120 2: after two replans the plugin asks the human with three options; only a human answers or clears it, and the counts start again', async () => {
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  const chainId = world.chain.chainId
  world.local.update(chainId, record => { record.attempts = { F001: { reviews: 2, verifies: 0, replans: 2, last: { kind: 'reviews', cause: 'still wrong', at: new Date().toISOString() } } } })
  world.engine.countFailure(chainId, world.local, 'F001', 'reviews', 'still wrong')
  const chain = world.local.readChain(chainId)
  assert.equal(chain.attempts.F001.hold, 'ask')
  assert.equal(chain.status, 'active', 'the chain goes on beside the question')
  assert.equal(chain.blocker.replanOf, 'F001')
  assert.equal(chain.blocker.options.length, 3)
  assert.equal(chain.blocker.recommend.index, 0)
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature.replan-asked'))
  assert.throws(() => world.engine.checkpoint({ agent: world.oldAgent, blocker: null }), /only a human answers or clears it/)
  const refused = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }] }, world.head)
  assert.equal(refused.code, 'replan_required')
  world.engine.answerBlocker({ chainId, choice: 0 })
  const settled = world.local.readChain(chainId)
  assert.equal(settled.blocker, null)
  assert.deepEqual([settled.attempts.F001.reviews, settled.attempts.F001.verifies, settled.attempts.F001.replans, settled.attempts.F001.hold], [0, 0, 2, undefined])
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature.replan-decided'))
  // What says nothing of the work is not counted: timeouts, held passes, missing modules, preconditions.
  const counted = world.engine.countVerifyFailures(chain, world.local, [
    { id: 'F009', command: 'x', exitCode: null, timedOut: true },
    { id: 'F010', command: 'x', exitCode: 1, blockedBy: ['a.js'] },
    { id: 'F011', command: 'x', exitCode: 1, outputTail: 'Error: Cannot find module foo' },
    { id: 'F012', command: 'x', exitCode: 75 },
  ])
  assert.equal(counted.size, 0)
})

await checkAsync('#120 2: review send-backs count, and the final review send-backs add up with the feature reviews', async () => {
  const world = gateWorld()
  await passAll(world)
  const chainId = world.chain.chainId
  world.local.update(chainId, record => { record.attempts = { F001: { reviews: 2, verifies: 0, replans: 0 } } })
  const opened = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.status, 'reviewing')
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'mismatch', findings: 'F001 is not done' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'not yet', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.outcome, 'failed')
  assert.equal(world.local.readChain(chainId).attempts.F001.reviews, 3)
  assert.equal(world.local.readChain(chainId).attempts.F001.hold, 'replan')
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature.replan-needed' && record.detail.id === 'F001'))
})

await checkAsync('#120 3.1: finish asks the independent review first, runs no command before it, then runs the final commands after the review passed', async () => {
  const world = gateWorld()
  await passAll(world)
  const chainId = world.chain.chainId
  const ran = []
  const real = world.engine.runCommand
  world.engine.runCommand = (command, options) => { ran.push(command); return real(command, options) }
  const opened = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.status, 'reviewing')
  assert.deepEqual(ran, [], 'no final command runs before the review')
  const result = await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'as designed', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  assert.equal(result.outcome, 'passed')
  assert.equal(result.status, 'reviewing')
  assert.equal(result.finalRun, 'started')
  await finalRunSettled(world)
  assert.equal(world.status(), 'awaiting_acceptance')
  assert.ok(ran.includes(FLAG_CMD), 'the final run ran after the review')
  const kinds = world.local.readAudit(chainId, 100).map(record => record.kind)
  assert.ok(kinds.indexOf('review.requested') < kinds.indexOf('review.submitted'))
  assert.ok(kinds.indexOf('review.submitted') < kinds.lastIndexOf('verify.final'))
  assert.ok(kinds.lastIndexOf('verify.final') < kinds.indexOf('chain.awaiting-acceptance'))
})

await checkAsync('#120 3.1: a passed review is not asked again on the same code; code changed after the review starts it over', async () => {
  const world = gitGateWorld()
  await passAll(world)
  world.approveFull()
  writeFileSync(world.flag, 'x')
  const opened = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(opened.status, 'reviewing')
  const createsBefore = world.calls.filter(call => call.kind === 'create').length
  await world.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'as designed', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: world.newAgent })
  await until(() => world.status() === 'active' || world.status() === 'awaiting_acceptance')
  assert.equal(world.status(), 'active', 'the final run after the review failed verifyFull')
  const failed = world.engine.audit(world.chain.chainId).filter(record => record.kind === 'chain.final-failed').at(-1)
  assert.ok(failed !== undefined)
  rmSync(world.flag)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(world.calls.filter(call => call.kind === 'create').length, createsBefore, 'the same code is not reviewed again')
  await until(() => world.status() === 'awaiting_acceptance')
  assert.equal(world.status(), 'awaiting_acceptance')
  // Code changed after the review was asked for: no final run starts, and the chain goes back to work.
  const changed = gitGateWorld()
  await passAll(changed)
  changed.approveFull()
  await changed.tool('relay_finish').execute({ evidence: 'all done' }, changed.head)
  writeFileSync(join(changed.chain.cwd, 'app.js'), 'changed after review\n')
  const ranAfter = []
  const realRun = changed.engine.runCommand
  changed.engine.runCommand = (command, options) => { ranAfter.push(command); return realRun(command, options) }
  const verdict = await changed.tool('relay_review').execute({
    verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/feature.js:1' }, { id: 'F002', verdict: 'match', evidence: 'src/feature.js:1' }],
    summary: 'as designed', requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file',
  }, { agent: changed.newAgent })
  assert.equal(verdict.outcome, 'passed')
  await until(() => changed.status() !== 'reviewing')
  assert.equal(changed.status(), 'active')
  assert.deepEqual(ranAfter, [], 'no command ran on code nobody reviewed')
  const codeChanged = changed.engine.audit(changed.chain.chainId).filter(record => record.kind === 'chain.final-failed').at(-1)
  assert.equal(codeChanged.detail.code, 'code_changed')
  const creates = changed.calls.filter(call => call.kind === 'create').length
  await changed.tool('relay_finish').execute({ evidence: 'again' }, changed.head)
  assert.equal(changed.status(), 'reviewing')
  assert.equal(changed.calls.filter(call => call.kind === 'create').length, creates + 1, 'the changed code is reviewed anew')
})

await checkAsync('#120 3.3: verifyFull is not run when a feature command still failed; the result says it was not run', async () => {
  const world = gitGateWorld({ independentReview: false })
  await passAll(world)
  world.approveFull()
  world.fail(true)
  world.ran.length = 0
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  assert.equal(world.ran.includes(world.full), false, 'verifyFull did not run')
  assert.ok(refused.fullSkipped !== undefined)
  assert.match(refused.fullSkippedNote, /was not run: it runs once every feature command passes/)
  const final = world.local.readAudit(world.chain.chainId, 100).filter(record => record.kind === 'verify.final').at(-1)
  assert.ok(final.detail.fullSkipped !== undefined)
})

await checkAsync('#120 3.3: run outputs a verify command rewrites do not void the passes; other code changes do', async () => {
  const flag = join(mkdtempSync(join(tmpdir(), 'relay-rewrite-flag-')), 'full.flag')
  const full = `node -e "process.exit(require('fs').existsSync('${flag.split('\\').join('/')}') ? 1 : 0)"`
  const rewrite = "node -e \"require('fs').mkdirSync('screens',{recursive:true});require('fs').writeFileSync('screens/shot.png',String(Date.now()))\""
  const world = gateWorld({ independentReview: false }, { verifyFull: full })
  const chainId = world.chain.chainId
  const git = (...args) => execFileSync('git', args, { cwd: world.chain.cwd, stdio: 'pipe', windowsHide: true })
  mkdirSync(join(world.chain.cwd, 'screens'), { recursive: true })
  writeFileSync(join(world.chain.cwd, 'screens', 'shot.png'), 'one')
  git('init', '-q')
  git('add', 'screens/shot.png')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'one')
  world.remote.setVerify(chainId, 'F001', rewrite)
  world.remote.setVerify(chainId, 'F002', rewrite)
  world.remote.approveCommands(chainId, [rewrite, full])
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }, { id: 'F002', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  writeFileSync(flag, 'x')
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  const kept = world.local.readChain(chainId).finalPasses
  assert.ok(kept !== undefined, 'the passes are kept while only run outputs changed')
  assert.ok(kept.rewrote['screens/shot.png'] !== undefined)
  rmSync(flag)
  const ran = []
  const real = world.engine.runCommand
  world.engine.runCommand = (command, options) => { ran.push(command); return real(command, options) }
  const finished = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(finished.ok, true, JSON.stringify(finished))
  assert.equal(ran.includes(rewrite), false, 'the rewritten output does not force its commands to run again')
  const final = world.local.readAudit(chainId, 200).filter(record => record.kind === 'verify.final').at(-1)
  assert.equal(final.detail.runs.find(run => run.command === rewrite).reused, true)
})

await checkAsync('codex-relay #8: a command that stops at a precondition (exit 75) is not judged, not reopened and not counted', async () => {
  const PRE = "node -e \"console.log('build dir missing');process.exit(require('fs').existsSync('pre.flag')?75:0)\""
  const world = gateWorld({ independentReview: false }, { features: [{ id: 'F001', title: 'first', verify: PRE }, { id: 'F002', title: 'second', verify: FLAG_CMD }] })
  const chainId = world.chain.chainId
  world.remote.approveCommands(chainId, [PRE, FLAG_CMD])
  const passed = await world.tool('relay_checkpoint').execute({ features: [{ id: 'F001', passes: true }, { id: 'F002', passes: true }] }, world.head)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  writeFileSync(join(world.chain.cwd, 'pre.flag'), 'x')
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  const blocker = refused.blockers.find(item => item.kind === 'precondition')
  assert.ok(blocker !== undefined, JSON.stringify(refused.blockers))
  assert.match(blocker.message, /not judged: their verify command stopped at a precondition \(exit 75\)/)
  assert.match(blocker.message, /build dir missing \(F001\)/)
  assert.equal(world.feature('F001').passes, true, 'not reopened')
  assert.equal(world.local.readChain(chainId).attempts?.F001?.verifies ?? 0, 0, 'no failure counted')
  assert.ok(world.engine.audit(chainId).some(record => record.kind === 'feature.precondition' && record.detail.id === 'F001'))
})

await checkAsync('#120 4.2: a feature with 9+ acceptance items is refused unless keepWhole says why', async () => {
  const world = gateWorld({ independentReview: false })
  const big = Array.from({ length: 9 }, (_, index) => `observable result ${index + 1}`)
  const refused = await world.tool('relay_checkpoint').execute({ addFeatures: [{ id: 'F010', title: 'big', acceptance: big }], reason: 'found' }, world.head)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'feature_too_large')
  assert.match(refused.message, /too large for one working session: F010 \(9 acceptance items\)/)
  assert.deepEqual(refused.features, [{ id: 'F010', items: 9 }])
  const kept = await world.tool('relay_checkpoint').execute({ addFeatures: [{ id: 'F010', title: 'big', acceptance: big, keepWhole: 'one protocol handshake needs all nine checks at once' }], reason: 'found' }, world.head)
  assert.equal(kept.ok, true, JSON.stringify(kept))
  assert.equal(world.feature('F010').keepWhole, 'one protocol handshake needs all nine checks at once')
  // The list to freeze is refused the same way.
  const unfrozen = fakeWorld({ requireAcceptance: true })
  unfrozen.local.writeFeatures(unfrozen.chain.chainId, {
    version: 1, objective: 'engine objective',
    features: [{ id: 'F001', title: 'big', verify: 'npm test', acceptance: big }],
  })
  const freeze = unfrozen.engine.checkpoint({ agent: unfrozen.oldAgent, features: [{ id: 'F001', notes: 'x' }] })
  assert.equal(freeze.ok, false)
  assert.equal(freeze.code, 'feature_too_large')
})

await check('#120 5.3: relay_status gives finished chains one line after the open ones, with its chainId the full state', () => {
  const registered = new Map()
  const chain = (chainId, status) => ({ chainId, title: chainId, objective: 'o', cwd: '/w', status, mode: 'relay', featuresTotal: 3, featuresDone: 3, currentSessionId: 's', currentRole: 'worker', sessions: 1, handoffCount: 0, maxHandoffs: 32, blocker: null, updatedAt: 'now', sessionsDetail: [], head: { goal: null } })
  const chains = [...Array.from({ length: 9 }, (_, index) => chain(`done-${index}`, 'done')), chain('open', 'active')]
  registerTools({ tools: { register: definition => registered.set(definition.name, definition) } }, { status: () => chains })
  const read = args => registered.get('relay_status').execute(args, { agent: { session: { header: {} } } })
  const all = read({})
  assert.deepEqual(all.chains.map(item => item.chainId), ['open'], 'finished chains do not crowd out an open one')
  assert.equal(all.finished.length, 8)
  assert.deepEqual(all.finished[0], { chainId: 'done-0', title: 'done-0', status: 'done', progress: '3/3', cwd: '/w', updatedAt: 'now' })
  assert.equal(all.total, 10)
  assert.equal(read({ chainId: 'done-0' }).chains[0].sessions, 1)
})

await checkAsync('#120 5.7: a queued delegation with a feature that reached the failure limit meanwhile goes back to the head; the next one opens', async () => {
  const world = spawnWorld()
  world.engine.featureReviewRetryMs = 5
  let full = 'the limit 2 (maxConcurrentSessions)'
  world.engine.ctx.get('sessionController').capacityRefusal = () => full
  await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  await world.engine.spawn({ agent: world.parent, features: ['F003'] })
  const queue = () => world.local.readChain(world.chain.chainId).delegationQueue?.map(entry => entry.features)
  world.local.update(world.chain.chainId, (record) => { record.attempts = { F002: { reviews: 0, verifies: 3, replans: 0, hold: 'replan' } } })
  for (let i = 0; i < 300 && queue()?.length !== 1; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(queue(), [['F003']], 'the other one still waits for its place')
  full = null
  for (let i = 0; i < 300 && queue() !== undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(queue(), undefined)
  const features = world.local.readFeatures(world.chain.chainId).features
  assert.equal(features.find(feature => feature.id === 'F002').assignedSessionId ?? null, null, 'no worker for it')
  assert.ok(features.find(feature => feature.id === 'F003').assignedSessionId)
  const told = world.calls.filter(call => call.kind === 'followup' && call.text.includes('<relay_delegation_not_opened>'))
  assert.equal(told.length, 1)
  assert.match(told[0].text, /the delegation of F002 .*3 verify runs in a row and must be replanned before it is passed or delegated again/)
})

// ---------- 0.2.141 - 0.2.144 (Claude 上游) 的 DSH 版回归 ----------

/** git in a test workspace. */
const rgit = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' })

/** A workspace for the review-context checks: real git, real files, a fake session controller answering reviews. */
function reviewWorld({ config = {}, features, inFolder = false, engineOptions = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'review-context-idx-'))
  const cwd = join(mkdtempSync(join(tmpdir(), 'review-context-ws-')), ...(inFolder ? ['app'] : []))
  if (inFolder) {
    mkdirSync(cwd)
    rgit(dirname(cwd), 'init', '-q')
  }
  writeFileSync(join(cwd, 'wait.cjs'), "console.log('waiting for the database'); setTimeout(() => {}, Number(process.argv[2]))\n")
  writeFileSync(join(cwd, 'shared.js'), 'shared\n')
  for (const dir of ['a', 'b', 'c']) {
    mkdirSync(join(cwd, dir))
    writeFileSync(join(cwd, dir, 'x.js'), `${dir}\n`)
  }
  writeFileSync(join(cwd, '.gitignore'), '.relay/\n')
  if (!inFolder) rgit(cwd, 'init', '-q')
  rgit(cwd, 'config', 'core.autocrlf', 'false')
  rgit(cwd, 'add', '.')
  rgit(cwd, 'commit', '-q', '-m', 'base')
  const told = []
  const head = {
    id: 'head-1',
    session: { id: 'head-1', header: { cwd } },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) { told.push(message?.content?.[0]?.text ?? String(message)) },
    inject(message) { told.push(message?.content?.[0]?.text ?? String(message)) },
  }
  const agents = new Map([[head.id, head]])
  const prompts = []
  let nextReview = 0
  let answer = null
  const services = {
    agents: { get: id => agents.get(id) },
    tokenMeter: { contextPressure: () => ({ pressureTokens: 100, contextWindow: 1000 }), measure: () => ({ totalTokens: 100 }) },
    sessions: { flush: async () => true },
    sessionController: {
      async create() { return { sessionId: `rev-${nextReview++}` } },
      async prompt({ sessionId, content }) {
        prompts.push(content[0].text)
        if (answer !== null) setTimeout(answer, 0, sessionId)
      },
      retire() {},
    },
  }
  const ctx = { logger: { warn: () => {} }, get: name => services[name] }
  const seals = new SealStore(home)
  const engine = new RelayEngine(ctx, resolveConfig({
    pluginVerify: true, independentReview: true, featureReview: true, cooldownMs: 0,
    requireCommandApproval: false, requireStrongEvidence: false, finishMinFreeGiB: 0, requireHumanFinish: true, maxConcurrentSessions: 16, ...config,
  }), {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals, ...engineOptions,
  })
  const { chainId } = engine.start({ agent: head, objective: 'objective', cwd })
  const store = engine.findChain(chainId).store
  engine.attach(store)
  store.update(chainId, (record) => { record.status = 'active' })
  store.writeFeatures(chainId, {
    version: 1, objective: 'objective', features: features ?? [
      { id: 'F1', title: 'one', acceptance: ['a'], verify: 'node -v', files: ['a/'], passes: true },
      { id: 'F2', title: 'two', acceptance: ['b'], verify: 'node -v', files: ['b/'], passes: true },
      { id: 'F3', title: 'three', acceptance: ['c'], verify: 'node -v', files: ['c/'], dependsOn: ['F1'], passes: true },
    ],
  })
  engine.fingerprints.set(chainId, store.readFeatures(chainId).features.map(entry => ({ id: entry.id, title: entry.title })))
  const submit = (sessionId, verdicts, extra = {}) => engine.submitReview({ agent: { session: { id: sessionId, header: { cwd } } }, verdicts, summary: 'read it', ...extra })
  return {
    home, cwd, engine, chainId, store, told, prompts, submit, ctx, seals,
    chain: () => store.readChain(chainId),
    /** Open a feature review and answer it; return its prompt. */
    review: async (id, verdict = {}) => {
      answer = sessionId => submit(sessionId, [{ id, verdict: 'match', evidence: `${{ F1: 'a', F2: 'b', F3: 'c' }[id]}/x.js:1`, setup: { data: 'real', peer: 'real' }, ...verdict }])
      store.patchFeatures(chainId, [{ id, passes: true }])
      await engine.runFeatureReview(chainId, id)
      answer = null
      return prompts.at(-1)
    },
    commit: (path, text) => {
      writeFileSync(join(cwd, path), text)
      rgit(cwd, 'add', path)
      rgit(cwd, 'commit', '-q', '-m', path)
    },
    carried: async () => [...(await engine.carriedReviews(store.readChain(chainId), store, store.readFeatures(chainId))).keys()],
    audit: kind => engine.audit(chainId, 500).filter(record => !kind || record.kind === kind),
  }
}

await checkAsync('#121 M1: a review of a feature sent back before is told why and what changed since; a match in between ends that', async () => {
  const w = reviewWorld()
  assert.doesNotMatch(await w.review('F1', { verdict: 'mismatch', evidence: undefined, findings: 'a/x.js:1 takes a blank name' }), /Earlier reviews/)
  w.commit('a/x.js', 'fixed\n')
  w.commit('a/notes.md', 'notes\n')
  const second = await w.review('F1', { verdict: 'missing', evidence: undefined, findings: 'a/x.js:1 has no error text' })
  assert.match(second, /Earlier reviews sent this feature back, newest first[^\n]*\n {2}- \S+ feature review, mismatch: a\/x\.js:1 takes a blank name\nChanged since the newest of them opened: a\/x\.js\.\n/)
  assert.match(second, /say in your summary, one by one, whether it is fixed/)
  w.commit('a/x.js', 'fixed again\n')
  const third = await w.review('F1')
  assert.match(third, /missing: a\/x\.js:1 has no error text\n {2}- \S+ feature review, mismatch: a\/x\.js:1 takes a blank name\n/, 'newest first')
  w.commit('a/x.js', 'later work\n')
  assert.doesNotMatch(await w.review('F1'), /Earlier reviews/, 'a match since')
  assert.doesNotMatch(await w.review('F2'), /Earlier reviews/, 'another feature')
  w.engine.dispose()
})

await checkAsync('#121 M1: what the final review found wrong reaches the next feature review of that feature too', async () => {
  const w = reviewWorld()
  await w.review('F1')
  w.store.update(w.chainId, (record) => { record.status = 'reviewing'; record.review = { round: 1 } })
  assert.equal((await w.engine.startReview(w.chainId)).started, true)
  w.submit(w.chain().review.sessionId, [{ id: 'F1', verdict: 'mismatch', findings: 'a/x.js:1 breaks the export of F2' }, { id: 'F2', verdict: 'match', evidence: 'b/x.js:1' }, { id: 'F3', verdict: 'match', evidence: 'c/x.js:1' }], { requirementsCheck: 'SPEC.md requirements checked one by one: each maps to a feature and its file' })
  w.commit('a/x.js', 'fixed\n')
  assert.match(await w.review('F1'), /- \S+ final review, mismatch: a\/x\.js:1 breaks the export of F2\nChanged since the newest of them opened: a\/x\.js\.\n/)
  w.engine.dispose()
})

await checkAsync('#121 M1: a review against partial coverage a human accepted: upheld counts for the next review, overruled leaves nothing', async () => {
  const w = reviewWorld()
  const accepted = id => w.store.patchFeatures(w.chainId, [{ id, coverage: 'partial', acceptedBy: 'human' }])
  const wrong = (id, findings) => w.review(id, { verdict: 'mismatch', evidence: undefined, findings })
  accepted('F2')
  await wrong('F2', 'b/x.js:1 drops the last row')
  assert.equal(w.audit('feature-review.disputed').length, 1)
  w.engine.decideReviewDispute({ chainId: w.chainId, featureId: 'F2', reopen: true })
  w.commit('b/x.js', 'fixed\n')
  assert.match(await w.review('F2'), /- \S+ feature review \(a human agreed with it\), mismatch: b\/x\.js:1 drops the last row\nChanged since the newest of them opened: b\/x\.js\.\n/)
  await wrong('F3', 'c/x.js:1 is slow')
  w.commit('c/x.js', 'fixed\n')
  accepted('F3')
  await wrong('F3', 'c/x.js:1 is still slow')
  w.engine.decideReviewDispute({ chainId: w.chainId, featureId: 'F3', reopen: false })
  w.commit('c/x.js', 'more\n')
  assert.doesNotMatch(await w.review('F3'), /Earlier reviews/)
  w.engine.dispose()
})

await checkAsync('#121 M1: what was not committed as a review opened is no change once committed as it was, only once it differs', async () => {
  const w = reviewWorld()
  writeFileSync(join(w.cwd, 'shared.js'), 'not committed\n')
  writeFileSync(join(w.cwd, 'scratch.js'), 'never committed\n')
  const sent = { verdict: 'mismatch', evidence: undefined, findings: 'a/x.js:1 is wrong' }
  await w.review('F2')
  await w.review('F1', sent)
  assert.deepEqual(await w.carried(), ['F2'])
  w.commit('shared.js', 'not committed\n')
  assert.deepEqual(await w.carried(), ['F2'], 'the same code, committed')
  w.commit('a/x.js', 'fixed\n')
  assert.match(await w.review('F1'), /Changed since the newest of them opened: a\/x\.js\.\n/)
  w.commit('shared.js', 'shared\n')
  assert.deepEqual(await w.carried(), [], 'the reviewer read it as it was before')
  w.commit('shared.js', 'not committed\n')
  assert.deepEqual(await w.carried(), ['F1', 'F2'])
  writeFileSync(join(w.cwd, 'scratch.js'), 'changed\n')
  assert.deepEqual(await w.carried(), [], 'DSH keeps its whole-workspace code check too')
  w.engine.dispose()
})

await checkAsync('#121 M1: code of the repository outside the workspace counts too, committed or not', async () => {
  const w = reviewWorld({ inFolder: true })
  await w.review('F1')
  assert.deepEqual(await w.carried(), ['F1'])
  writeFileSync(join(dirname(w.cwd), 'lib.js'), 'shared by two apps\n')
  assert.deepEqual(await w.carried(), [])
  rgit(dirname(w.cwd), 'add', 'lib.js')
  rgit(dirname(w.cwd), 'commit', '-q', '-m', 'lib')
  assert.deepEqual(await w.carried(), [])
  w.engine.dispose()
})

check('#121 M1: a text file a build or an install reads is code; notes and logs are not', () => {
  assert.deepEqual(['requirements.txt', 'api/requirements-dev.txt', 'CMakeLists.txt', 'src/a.js'].map(isDeliveredCode), [true, true, true, true])
  assert.deepEqual(['notes.txt', 'README.md', 'out.log'].map(isDeliveredCode), [false, false, false])
})

await checkAsync('#121 M1: standsOnChanged flags shared files and dependencies, not another feature\'s own file', async () => {
  const w = reviewWorld()
  for (const id of ['F1', 'F2', 'F3']) await w.review(id)
  const document = w.store.readFeatures(w.chainId)
  const sessions = w.chain().sessions.filter(session => typeof session.reviewHead === 'string')
  assert.equal(sessions.length, 3, 'each review recorded the commit it opened on')
  const reviewed = id => {
    const session = w.chain().sessions.find(entry => entry.featureReview === id)
    return { feature: document.features.find(entry => entry.id === id), head: session.reviewHead, loose: session.reviewLoose }
  }
  assert.deepEqual([...(await w.engine.standsOnChanged(w.chain(), w.store, document, [reviewed('F1'), reviewed('F2'), reviewed('F3')]))], [])
  w.commit('a/x.js', 'changed\n')
  assert.deepEqual([...(await w.engine.standsOnChanged(w.chain(), w.store, document, [reviewed('F1'), reviewed('F2'), reviewed('F3')]))], ['F3'], 'F3 depends on F1; F1 and F2 are decided by their own files')
  w.commit('shared.js', 'changed\n')
  assert.deepEqual([...(await w.engine.standsOnChanged(w.chain(), w.store, document, [reviewed('F1'), reviewed('F2'), reviewed('F3')]))], ['F1', 'F2', 'F3'])
  // Reviews an older version opened say no commit: own files alone decide.
  assert.deepEqual([...(await w.engine.standsOnChanged(w.chain(), w.store, document, [{ feature: reviewed('F2').feature }]))], [])
  w.engine.dispose()
})

await checkAsync('#121 M1: the trial run before the work stops at its own limit, says so, and proves nothing; a real run keeps the full limit', async () => {
  const slow = 'node wait.cjs 30000'
  const w = reviewWorld({ features: [{ id: 'F1', title: 'one', acceptance: ['a'], verify: slow, files: ['a/'] }] })
  w.engine.trialLimitMs = 2000
  const began = Date.now()
  await w.engine.baselineVerify(w.chainId, [slow], { trial: true })
  assert.ok(Date.now() - began < 25_000)
  const [run] = w.audit('verify.baseline')
  assert.deepEqual([run.detail.timedOut, run.detail.inconclusive, run.detail.limitSeconds], [true, true, 2])
  assert.equal(w.chain().greenBeforeWork, undefined)
  const notice = w.told.find(text => text.includes('<relay_verify_trial_timed_out>'))
  assert.match(notice, /after 2 s[\s\S]*- F1: node wait\.cjs 30000 \(last output: waiting for the database\)[\s\S]*the real run has 900 s/)
  const real = (await w.engine.runCommands(w.chain(), ['node wait.cjs 3000'])).get('node wait.cjs 3000')
  assert.deepEqual([real.exitCode, real.timedOut], [0, false])
  w.engine.dispose()
})

await checkAsync('#121 M1: the trial runs a human\'s approval starts give way too: a session\'s own run waits for one command, not for all', async () => {
  const [first, second] = ['node wait.cjs 1', 'node wait.cjs 2']
  const w = reviewWorld({ features: [{ id: 'F1', title: 'one', acceptance: ['a'], verify: first, files: ['a/'] }, { id: 'F2', title: 'two', acceptance: ['b'], verify: second, files: ['b/'] }] })
  const order = []
  const run = w.engine.runCommands.bind(w.engine)
  w.engine.runCommands = async (chain, commands, ...rest) => { order.push(commands[0]); return run(chain, commands, ...rest) }
  const tried = w.engine.baselineVerify(w.chainId, [first, second])
  await w.engine.runSerialized(w.chainId, async () => { order.push('session') })
  await tried
  assert.deepEqual(order, [first, 'session', second])
  assert.deepEqual(Object.keys(w.chain().greenBeforeWork), ['F1', 'F2'])
  w.engine.dispose()
})

await checkAsync('#121 M1: a chain\'s audit says the plugin version and settings it runs on, only when either changed', async () => {
  const w = reviewWorld({ engineOptions: { runsAs: { plugin: '1.0.0' } } })
  const contexts = () => w.audit('chain.context').map(record => record.detail)
  assert.equal(w.audit()[0].kind, 'chain.started', 'the log still opens with the start')
  assert.equal(w.audit()[1].kind, 'chain.context')
  const [noted] = contexts()
  assert.equal(noted.plugin, '1.0.0')
  assert.equal(noted.settings.verifyTimeoutSeconds, 900)
  for (const name of Object.keys(noted.settings)) assert.doesNotMatch(name, /^(notify|feishu)/, `${name} is where notices go and stays out`)
  w.engine.record(w.store, w.chainId, { kind: 'progress.note' })
  assert.equal(contexts().length, 1, 'only when it changes')
  w.engine.config = resolveConfig({ ...w.engine.config, verifyTimeoutSeconds: 1200 })
  w.engine.record(w.store, w.chainId, { kind: 'progress.note' })
  w.engine.record(w.store, w.chainId, { kind: 'progress.note' })
  assert.deepEqual(contexts().map(detail => detail.settings.verifyTimeoutSeconds), [900, 1200])
  assert.deepEqual(w.audit().slice(-3).map(record => record.kind), ['chain.context', 'progress.note', 'progress.note'], 'before the first event it holds for')
  // A restart alone is no change.
  const again = new RelayEngine(w.ctx, resolveConfig({ ...w.engine.config }), {
    chainIndex: new ChainIndex(w.home), trashIndex: new ChainTrashIndex(w.home), fingerprints: new ChainFingerprints(w.home), seals: w.seals, runsAs: { plugin: '1.0.0' },
  })
  const store2 = ChainStore.forCwd(w.cwd)
  again.attach(store2)
  again.record(store2, w.chainId, { kind: 'progress.note' })
  assert.equal(again.audit(w.chainId, 500).filter(record => record.kind === 'chain.context').length, 2, 'a restart alone is no change')
  again.dispose()
  const next = new RelayEngine(w.ctx, resolveConfig({ ...w.engine.config }), {
    chainIndex: new ChainIndex(w.home), trashIndex: new ChainTrashIndex(w.home), fingerprints: new ChainFingerprints(w.home), seals: w.seals, runsAs: { plugin: '1.0.1' },
  })
  next.attach(store2)
  next.record(store2, w.chainId, { kind: 'progress.note' })
  assert.deepEqual(next.audit(w.chainId, 500).filter(record => record.kind === 'chain.context').map(record => record.detail.plugin), ['1.0.0', '1.0.0', '1.0.1'])
  next.dispose()
  w.engine.dispose()
})

await checkAsync('#121 M1: a session\'s model is noted once and again when it changes; a name that is none, and a session of no chain, are not', async () => {
  const w = reviewWorld({ engineOptions: { runsAs: { plugin: '1.0.0' } } })
  const noted = () => w.audit('session.model').map(record => record.detail)
  w.engine.noteModel('head-1', undefined)
  w.engine.noteModel('head-1', 'two words\n')
  w.engine.noteModel('relay-of-no-chain', 'model-a')
  assert.deepEqual(noted(), [])
  w.engine.noteModel('head-1', 'model-a')
  w.engine.noteModel('head-1', 'model-a')
  assert.deepEqual(noted(), [{ sessionId: 'head-1', role: 'head', model: 'model-a' }])
  w.engine.noteModel('head-1', 'model-b[1m]', { effort: 'high' })
  assert.deepEqual(noted().at(-1), { sessionId: 'head-1', role: 'head', model: 'model-b[1m]', effort: 'high' })
  const beforeEffort = w.audit('session.model').length
  w.engine.noteModel('head-1', 'model-b[1m]', { effort: 'low' })
  assert.equal(w.audit('session.model').length, beforeEffort + 1, 'a reasoning-effort-only change is noted too')
  assert.equal(noted().at(-1).effort, 'low')
  w.store.update(w.chainId, (record) => { record.status = 'done' })
  w.engine.noteModel('head-1', 'model-c')
  assert.deepEqual(noted().map(detail => detail.model), ['model-a', 'model-b[1m]', 'model-b[1m]'], 'a finished chain gets no more')
  const second = w.engine.start({ agent: w.ctx.get('agents')?.get('head-1') ?? { id: 'head-1', session: { id: 'head-1', header: { cwd: w.cwd } } }, objective: 'next', cwd: w.cwd })
  w.store.update(second.chainId, (record) => { record.status = 'active' })
  w.engine.noteModel('head-1', 'model-a')
  assert.ok(w.engine.audit(second.chainId, 200).filter(record => record.kind === 'session.model').some(record => record.detail.model === 'model-a'))
  w.engine.dispose()
})

check('#121 M2: only what stops the chain until a person acts is waiting on them', () => {
  const at = (clock, kind, detail, actor = 'head') => ({ at: `2026-12-10T${clock}:00.000Z`, kind, actor, detail })
  const end = Date.parse('2026-12-10T20:00:00.000Z')
  const hours = waits => waits.map(wait => [(wait.to - wait.from) / 3_600_000, wait.why])
  assert.deepEqual(hours(humanWaits([
    at('01:00', 'blocker.set', { kind: 'code', action: 'mine to fix' }),
    at('02:00', 'feature.passed', { id: 'F1', coverage: 'partial' }),
    at('03:00', 'blocker.set', { kind: 'decision', action: 'which one' }),
    at('04:00', 'blocker.set', { kind: 'external', action: 'log in' }, 'worker'),
    at('05:00', 'blocker.cleared', { kind: 'decision', action: 'which one' }, 'host'),
    at('07:00', 'blocker.cleared', undefined, 'host'),
    at('08:00', 'chain.paused', { reason: 'later' }),
    at('08:30', 'chain.resumed'),
    at('09:00', 'review.submitted', { outcome: 'failed' }),
    at('10:00', 'review.submitted', { outcome: 'passed' }),
    at('14:00', 'chain.finished', {}, 'human'),
    at('19:00', 'blocker.set', { kind: 'decision', action: 'still open' }),
  ], end)), [[2, 'which one'], [3, 'log in'], [0.5, 'later'], [4, 'acceptance'], [1, 'still open']])
  assert.deepEqual(hours(humanWaits([
    at('01:00', 'blocker.set', { kind: 'decision', action: 'a' }), at('02:00', 'blocker.set', { kind: 'code', action: 'b' }), at('09:00', 'blocker.cleared', { kind: 'code', action: 'b' }),
  ], Date.parse('2026-12-10T10:00:00.000Z'))), [[1, 'a']], 'a new blocker of the same session takes the place of its last')
})

check('#121 M2: cross-chain report compares versions from chain.context, counts defects, and names oddities with their record time', () => {
  const at = (clock, kind, detail, actor = 'head') => ({ at: `2026-12-10T${clock}:00.000Z`, kind, actor, detail })
  const chain = (chainId, ...audit) => ({ chainId, audit })
  const run = (clock, exitCode, more) => at(clock, 'verify.ran', { runs: [{ command: 'npm test', exitCode, head: 'x', ...more }] })
  const versions = (...audit) => relayReport({ chains: [chain('c', ...audit)] }).chains[0].versions
  assert.deepEqual(versions(at('02:00', 'chain.started'), at('04:00', 'chain.finished', {})), ['未知'], 'a chain with no chain.context has an unknown version')
  assert.deepEqual(versions(at('02:00', 'chain.started'), at('02:00', 'chain.context', { plugin: '0.2.12' }), at('04:00', 'chain.finished', {})), ['0.2.12'])
  assert.deepEqual(versions(at('02:00', 'chain.started'), at('03:00', 'chain.context', { plugin: '0.2.12' }), at('04:00', 'chain.finished', {})), ['未知', '0.2.12'], 'before the first chain.context the version is unknown')
  assert.deepEqual(relayReport({ chains: [chain('c', ...[])] }).chains, [])
  const chains = [chain('c',
    at('01:00', 'chain.started'), at('01:05', 'chain.context', { plugin: '0.2.9' }), at('01:10', 'feature-review.started', { id: 'F1' }), at('01:20', 'feature-review.failed', { id: 'F1' }),
    run('01:30', 1), run('01:40', 0, { reused: true }),
    at('03:10', 'chain.context', { plugin: '0.2.11' }),
    at('04:00', 'feature-review.started', { id: 'F1' }), run('04:10', 0), at('05:00', 'chain.finished', {}), at('06:00', 'defect.reported', { id: 'D1', what: 'x' }, 'pane'))]
  const { compared } = relayReport({ chains, split: '0.2.10' })
  assert.equal(compared.since, '2026-12-10T03:10:00.000Z')
  const pick = ({ reviews, sentBack, verifyRuns, verifyFailed, defects }) => [reviews, sentBack, verifyRuns, verifyFailed, defects]
  assert.deepEqual([pick(compared.before), pick(compared.after)], [[1, 1, 1, 1, 0], [1, 0, 1, 0, 1]])
  assert.throws(() => relayReport({ chains, split: '0.3.0' }), /neither 0\.3\.0 nor a later version/)
  const failed = clock => at(clock, 'verify.ran', { runs: [{ command: 'npm test', exitCode: 1, head: 'x' }] })
  const { odd } = relayReport({ chains: [chain('c', at('00:10', 'chain.started'),
    at('01:00', 'feature-review.failed', { id: 'F1' }), at('02:00', 'feature-review.failed', { id: 'F1' }), at('03:00', 'feature.reopened', { id: 'F1', by: 'review' }),
    at('03:10', 'feature-review.failed', { id: 'F2' }), failed('04:00'), failed('04:10'), failed('04:20'),
    ...['F3', 'F4', 'F5'].map(id => at('05:00', 'feature.regressed', { id })),
    at('06:00', 'review.submitted', { outcome: 'passed' }), at('12:00', 'chain.finished', {}, 'human'))] })
  assert.deepEqual(odd.map(item => [item.at.slice(11, 16), item.what]), [
    ['06:00', '停着等人 6.0 小时：验收'], ['01:00', 'F1 被评审打回 3 次'], ['04:00', '同一提交上（没提交的改动不算）同一条命令失败 3 次：npm test'], ['05:00', '收尾复验一次重开 3 项：F3、F4、F5'],
  ])
  const text = reportText(relayReport({ chains, split: '0.2.10' }), '0.2.10')
  assert.match(text, /评审打回 50%（1\/2）/)
  assert.match(text, /评审打回：100%（1\/1） → 0%（0\/1）/)
  assert.match(text, /差别不足以下结论/)
})

await checkAsync('#121 M2: the report command reads chain audit logs of a DSH home (no relayd.log)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-report-dsh-'))
  mkdirSync(join(home, 'audit'))
  const at = (clock, kind, detail) => ({ at: `2026-12-10T${clock}:00.000Z`, kind, actor: 'head', ...(detail === undefined ? {} : { detail }) })
  writeFileSync(join(home, 'audit', 'chain-0a1b2c3d.jsonl'), [
    at('02:00', 'chain.started'), at('02:00', 'chain.context', { plugin: '0.2.11' }),
    at('02:30', 'feature-review.started', { id: 'F1' }), at('02:40', 'feature-review.failed', { id: 'F1' }), at('05:00', 'chain.finished', {}),
  ].map(record => JSON.stringify(record)).join('\n'))
  assert.equal(readChains(home).length, 1)
  const out = execFileSync(process.execPath, [join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'relay-report.mjs'), '--home', home, '--split', '0.2.11'], { encoding: 'utf8' })
  assert.match(out, /^1 条链/)
  assert.match(out, /0a1b2c3d .*版本 0\.2\.11/)
  assert.match(out, /评审打回 100%（1\/1）/)
  assert.match(out, /评审打回：没有数据 → 100%（1\/1）/)
  assert.match(out, /差别不足以下结论/)
})

await checkAsync('#121 M3: defects found after acceptance are recorded apart, deduplicated, with their feature; failed chains take none', async () => {
  const world = gateWorld({ independentReview: false })
  await passAll(world)
  const chainId = world.chain.chainId
  world.local.update(chainId, (record) => { record.status = 'done' })
  const before = world.calls.length
  const report = what => world.engine.reportHumanProblem({ chainId, what })
  assert.deepEqual(report('F002：the list loses its order'), { chainId, id: 'D1', feature: 'F002' })
  assert.deepEqual(report('F002 the list loses its order'), { chainId, id: 'D1', feature: 'F002' }, 'the same one again')
  assert.deepEqual(report('F9 is no feature here'), { chainId, id: 'D2' })
  assert.throws(() => report('F002 '), /say what is wrong/)
  assert.deepEqual(world.engine.audit(chainId, 500).filter(record => record.kind === 'defect.reported').map(entry => [entry.actor, entry.detail]), [
    ['pane', { id: 'D1', what: 'the list loses its order', feature: 'F002' }],
    ['pane', { id: 'D2', what: 'F9 is no feature here' }],
  ])
  assert.deepEqual(world.engine.detail(chainId).defects.map(({ id, feature, what }) => [id, feature, what]), [['D1', 'F002', 'the list loses its order'], ['D2', undefined, 'F9 is no feature here']])
  assert.equal(world.local.readChain(chainId).problems, undefined)
  assert.equal(world.calls.length, before, 'nobody is told')
  world.local.update(chainId, (record) => { record.status = 'done' })
  assert.equal(world.remote.reportProblem(chainId, 'F001: late defect').id, 'D3')
  world.local.update(chainId, (record) => { record.status = 'failed' })
  assert.throws(() => report('too late'), /is failed; there is nobody left to verify a problem/)
  world.engine.dispose()
})

check('#121 M3: the panel offers the defect form on a finished chain and lists recorded defects (hooks-render covers rendering)', () => {
  const world = gateWorld({ independentReview: false })
  world.local.update(world.chain.chainId, (record) => { record.status = 'done' })
  const reported = world.remote.reportProblem(world.chain.chainId, 'F001：button does nothing')
  assert.equal(reported.id, 'D1')
  assert.equal(world.remote.chainDetail(world.chain.chainId).defects[0].what, 'button does nothing')
  world.engine.dispose()
})

await checkAsync('#121 M1: the final run shows what failed as soon as it failed, to the human and not to the sessions', async () => {
  const world = gateWorld({ independentReview: false })
  // Both features already pass (recorded directly): only the final run of relay_finish is exercised here.
  world.local.patchFeatures(world.chain.chainId, ['F001', 'F002'].map(id => ({
    id, passes: true, evidence: 'verified before', verification: { command: FLAG_CMD, exitCode: 0, at: new Date().toISOString() },
  })))
  // Approve the command (the recording baseline runs nothing: both features already pass).
  world.remote.approveCommands(world.chain.chainId, [FLAG_CMD])
  await world.engine.verifyIdle(world.chain.chainId)
  const shown = []
  const progress = world.engine.finishProgress
  const set = progress.set.bind(progress)
  progress.set = (id, step) => { shown.push(step?.failed?.map(item => `${item.features.join()}:${item.exitCode}`) ?? []); return set(id, step) }
  // The commands' results come from a stub: what is checked here is what the final run shows while it goes on.
  const realRun = world.engine.runCommands.bind(world.engine)
  world.engine.runCommands = async (chain, commands, cwd, onRun, reuse) => {
    const runs = new Map()
    for (const command of commands) {
      onRun?.({ done: runs.size, total: commands.length, command })
      const failed = { command, exitCode: 1, signal: null, timedOut: false, durationMs: 1, at: new Date().toISOString(), head: null, outputTail: 'failed' }
      reuse?.onDone?.(command, failed)
      runs.set(command, failed)
    }
    return runs
  }
  const refused = await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(refused.code, 'verify_failed', JSON.stringify(refused))
  assert.ok(shown.some(step => step.includes('F001,F002:1')), JSON.stringify(shown))
  progress.set = set
  world.engine.runCommands = realRun
  assert.equal(world.engine.finishProgress.size, 0)
  // relay_status never carries what failed so far to a session.
  world.engine.finishingChains.add(world.chain.chainId)
  world.engine.finishProgress.set(world.chain.chainId, { done: 7, total: 86, command: 'pnpm -w lint', failed: [{ features: ['F001'], exitCode: 1 }] })
  world.engine.statusCache = null
  assert.deepEqual(world.engine.status().find(item => item.chainId === world.chain.chainId).finishProgress.failed, [{ features: ['F001'], exitCode: 1 }])
  const statusTool = world.tool('relay_status').execute({ chainId: world.chain.chainId }, { agent: world.oldAgent })
  const statusText = JSON.stringify(await statusTool)
  assert.doesNotMatch(statusText, /"failed":\[/, 'the session-facing status leaves out what failed so far')
  assert.match(statusText, /"done":7/)
  world.engine.finishingChains.delete(world.chain.chainId)
  world.engine.finishProgress.delete(world.chain.chainId)
  world.engine.dispose()
})

check('0.2.143: several proposed commands of a chain are one card, whole or cut where Feishu would refuse it; one alone is as before', () => {
  const look = detailOf => ({
    detail: () => detailOf,
    headGone: () => false,
    resumeOf: () => undefined,
    canSay: () => false,
  })
  const propose = (...verifyProposals) => waitingItems([{ chainId: 'chain-a', status: 'active', verifyProposalsPending: verifyProposals.length }], look({ verifyProposals }))
  const f1 = { id: 'F1', label: 'F1', command: 'node a.mjs', previous: 'node a0.mjs', drops: ['lint'], passes: true }
  const full = { id: '@full', label: 'verifyFull', command: 'npm test', previous: '', drops: [] }
  const [alone] = propose(f1)
  assert.deepEqual([alone.key.replace(/[0-9a-f]{8}$/, '*'), alone.kind, alone.action.type], ['verify-proposal:chain-a:F1:*', 'verify-proposal', 'verify-proposal'])
  const list = propose(f1, full)
  assert.equal(list.length, 1)
  const [item] = list
  assert.equal(item.kind, 'verify-proposal')
  assert.equal(item.text, '2 条验证命令变更等你批准\n\nF1 想把验证命令改成：\nnode a.mjs\n原来：node a0.mjs\n注意：这是替换不是追加，新命令里没有原来的 lint\n它已经通过，批准后要按新命令重新验\n\nverifyFull 想把验证命令改成：\nnpm test')
  assert.deepEqual(item.action, { type: 'verify-proposals', items: [{ id: 'F1', label: 'F1', command: 'node a.mjs' }, { id: '@full', label: 'verifyFull', command: 'npm test' }], more: 0 })
  assert.deepEqual(buttonsOf(item).map(button => [button.act, button.label]), [['approve-all', '全部批准（2 条）'], ['deny-some', '拒绝（填编号）']])
  assert.notEqual(propose(f1, { ...full, command: 'npm run all' })[0].key, item.key, 'a changed command is a changed list')
  const many = Array.from({ length: 14 }, (_, n) => ({ id: 'P' + n, label: 'P' + n, command: 'node ' + n + '.mjs', previous: 'true' })), [long] = propose(...many)
  assert.equal(long.action.items.length, 10)
  assert.match(long.text, /^14 条[^]*P9 想把[^]*……另有 4 条/)
  assert.doesNotMatch(long.text, /P10 想把/)
  assert.equal(buttonsOf(long)[0].label, '批准列出的 10 条')
  assert.notEqual(propose(...many.slice(0, 13), { ...many[13], command: 'other' })[0].key, long.key, 'one behind the cut changed too')
  const [heavy] = propose(...many.slice(0, 6).map(entry => ({ ...entry, command: '验'.repeat(1500), previous: '证'.repeat(1500) })))
  assert.deepEqual([heavy.action.items.length, heavy.action.more], [2, 4])
  assert.ok(Buffer.byteLength(JSON.stringify(itemCard(heavy, '接力 · 一条任务', 'h1'))) < 30000)
  const [huge] = propose({ ...f1, command: 'x'.repeat(9000) }, full)
  assert.equal(huge.action.items.length, 1, 'never an empty card')
  const { items } = item.action
  assert.deepEqual(pickProposals(' f1, verifyfull、F1 ', items), items)
  assert.deepEqual(pickProposals('@full', items), [items[1]])
  for (const text of ['', undefined, 'F1 F9', '都不要']) assert.equal(pickProposals(text, items), null, String(text))
  assert.deepEqual(buttonsOf(alone).map(button => button.act), ['approve', 'deny'])
})

await checkAsync('0.2.143: the cards an older version sent one per proposed command: the list takes one over, the others are settled', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-proposals-'))
  writeFileSync(join(home, 'notified.json'), JSON.stringify({
    'verify-proposal:chain-a:F1:11111111': { messageId: 'm1' }, 'verify-proposal:chain-a:F2:22222222': { messageId: 'm2' }, 'verify-proposal:chain-b:F1:33333333': { messageId: 'm3' },
  }))
  const replaced = []
  const gone = []
  const watch = createInboxWatch({
    home,
    scan: () => [{ key: 'verify-proposal:chain-a:44444444', kind: 'verify-proposal', chainId: 'chain-a' }],
    onNew: async () => assert.fail('not a new card'),
    onReplace: async (item, kept) => { replaced.push([item.key, kept.messageId]); return { messageId: kept.messageId } },
    onGone: (key, kept) => gone.push(kept.messageId),
    warn: text => assert.fail(text),
  })
  watch.run()
  for (let i = 0; i < 300 && !(replaced.length === 1 && gone.length === 2); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual([replaced, gone.sort()], [[['verify-proposal:chain-a:44444444', 'm1']], ['m2', 'm3']])
})

await checkAsync('0.2.143: cards approve all with one press, deny only the ids typed, and refuse a changed list as a whole', async () => {
  const item = { chainId: 'chain-a', action: { type: 'verify-proposals', items: [{ id: 'F1', label: 'F1', command: 'node a.mjs' }, { id: 'F2', label: 'F2', command: 'node b.mjs' }, { id: '@full', label: 'verifyFull', command: 'npm test' }], more: 0 } }
  const calls = []
  const remote = {
    approveVerifyProposals: async (...args) => { calls.push(['approveAll', ...args]); return { chainId: 'chain-a', approved: ['F1', 'F2', '@full'] } },
    decideVerifyProposal: async (...args) => { calls.push(['decide', ...args]); return { approved: false } },
  }
  assert.equal(await actOnCard(remote, item, 'approve-all', { by: 'ou_a' }), '已批准 3 条：F1、F2、verifyFull')
  assert.deepEqual(calls[0], ['approveAll', 'chain-a', [{ id: 'F1', seen: 'node a.mjs' }, { id: 'F2', seen: 'node b.mjs' }, { id: '@full', seen: 'npm test' }]])
  calls.length = 0
  await assert.rejects(() => actOnCard(remote, item, 'deny-some', { reason: 'F2 F9' }), /要写卡片上列出的编号/)
  assert.deepEqual(calls, [])
  assert.equal(await actOnCard(remote, item, 'deny-some', { reason: 'F2' }), '已拒绝 F2，其余的另发一张卡')
  assert.deepEqual(calls, [['decide', 'chain-a', 'F2', false, 'node b.mjs']])
  calls.length = 0
  assert.equal(await actOnCard(remote, item, 'deny-some', { reason: 'f1 @FULL' }), '已拒绝 F1、verifyFull，其余的另发一张卡')
  assert.deepEqual(calls.map(call => call[2]), ['F1', '@full'])
})

await checkAsync('0.2.143 (codex-relay #8): approving every proposed command at once: one that changed since it was shown, or is gone, refuses them all', async () => {
  const world = gateWorld()
  const propose = (id, command) => world.local.update(world.chainId ?? world.chain.chainId, (record) => { record.verifyProposals = { ...record.verifyProposals, [id]: { command, by: 'x', at: new Date().toISOString() } } })
  const chainId = world.chain.chainId
  propose('F001', 'node a2.mjs')
  propose('F002', 'node b2.mjs')
  const verify = () => world.local.readFeatures(chainId).features.map(entry => entry.verify)
  for (const second of [{ id: 'F002', seen: 'node old.mjs' }, { id: 'F003', seen: 'node c2.mjs' }]) {
    assert.throws(() => world.remote.approveVerifyProposals(chainId, [{ id: 'F001', seen: 'node a2.mjs' }, second]), new RegExp(second.id + ' changed since they were shown; nothing was approved'))
  }
  assert.throws(() => world.remote.approveVerifyProposals(chainId, []), /items must list/)
  assert.deepEqual(verify(), [FLAG_CMD, FLAG_CMD], 'nothing approved when one is stale')
  assert.deepEqual(world.remote.approveVerifyProposals(chainId, [{ id: 'F001', seen: 'node a2.mjs' }, { id: 'F002', seen: 'node b2.mjs' }]).approved, ['F001', 'F002'])
  assert.deepEqual(verify(), ['node a2.mjs', 'node b2.mjs'])
  world.engine.dispose()
})

await checkAsync('0.2.144: a place taken between the check and the opening is a wait: the delegation stays in line and opens later, and the audit names no failure', async () => {
  const world = spawnWorld()
  world.engine.featureReviewRetryMs = 5
  const controller = world.engine.ctx.get('sessionController')
  const create = controller.create
  let refusals = 0
  controller.create = async (args) => {
    if (refusals < 3) { refusals += 1; throw new Error('the background sessions are 2, the limit 2 (maxConcurrentSessions)') }
    return await create.call(controller, args)
  }
  const first = await world.engine.spawn({ agent: world.parent, features: ['F002'] })
  assert.deepEqual([first.queued, refusals], [true, 1])
  for (let i = 0; i < 300 && world.local.readChain(world.chain.chainId).delegationQueue !== undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refusals, 3, 'refused again while it waited')
  const kinds = world.engine.audit(world.chain.chainId, 100).map(record => record.kind)
  assert.deepEqual(['delegation.queued', 'delegation.created', 'delegation.dequeued', 'delegation.failed'].map(kind => kinds.filter(item => item === kind).length), [1, 1, 1, 0])
})

check('0.2.146 #123: user journeys and dependency helpers; a server module named admin is not a page', () => {
  for (const file of ['apps/mobile/', 'apps/admin', 'src/views/Appeal.vue', 'web/index.html', 'packages/web/src/x.ts', '.\\apps\\mobile\\src\\api.ts', 'src/pages/']) assert.equal(changesPages({ files: [file] }), true, file)
  for (const file of ['apps/server/src/modules/admin/', 'docs/design/screens/', 'apps/mobile/test/post.test.ts', 'packages/api-client/', 'lib/client.js', 'apps/e2e/seller.spec.ts']) assert.equal(changesPages({ files: [file] }), false, file)
  const page = { id: 'F1', title: 'page', files: ['apps/mobile/pages/post.vue'] }
  const api = { id: 'F2', title: 'api', files: ['apps/server/src/modules/admin/post.js'] }
  const journey = { id: 'F3', title: 'journey', journey: 'new seller', files: ['apps/e2e/seller.js'], dependsOn: ['F1', 'F2'] }
  assert.deepEqual(unwalkedPages([page, api]), ['F1'])
  assert.deepEqual(unwalkedPages([page, api, journey]), [])
  assert.deepEqual(unwalkedPages([page, { ...journey, dependsOn: ['F2'] }]), ['F1'])
  assert.deepEqual(unwalkedPages([{ ...page, noJourney: 'a wording fix' }]), [])
  assert.deepEqual(unwalkedPages([{ ...page, noJourney: ' ' }]), ['F1'])
  assert.deepEqual(dependencyProblems([{ id: 'F1', dependsOn: ['F2'] }, { id: 'F2', dependsOn: ['F1'] }]).length, 1)
  assert.match(dependencyProblems([{ id: 'F1', dependsOn: ['F2'] }, { id: 'F2', dependsOn: ['F1'] }])[0], /F1.*F2|F2.*F1/)
  assert.match(dependencyProblems([{ id: 'F1', dependsOn: ['F9'] }])[0], /F1 depends on F9, which is not in the list/)
  assert.deepEqual(dependencyProblems([{ id: 'F1' }, { id: 'F2', dependsOn: ['F1'] }]), [])
  const never = neverMet([{ id: 'F1', dependsOn: ['F9'] }, { id: 'F2', dependsOn: ['F1'] }])
  assert.equal(never('F1', 'F9'), true)
  assert.equal(never('F2', 'F1'), false)
  assert.match(setupProblem(undefined, {}), /needs setup/)
  assert.equal(setupProblem({ data: 'real', peer: 'real' }, {}), null)
  assert.match(setupProblem({ data: 'seeded', peer: 'real' }, {}), /setup\.note/)
  assert.match(setupProblem({ data: 'seeded', peer: 'real', note: 'seeded' }, { journey: 'new seller' }), /not walked/)
  assert.equal(setupProblem({ data: 'seeded', peer: 'real', note: 'seeded' }, {}), null)
  assert.equal(stoodIn({ data: 'seeded', peer: 'real' }), true)
  assert.equal(stoodIn({ data: 'real', peer: 'mocked' }), true)
  assert.equal(stoodIn({ data: 'real', peer: 'real' }), false)
})

check('0.2.146 #123 / 0.2.147 #124: a list with unwalked pages or impossible dependencies is not frozen; a valid one is', () => {
  const gates = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
  const page = { id: 'F001', title: 'page', acceptance: ['a'], verify: 'node -v', files: ['src/pages/post.vue'] }
  const api = { id: 'F002', title: 'api', acceptance: ['b'], verify: 'node -v', files: ['apps/server/src/modules/admin/post.js'] }
  const journey = { id: 'F003', title: 'new seller posts', journey: 'new seller', acceptance: ['c'], verify: 'node -v', files: ['apps/e2e/seller.js'], dependsOn: ['F001', 'F002'] }
  const w = fakeWorld(gates)
  w.local.writeFeatures(w.chain.chainId, { version: 1, objective: 'o', features: [page, api] })
  const refused = w.engine.checkpoint({ agent: w.oldAgent, features: [{ id: 'F002', notes: 'list ready' }] })
  assert.equal(refused.code, 'journeys_missing', JSON.stringify(refused))
  assert.deepEqual(refused.features, ['F001'])
  assert.equal(w.engine.fingerprints.get(w.chain.chainId), undefined, 'nothing frozen')
  assert.notEqual(w.engine.checkpoint({ agent: w.oldAgent, note: 'still planning' }).ok, false)
  assert.equal(w.engine.fingerprints.get(w.chain.chainId), undefined)
  w.local.writeFeatures(w.chain.chainId, { version: 1, objective: 'o', features: [page, api, journey] })
  assert.notEqual(w.engine.checkpoint({ agent: w.oldAgent, features: [{ id: 'F002', notes: 'ready' }] }).ok, false, 'a journey walking the pages lets the list freeze')
  assert.notEqual(w.engine.fingerprints.get(w.chain.chainId), undefined)
  // A frozen list is not looked at again: a page appended later cannot join a sealed journey.
  const appended = w.engine.checkpoint({ agent: w.oldAgent, reason: 'found later', addFeatures: [{ id: 'F004', title: 'settings page', acceptance: ['d'], verify: 'node -v', files: ['src/pages/settings.vue'] }] })
  assert.notEqual(appended.ok, false, JSON.stringify(appended))

  const bad = fakeWorld(gates)
  bad.local.writeFeatures(bad.chain.chainId, { version: 1, objective: 'o', features: [{ id: 'F001', title: 'a', acceptance: ['a'], verify: 'node -v', dependsOn: ['F002'] }, { id: 'F002', title: 'b', acceptance: ['b'], verify: 'node -v', dependsOn: ['F001'] }] })
  const cycle = bad.engine.checkpoint({ agent: bad.oldAgent, features: [{ id: 'F001', notes: 'x' }] })
  assert.equal(cycle.code, 'dependencies_invalid', JSON.stringify(cycle))
  assert.match(cycle.message, /F001 -> F002 -> F001|F002 -> F001 -> F002/)
  assert.equal(bad.engine.fingerprints.get(bad.chain.chainId), undefined)

  const missing = fakeWorld(gates)
  missing.local.writeFeatures(missing.chain.chainId, { version: 1, objective: 'o', features: [{ id: 'F001', title: 'a', acceptance: ['a'], verify: 'node -v', dependsOn: ['F09'] }] })
  const gap = missing.engine.checkpoint({ agent: missing.oldAgent, features: [{ id: 'F001', notes: 'x' }] })
  assert.equal(gap.code, 'dependencies_invalid')
  assert.match(gap.message, /F001 depends on F09, which is not in the list/)
  // An append that would bring an impossible dependency writes nothing; one that supplies the missing id goes through.
  const frozen = fakeWorld(gates)
  frozen.local.writeFeatures(frozen.chain.chainId, { version: 1, objective: 'o', features: [{ id: 'F001', title: 'a', acceptance: ['a'], verify: 'node -v' }, { id: 'F002', title: 'b', acceptance: ['b'], verify: 'node -v', dependsOn: ['F09'] }] })
  frozen.engine.checkpoint({ agent: frozen.oldAgent, features: [{ id: 'F001', notes: 'x' }] })
  const addBad = frozen.engine.checkpoint({ agent: frozen.oldAgent, reason: 'found later', addFeatures: [{ id: 'F003', title: 'c', acceptance: ['c'], verify: 'node -v', dependsOn: ['F08'] }] })
  assert.equal(addBad.code, 'dependencies_invalid', JSON.stringify(addBad))
  assert.equal(frozen.local.readFeatures(frozen.chain.chainId).features.some(feature => feature.id === 'F003'), false, 'nothing appended')
  assert.notEqual(frozen.engine.checkpoint({ agent: frozen.oldAgent, reason: 'it was missing', addFeatures: [{ id: 'F09', title: 'missing one', acceptance: ['d'], verify: 'node -v' }] }).ok, false)
})

check('0.2.146 #123 / 0.2.147 #124: three acceptance and review rules reach the prompts; a new field names its writer and reader', () => {
  for (const prompt of [renderInitializerPrompt({ truthDir: '/t', objective: 'o' }), renderClusterPlanningPrompt({ truthDir: '/t', objective: 'o', maxSessions: 3 })]) {
    assert.match(prompt, /"journey"/)
    assert.match(prompt, /"noJourney"/)
    assert.match(prompt, /screenshot/)
    assert.match(prompt, /who writes it and who reads it/)
  }
  assert.match(renderClusterPlanningPrompt({ truthDir: '/t', objective: 'o', maxSessions: 3 }), /a journey goes in no group/)
  assert.match(renderFeatureReviewPrompt({ chain: { chainId: 'c', objective: 'o' }, truthDir: '/t', feature: { id: 'F1', title: 'page', acceptance: ['a'], files: ['a/'] }, baseCommit: null, sources: undefined, rulings: [] }), /A match also answers setup/)
  assert.match(renderReviewPrompt({ chain: { chainId: 'c', objective: 'o' }, truthDir: '/t', round: 1, features: [{ id: 'F1', title: 'page', acceptance: ['a'], journey: 'new seller', dependsOn: [] }], carried: [], parts: [], unreviewed: [], evidence: '', guardFiles: [], sources: undefined, excludedSources: [], mappingGaps: undefined }), /writer and a reader/)
})

await checkAsync('0.2.146 #123: a feature review records what the tests stood on; a journey is told what was only seeded or mocked', async () => {
  const w = reviewWorld({ features: [
    { id: 'F1', title: 'one', acceptance: ['a'], verify: 'node -v', files: ['a/'], passes: true },
    { id: 'F2', title: 'two', acceptance: ['b'], verify: 'node -v', files: ['b/'], passes: true },
    { id: 'F3', title: 'new buyer walks', journey: 'new buyer', acceptance: ['c'], verify: 'node -v', files: ['c/'], dependsOn: ['F1', 'F2'], passes: true },
  ] })
  assert.match(await w.review('F1', { setup: { data: 'seeded', peer: 'real', note: 'seeded data' } }), /A match also answers setup/)
  const passed = w.audit('feature-review.passed').find(record => record.detail.id === 'F1')
  assert.deepEqual(passed?.detail.setup, { data: 'seeded', peer: 'real', note: 'seeded data' })
  assert.equal(w.engine.standIns(w.chain(), w.store).some(item => item.id === 'F1' && item.setup.data === 'seeded'), true)
  const journeyPrompt = await w.review('F3')
  assert.match(journeyPrompt, /Proven only on a stand-in until now/)
  assert.match(journeyPrompt, /F1 \(seeded data\).*seeded data/)
})

await checkAsync('0.2.147 #124 1.3 (DSH native): a reviewer turn ending without a verdict is nudged once, then the review stops', async () => {
  const world = gateWorld()
  await passAll(world)
  await world.tool('relay_finish').execute({ evidence: 'all done' }, world.head)
  assert.equal(world.status(), 'reviewing')
  const followups = []
  world.newAgent.followup = message => followups.push(message?.content?.[0]?.text ?? String(message))
  assert.equal(world.engine.reviewerTurnEnded('session-new', { kind: 'completed' }), true)
  assert.equal(world.status(), 'reviewing', 'the chain still waits for the verdict')
  assert.equal(followups.filter(text => text.includes('<relay_review_due>')).length, 1)
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'review.nudged'))
  const asked = world.local.readChain(world.chain.chainId).sessions.find(session => session.sessionId === 'session-new')
  assert.equal(typeof asked.verdictAskedAt, 'string')
  assert.equal(world.engine.reviewerTurnEnded('session-new', { kind: 'completed' }), true)
  assert.equal(world.status(), 'paused')
  assert.equal(world.local.readChain(world.chain.chainId).pausedBy, 'review-failed')
  assert.match(world.local.readChain(world.chain.chainId).lastError, /ended without a verdict/)
  assert.ok(world.engine.audit(world.chain.chainId).some(record => record.kind === 'review.failed'))
})

check('0.2.147 #124 5.1 / 5.9: to-do cards say whether a review judged the code as it is; planning-chain blockers are shown', () => {
  const look = { detail: () => null, headGone: () => false }
  const card = chain => waitingItems([{ chainId: 'chain-1', ...chain }], look).find(item => item.kind === 'review')?.text ?? ''
  assert.match(card({ status: 'awaiting_acceptance', review: { outcome: 'passed', submittedAt: 'x', counts: { match: 3 } } }), /^评审结束，等你验收/)
  const spent = card({ status: 'awaiting_acceptance', review: { outcome: 'failed', submittedAt: 'x', failedRounds: 3, limitReached: true, summary: 'F2 is not met.', counts: { match: 1, mismatch: 2, missing: 1 } } })
  assert.match(spent, /^评审打回了 3 轮，到了上限，不再评审；最后一轮之后改的代码没有评审过，等你验收/)
  assert.match(spent, /最后一轮：2 项不对、1 项没做/)
  assert.match(spent, /最后一轮的结论：F2 is not met\./)
  assert.doesNotMatch(spent, /评审结束/)
  assert.match(card({ status: 'awaiting_acceptance', review: { round: 0, failedRounds: 0, skipped: 'disabled', outcome: null } }), /^这次交付没有经过独立评审（设置里关着），等你验收/)
  assert.match(card({ status: 'awaiting_acceptance', review: { round: 1, failedRounds: 0, skipped: 'unavailable', outcome: null } }), /^这次交付没有经过独立评审（评审会话没能打开），等你验收/)
  assert.equal(card({ status: 'paused', pausedBy: 'review-failed', lastError: null }), '评审没能启动，或者没交结论就停了')
  const planning = waitingItems([{ chainId: 'c1', status: 'planning', blocker: { kind: 'decision', who: 'model', action: 'decide the split' } }], look)
  assert.ok(planning.some(item => item.kind === 'blocker'), 'a planning chain cannot launch past its blocker')
  const active = waitingItems([{ chainId: 'c2', status: 'active', blocker: { kind: 'decision', who: 'model', action: 'decide later' } }], look)
  assert.equal(active.some(item => item.kind === 'blocker'), false, 'a head-owned blocker while running asks nothing of the person')
})

check('0.2.147 #124 5.4: a press drawn for a blocker that changed since is refused', () => {
  const world = gateWorld()
  const chainId = world.chain.chainId
  world.engine.recordBlocker(world.local, chainId, { kind: 'decision', who: 'human', action: 'answer A' })
  const seen = JSON.stringify(['decision', 'answer A', null, null])
  world.engine.recordBlocker(world.local, chainId, { kind: 'decision', who: 'human', action: 'answer B' })
  assert.throws(() => world.remote.clearBlocker(chainId, '', undefined, seen), /变了/)
  const current = JSON.stringify(['decision', 'answer B', null, null])
  world.remote.clearBlocker(chainId, 'done', undefined, current)
  assert.equal(world.local.readChain(chainId).blocker ?? null, null)
})

check('0.2.147 #124 5.5 / 5.6: waiting for sign-off starts when the delivery is there; reused verify results are not runs', () => {
  const at = (clock, kind, detail, actor = 'head-1') => ({ at: `2026-12-23T${clock}:00.000Z`, kind, actor, detail })
  const end = Date.parse('2026-12-23T20:00:00.000Z')
  const hours = audit => humanWaits(audit, end).map(wait => [(wait.to - wait.from) / 3_600_000, wait.why])
  assert.deepEqual(hours([
    at('01:05', 'review.submitted', { round: 1, outcome: 'passed' }), at('02:00', 'verify.final', { runs: [{ exitCode: 1 }] }), at('02:00', 'chain.final-failed', { reopened: ['F1'] }),
    at('08:01', 'review.started', { round: 2 }), at('08:05', 'review.submitted', { round: 2, outcome: 'passed' }), at('09:00', 'verify.final', { runs: [{ exitCode: 0 }] }),
    at('09:00', 'chain.awaiting-acceptance', { review: 'passed' }), at('09:30', 'chain.finished', {}, 'human'),
  ]), [[0.5, 'acceptance']])
  assert.deepEqual(hours([
    at('01:00', 'review.submitted', { round: 3, outcome: 'failed' }), at('02:00', 'chain.awaiting-acceptance', { limitReached: true, failedRounds: 3 }), at('07:00', 'chain.finished', {}, 'human'),
  ]), [[5, 'acceptance']])
  assert.deepEqual(hours([
    at('00:10', 'chain.started', {}), at('01:00', 'blocker.set', { kind: 'decision', action: 'A' }), at('01:30', 'blocker.set', { kind: 'external', action: 'log in' }, 'worker-1'),
    at('01:50', 'handoff.completed', { from: 'head-1', to: 'head-2' }, 'system'), at('02:00', 'blocker.set', { kind: 'decision', action: 'A reworded' }, 'head-2'),
    at('03:00', 'blocker.cleared', { kind: 'decision', action: 'A reworded' }, 'host'), at('04:00', 'blocker.set', { kind: 'external', action: 'the cost limit' }, 'system'),
    at('05:00', 'blocker.set', { kind: 'code', action: 'mine' }, 'head-2'), at('06:00', 'blocker.cleared', { kind: 'external', action: 'log in' }, 'host'),
  ]), [[1, 'A'], [4.5, 'log in'], [1, 'A reworded'], [1, 'the cost limit']])
  const run = more => ({ command: 'npm test', exitCode: 0, durationMs: 60_000, ...more })
  const { verify } = chainMetrics({ audit: [at('01:00', 'verify.ran', { runs: [run()] }), at('02:00', 'verify.final', { runs: [run({ reused: true }), run({ exitCode: 1 })] })], sessions: new Map() })
  assert.deepEqual(verify, { runs: 2, failed: 1, seconds: 120 })
})

await checkAsync('0.2.147 #124 2.6: groups that wait for each other through a feature of no group are not a plan', async () => {
  const w = clusterWorld()
  w.local.writeFeatures(w.chain.chainId, { version: 1, objective: 'o', features: [
    { id: 'F1', title: 'a', files: ['a/'], dependsOn: ['F2'] },
    { id: 'F2', title: 'b', dependsOn: ['F3'] },
    { id: 'F3', title: 'c', files: ['b/'] },
  ] })
  const issues = w.engine.clusterGroupIssues(w.local.readFeatures(w.chain.chainId), [{ title: 'g', features: ['F1', 'F3'], isolation: 'worktree', reason: 'x' }])
  assert.ok(issues.some(issue => issue.code === 'dependency-cycle' && /G1 -> F2 -> G1/.test(issue.message)), issues.map(issue => `${issue.code}: ${issue.message}`).join('\n'))
  const fine = w.engine.clusterGroupIssues(w.local.readFeatures(w.chain.chainId), [{ title: 'g', features: ['F1'], isolation: 'worktree', reason: 'x' }, { title: 'h', features: ['F3'], isolation: 'worktree', reason: 'x' }])
  assert.equal(fine.some(issue => issue.code === 'dependency-cycle'), false)
})

await checkAsync('0.2.147 #124 3.3 / 2.3: fingerprints see what a submodule holds; new files a group depends on are uncommitted changes', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-sub-'))
  const source = mkdtempSync(join(tmpdir(), 'relay-sub-origin-'))
  for (const repo of [cwd, source]) {
    rgit(repo, 'init', '-q')
    rgit(repo, 'config', 'core.autocrlf', 'false')
  }
  writeFileSync(join(source, 'lib.js'), 'good\n')
  rgit(source, 'add', 'lib.js')
  rgit(source, 'commit', '-q', '-m', 'sub')
  writeFileSync(join(cwd, '.gitignore'), '.relay/\n')
  writeFileSync(join(cwd, 'base.js'), 'base\n')
  rgit(cwd, 'add', '.gitignore', 'base.js')
  rgit(cwd, 'commit', '-q', '-m', 'base')
  rgit(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.replaceAll('\\', '/'), 'sub')
  rgit(cwd, 'commit', '-q', '-m', 'with a submodule')
  const sub = join(cwd, 'sub')
  const seen = new Map()
  const differs = name => {
    for (const [kind, print] of [['content', contentFingerprint(cwd)], ['code', codeFingerprint(cwd)], ['scoped', scopedFingerprint(cwd, ['sub'])]]) {
      assert.equal(typeof print, 'string', `${kind}: ${name}`)
      const before = seen.get(`${kind}\n${print}`)
      assert.equal(before, undefined, `${kind}: "${name}" reads the same as "${before}"`)
      seen.set(`${kind}\n${print}`, name)
    }
  }
  differs('as committed')
  writeFileSync(join(sub, 'lib.js'), 'changed once\n')
  differs('a change')
  writeFileSync(join(sub, 'new.js'), 'new\n')
  differs('a new file')
  rgit(sub, 'add', 'lib.js', 'new.js')
  rgit(sub, 'commit', '-q', '-m', 'new')
  differs('a commit')
  // The tracked-changes check now counts a new file the group depends on, but not a run output.
  const repo = mkdtempSync(join(tmpdir(), 'relay-tracked-'))
  rgit(repo, 'init', '-q')
  rgit(repo, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, '.gitignore'), '.relay/\n')
  writeFileSync(join(repo, 'base.js'), 'base\n')
  mkdirSync(join(repo, 'a'))
  rgit(repo, 'add', '.gitignore', 'base.js')
  rgit(repo, 'commit', '-q', '-m', 'base')
  writeFileSync(join(repo, 'a', 'new.js'), 'new\n')
  writeFileSync(join(repo, 'a', 'shot.png'), 'png\n')
  const changed = await trackedChanges(repo, join(repo, '.relay'), path => touchesPrefixes(path, ['a/']))
  assert.ok(changed.includes('a/new.js'), changed.join(', '))
  assert.equal(changed.includes('a/shot.png'), false, 'a run output left behind is not something to commit')
  assert.equal(touchesPrefixes('sub', ['sub/lib.js']), true)
  assert.equal(touchesPrefixes('other', ['sub/lib.js']), false)
})

await checkAsync('0.2.147 #124 2.1: commits made in a submodule of a group\'s worktree outlive the worktree', async () => {
  const origin = mkdtempSync(join(tmpdir(), 'relay-wt-origin-'))
  rgit(origin, 'init', '-q')
  writeFileSync(join(origin, 'lib.js'), 'lib\n')
  rgit(origin, 'add', 'lib.js')
  rgit(origin, 'commit', '-q', '-m', 'lib')
  const cwd = mkdtempSync(join(tmpdir(), 'relay-wt-'))
  rgit(cwd, 'init', '-q')
  rgit(cwd, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(cwd, '.gitignore'), '.relay/\n')
  rgit(cwd, 'add', '.gitignore')
  rgit(cwd, 'commit', '-q', '-m', 'base')
  rgit(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin.replaceAll('\\', '/'), 'sub')
  rgit(cwd, 'commit', '-q', '-m', 'with a submodule')
  const wtRoot = mkdtempSync(join(tmpdir(), 'relay-wt-root-'))
  const tree = await createGroupWorktree({ cwd, chainId: 'chain-abcdef0123', groupId: 'G1', worktreeRoot: wtRoot })
  rgit(join(tree.path, 'sub'), '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
  const inner = join(tree.path, 'sub')
  writeFileSync(join(inner, 'work.js'), 'the work\n')
  rgit(inner, 'add', 'work.js')
  rgit(inner, 'commit', '-q', '-m', 'work')
  const made = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: inner, encoding: 'utf8' }).trim()
  rgit(tree.path, 'add', 'sub')
  rgit(tree.path, 'commit', '-q', '-m', 'record the submodule')
  const merged = await mergeGroupBranch({ cwd, branch: tree.branch, message: 'merge G1' })
  assert.equal(merged.merged, true)
  const cleaned = await cleanupGroupWorktree({ cwd, path: tree.path, branch: tree.branch })
  assert.deepEqual(cleaned.submodules, ['sub'])
  const found = execFileSync('git', ['cat-file', '-t', made], { cwd: join(cwd, 'sub'), encoding: 'utf8' }).trim()
  assert.equal(found, 'commit', 'the submodule commit was kept in the workspace copy')
})

rmSync(workspace, { recursive: true, force: true })

console.log(`\n${checks - failures.length}/${checks} checks passed`)
if (failures.length > 0) process.exitCode = 1
