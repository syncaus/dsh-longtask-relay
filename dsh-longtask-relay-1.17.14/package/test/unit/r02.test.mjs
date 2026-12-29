// R02: plan mode read from the session's preset, a path guard over the sealed truth source for every writer, model and
// permission carried from the head, and the worker approval policy tied to the head's approvals. Each case is named
// after the review item it covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { handleApprovalRequest } from '../../lib/head-approval.js'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r02-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const baseConfig = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const planModeOf = (host, agent) => host.ctx.get('agentPresets').serviceFor(agent, 'planMode')
const planOn = (host, agent) => planModeOf(host, agent).get(agent).active === true

/** A host with the plugin and session s1 in its first turn. */
function opened(config = {}) {
  const host = createHost({ plugin, config: { ...baseConfig, ...config } })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  return { host, drive, cwd }
}

// ---- H10: plan mode ----------------------------------------------------------------------------------------------

test('H10: relay_start is refused while the session is in plan mode (the service lives only in the preset)', async (t) => {
  const { host, drive } = opened()
  t.after(() => host.dispose())
  planModeOf(host, drive.agent).set(drive.agent, true)
  const refused = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.message, /plan mode is active/)
  assert.equal(host.engine.locate(drive.agent.session), undefined, 'no chain was started')
  planModeOf(host, drive.agent).set(drive.agent, false)
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
})

test('H10: a cluster planning session is switched into plan mode, and nothing launches until the plan is approved', async (t) => {
  const { host, drive } = opened()
  t.after(() => host.dispose())
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing', mode: 'cluster' })
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(planOn(host, drive.agent), true, 'the planning session is in plan mode')
  const { chain, store } = host.engine.findChain(started.chainId)
  assert.equal(host.engine.detail(started.chainId).head.planMode, true, 'the panel shows the head in plan mode')
  const proposed = await host.callTool('s1', 'relay_propose', { groups: [{ title: 'g', features: ['F001'], isolation: 'shared', reason: 'one group' }] })
  assert.equal(proposed.ok, false, JSON.stringify(proposed))
  assert.match(proposed.message, /plan is not approved yet/)
  const issues = host.engine.launchIssues({ ...chain, launchPlan: { groups: [{ title: 'g', features: ['F001'], isolation: 'shared' }] } }, store, [])
  assert.ok(issues.some(issue => issue.code === 'plan-pending'), JSON.stringify(issues))
  // The person approves the plan (exit_plan_mode): the proposal is no longer refused for plan mode.
  planModeOf(host, drive.agent).set(drive.agent, false)
  const after = await host.callTool('s1', 'relay_propose', { groups: [{ title: 'g', features: ['F001'], isolation: 'shared', reason: 'one group' }] })
  assert.doesNotMatch(after.message ?? '', /plan is not approved yet/)
})

test('H10: plan mode is carried to the successor through its own preset', async (t) => {
  const { host, drive, cwd } = opened()
  t.after(() => host.dispose())
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chain, store } = host.engine.findChain(started.chainId)
  planModeOf(host, drive.agent).set(drive.agent, true)
  const next = host.open({ id: 's2', cwd })
  host.engine.inheritPlanMode(chain, store, drive.agent, next.agent)
  assert.equal(planOn(host, next.agent), true)
})

test('H10: a feature reviewer is not switched into plan mode', async (t) => {
  const { host, cwd } = opened({ featureReview: true })
  t.after(() => host.dispose())
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  const { store } = host.engine.findChain(started.chainId)
  const chainId = started.chainId
  const doc = store.readFeatures(chainId)
  writeFileSync(join(store.truthDir, chainId, 'features.json'), JSON.stringify({ ...doc, features: [{ id: 'F001', title: 'one', priority: 1, passes: true, evidence: 'ran it', verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' }] }, null, 2))
  store.update(chainId, (record) => { record.status = 'active' })
  let reviewer
    host.engine.startReviewerSession = async ({ register }) => {
      await register('fr1')
      reviewer = host.open({ id: 'fr1', cwd })
      return { sessionId: 'fr1', native: false }
    }
    const running = host.engine.runFeatureReview(chainId, 'F001')
    for (let at = Date.now(); !host.engine.featureReviewWaits.has('fr1') && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(reviewer, 'the feature reviewer opened')
  assert.equal(planOn(host, reviewer.agent), false, 'plan mode would make the reviewer present a plan instead of a verdict')
  host.engine.featureReviewWaits.get('fr1')?.()
  await running
})

// ---- M11: one guard over the truth files, by path -----------------------------------------------------------------

/** A chain started by s1 whose list is written; `freeze` checkpoints it once so the list is frozen. */
async function truthWorld({ freeze = true } = {}) {
  const { host, drive, cwd } = opened()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const { store } = host.engine.findChain(chainId)
  const dir = join(store.truthDir, chainId)
  const doc = store.readFeatures(chainId)
  writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node -e 0', features: [{ id: 'F001', title: 'one', priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' }] }, null, 2))
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nOne feature.\n')
  if (freeze) {
    const frozen = await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
    assert.equal(frozen.ok, true, JSON.stringify(frozen))
    assert.ok(host.engine.fingerprints.get(chainId) !== undefined || host.engine.guard.armed(chainId), 'the list is frozen')
  }
  return { host, drive, cwd, chainId, store, dir }
}
const SEALED = ['features.json', 'PLAN.md', 'SPEC.md']
const PLUGIN_ONLY = ['relay.json', 'REVIEW.md', 'ledger.json', 'audit.jsonl', 'history.md']

test('M11: after the freeze no writer — head, successor, worker, a subagent — writes the sealed or plugin truth files', async (t) => {
  const world = await truthWorld()
  const { host, cwd, chainId, store, dir } = world
  t.after(() => host.dispose())
  // A successor and a worker joining after the guard was set up, and a subagent outside the chain record.
  store.update(chainId, (record) => {
    record.sessions.push({ sessionId: 's2', role: 'head', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
    record.sessions.push({ sessionId: 'w1', role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: 's1' })
  })
  host.engine.statusCache = null
  for (const [id, origin] of [['s2'], ['w1'], ['sub1', 'subagent']]) host.open({ id, cwd, origin })
  for (const writer of ['s1', 's2', 'w1', 'sub1']) {
    for (const file of [...SEALED, ...PLUGIN_ONLY]) {
      for (const [tool, input] of [['write', { file_path: join(dir, file), content: 'x' }], ['edit', { file_path: join(dir, file), old_string: 'a', new_string: 'b' }]]) {
        const got = await host.callTool(writer, tool, input)
        assert.match(got.denied ?? '', /truth_source_protected/, `${writer} ${tool} ${file}: ${JSON.stringify(got)}`)
      }
    }
    const patched = await host.callTool(writer, 'apply_patch', { input: `*** Begin Patch\n*** Update File: .relay/${chainId}/PLAN.md\n@@\n` })
    assert.match(patched.denied ?? '', /truth_source_protected/, `${writer} apply_patch with a relative path`)
    for (const free of [join(dir, 'PROGRESS.md'), join(dir, 'decisions.md'), join(cwd, 'src', 'a.js')]) {
      assert.equal((await host.callTool(writer, 'write', { file_path: free, content: 'x' })).denied, undefined, `${writer} may write ${free}`)
    }
  }
})

test('M11: before the list is frozen the head writes features.json, PLAN.md and SPEC.md, but never the plugin\'s files', async (t) => {
  const { host, dir } = await truthWorld({ freeze: false })
  t.after(() => host.dispose())
  for (const file of SEALED) assert.equal((await host.callTool('s1', 'write', { file_path: join(dir, file), content: '{}' })).denied, undefined, file)
  for (const file of PLUGIN_ONLY) assert.match((await host.callTool('s1', 'write', { file_path: join(dir, file), content: 'x' })).denied ?? '', /truth_source_protected/, file)
})

test('M11: the freeze is judged on its own, not by who writes: a session outside the chain is held the same way', async (t) => {
  const { host, cwd, dir } = await truthWorld({ freeze: false })
  t.after(() => host.dispose())
  host.open({ id: 'other', cwd })
  assert.equal((await host.callTool('other', 'write', { file_path: join(dir, 'features.json'), content: '{}' })).denied, undefined)
  assert.equal((await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
  assert.match((await host.callTool('other', 'write', { file_path: join(dir, 'features.json'), content: '{}' })).denied ?? '', /truth_source_protected/)
})

// ---- M15 / M16: model and permission follow the head -------------------------------------------------------------

/**
 * The Host's permission services over session events, as dsh-sandbox-policy, dsh-user-approval and
 * dsh-permission-presets fold them: the last `sandbox/mode` and `approval/policy` win over the deployment default.
 */
function permissionServices({ sandbox: defaultSandbox = 'workspace-write', approval: defaultApproval = 'ask', omit = [] } = {}) {
  const last = (session, type) => session.events.filter(event => event.type === type).at(-1)?.data
  const PRESETS = { 'read-only': { sandbox: 'read-only', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' }, 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } }
  const sandboxPolicy = { resolve: ({ session }) => ({ mode: last(session, 'sandbox/mode')?.mode ?? defaultSandbox }), overrideOf: session => last(session, 'sandbox/mode')?.mode }
  const approval = { config: { policy: defaultApproval }, overrideOf: session => last(session, 'approval/policy')?.policy, setPolicy: (agent, policy) => { agent.session.append('approval/policy', { policy }) } }
  const knobs = session => ({ sandbox: sandboxPolicy.resolve({ session }).mode, approval: approval.overrideOf(session) ?? defaultApproval })
  const permissionPresets = {
    current: (session) => {
      const now = knobs(session)
      return Object.entries(PRESETS).find(([, spec]) => spec.sandbox === now.sandbox && spec.approval === now.approval)?.[0] ?? 'custom'
    },
    set: (session, name) => {
      const spec = PRESETS[name]
      if (knobs(session).sandbox !== spec.sandbox) session.append('sandbox/mode', { mode: spec.sandbox })
      if (knobs(session).approval !== spec.approval) session.append('approval/policy', { policy: spec.approval })
    },
    resolve: name => PRESETS[name],
  }
  const all = { sandboxPolicy, approval, permissionPresets }
  for (const name of omit) delete all[name]
  return { services: all, knobs }
}

/** A chain whose list is frozen, started by s1 on a host with `services`. */
async function servicedChain(services, config = {}) {
  const host = createHost({ plugin, config: { ...baseConfig, workerApproval: 'inherit', ...config }, services })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const { store } = host.engine.findChain(chainId)
  const doc = store.readFeatures(chainId)
  writeFileSync(join(store.truthDir, chainId, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node -e 0', features: ['F001', 'F002'].map(id => ({ id, title: id, priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' })) }, null, 2))
  writeFileSync(join(store.truthDir, chainId, 'PLAN.md'), '# Plan\n\nTwo features.\n')
  assert.equal((await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
  return { host, drive, cwd, chainId, store }
}
const workerOf = (store, chainId) => store.readChain(chainId).sessions.find(session => session.role === 'worker')?.sessionId
const kindsOf = (host, chainId) => {
  const got = host.engine.audit(chainId, 500)
  return (Array.isArray(got) ? got : got.records ?? []).map(record => record.kind)
}

test('M15: a worker the head delegates to runs on the head\'s model, not the Host default', async (t) => {
  const { host, drive, chainId, store } = await servicedChain({})
  t.after(() => host.dispose())
  drive.agent.model.select({ provider: 'deepseek', model: 'v4-pro', reasoningEffort: 'high' })
  const spawned = await host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  const worker = host.ctx.agents.get(workerOf(store, chainId))
  assert.deepEqual(worker.model.current(), { provider: 'deepseek', model: 'v4-pro', reasoningEffort: 'high' })
  assert.ok(kindsOf(host, chainId).includes('session.model'))
})

test('M15: a reviewer opened as a separate session runs on the head\'s model from its first request', async (t) => {
  const { host, drive, chainId, store, cwd } = await servicedChain({})
  t.after(() => host.dispose())
  drive.agent.model.select({ provider: 'deepseek', model: 'v4-pro' })
  let first
  const opened = await host.engine.startReviewerSession({
    chain: store.readChain(chainId), store, head: drive.agent, cwd, prompt: '<relay_review>review it</relay_review>', requestId: 'r02', label: 'review',
    register: (sessionId) => {
      store.update(chainId, (record) => { record.sessions.push({ sessionId, role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null }) })
      host.engine.members.set(sessionId, { chainId, truthDir: store.truthDir })
      host.engine.statusCache = null
    },
    unregister: () => {},
    shouldPrompt: () => { first = host.ctx.agents.get([...host.stored.keys()].at(-1))?.model.current(); return false },
  })
  assert.ok(opened.sessionId)
  assert.deepEqual(first, { provider: 'deepseek', model: 'v4-pro' })
})

test('M16: a head whose sandbox the person tightened on its own gives a worker no wider sandbox or approval', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, drive, chainId, store } = await servicedChain(services)
  t.after(() => host.dispose())
  // read-only with never matches no preset: the Host shows `custom`.
  drive.agent.session.append('sandbox/mode', { mode: 'read-only' })
  drive.agent.session.append('approval/policy', { policy: 'never' })
  assert.equal(services.permissionPresets.current(drive.agent.session), 'custom')
  const spawned = await host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  const worker = host.ctx.agents.get(workerOf(store, chainId))
  assert.deepEqual(knobs(worker.session), { sandbox: 'read-only', approval: 'never' })
  assert.equal(store.readChain(chainId).blocker ?? null, null)
})

test('M16: a successor of a tightened head keeps the head\'s sandbox and approval (not the default, not an old preset)', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, drive, chainId, store } = await servicedChain(services)
  t.after(() => host.dispose())
  // The head once ran on a named preset, then the person tightened its sandbox.
  store.update(chainId, (record) => { record.sessions.find(session => session.sessionId === 's1').permissionPreset = 'danger-full-access' })
  drive.agent.session.append('sandbox/mode', { mode: 'read-only' })
  drive.agent.session.append('approval/policy', { policy: 'never' })
  const successor = host.open({ id: 's2', cwd: store.readChain(chainId).cwd })
  host.engine.inheritPermission(store.readChain(chainId), store, drive.agent, successor.agent)
  assert.deepEqual(knobs(successor.agent.session), { sandbox: 'read-only', approval: 'never' })
})

test('M16: what cannot be carried leaves a to-do for a person instead of only a log line', async (t) => {
  const { services } = permissionServices({ omit: ['sandboxPolicy'] })
  const { host, drive, chainId, store } = await servicedChain(services)
  t.after(() => host.dispose())
  services.permissionPresets.current = session => (session.id === 's1' ? 'custom' : 'workspace-write')
  const successor = host.open({ id: 's2', cwd: store.readChain(chainId).cwd })
  host.engine.inheritPermission(store.readChain(chainId), store, drive.agent, successor.agent)
  const blocker = store.readChain(chainId).blocker
  assert.equal(blocker?.kind, 'external')
  assert.equal(blocker?.who, 'human')
  assert.match(blocker?.action ?? '', /没能沿用.*沙箱和审批/)
  assert.ok(kindsOf(host, chainId).includes('session.permission-not-carried'))
})

// ---- M14 / X01: the worker approval policy follows who answers approvals --------------------------------------------

const feishuConfig = { feishuAppId: 'cli_x', feishuAppSecret: 'secret', feishuApprovers: 'ou_1' }

test('M14: with head approval on, a worker asks instead of the default never, so the head is asked at all', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, chainId, store } = await servicedChain(services, { workerApproval: 'never', headApprovesWorkers: true })
  t.after(() => host.dispose())
  const spawned = await host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.equal(spawned.ok, true, JSON.stringify(spawned))
  assert.equal(knobs(host.ctx.agents.get(workerOf(store, chainId)).session).approval, 'ask')
  // Head approval covers workers only: a successor of the head keeps never.
  assert.equal(host.engine.workerApprovalPolicy('head'), 'never')
  assert.equal(host.engine.workerApprovalPolicy('reviewer'), 'never')
})

test('M14: with head approval off and no Feishu approvers, a worker keeps never', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, chainId, store } = await servicedChain(services, { workerApproval: 'never' })
  t.after(() => host.dispose())
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  assert.equal(knobs(host.ctx.agents.get(workerOf(store, chainId)).session).approval, 'never')
})

test('X01: with Feishu approvers configured, every session the plugin opens asks, so the remote card is raised', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, chainId, store } = await servicedChain(services, { workerApproval: 'never', ...feishuConfig })
  t.after(() => host.dispose())
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  assert.equal(knobs(host.ctx.agents.get(workerOf(store, chainId)).session).approval, 'ask')
  for (const role of ['head', 'reviewer']) assert.equal(host.engine.workerApprovalPolicy(role), 'ask', role)
  // Feishu switched off, or no approver: the Host rejects before asking, so never stays.
  host.engine.config.feishuEnabled = false
  assert.equal(host.engine.workerApprovalPolicy('worker'), 'never')
  host.engine.config.feishuEnabled = true
  host.engine.config.feishuApprovers = ''
  assert.equal(host.engine.workerApprovalPolicy('worker'), 'never')
})

// Saving the settings reloads the plugin while its sessions keep running: a worker opened under never must ask from then on.
for (const [item, switched] of [['M14', { headApprovesWorkers: true }], ['X01', feishuConfig]]) {
  test(`${item}: switched on mid-chain, a running worker opened under never asks after the settings reload`, async (t) => {
    const { services, knobs } = permissionServices()
    const config = { ...baseConfig, workerApproval: 'never' }
    const { host, chainId, store } = await servicedChain(services, config)
    t.after(() => host.dispose())
    assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
    const worker = host.ctx.agents.get(workerOf(store, chainId))
    assert.equal(knobs(worker.session).approval, 'never')
    const head = host.ctx.agents.get('s1')
    const headBefore = head.session.events.filter(event => event.type === 'approval/policy').length
    host.reload({ ...config, ...switched })
    assert.equal(knobs(worker.session).approval, 'ask')
    // The session that started the chain is the person's own: its policy is not touched.
    assert.equal(head.session.events.filter(event => event.type === 'approval/policy').length, headBefore)
    // A successor of that worker continues the delegation, so head approval still covers it.
    assert.equal(host.engine.createdRole(store.readChain(chainId), worker.session.id), 'worker')
  })
}

// P33: a reload re-sets only what the plugin set and nobody changed since; inherit undoes the plugin's own override.
test('P33: saving an unrelated setting keeps a person\'s own approval change on a running session; an unchanged one is not re-set', async (t) => {
  const { services, knobs } = permissionServices()
  const config = { ...baseConfig, workerApproval: 'ask' }
  const { host, chainId, store } = await servicedChain(services, config)
  t.after(() => host.dispose())
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F002'] })).ok, true)
  const [byHand, untouched] = store.readChain(chainId).sessions.filter(session => session.role === 'worker').map(session => host.ctx.agents.get(session.sessionId))
  assert.equal(knobs(byHand.session).approval, 'ask')
  // The person switches one worker to a preset whose approval is never.
  services.permissionPresets.set(byHand.session, 'danger-full-access')
  assert.equal(knobs(byHand.session).approval, 'never')
  const eventsOf = agent => agent.session.events.filter(event => event.type === 'approval/policy').length
  const untouchedBefore = eventsOf(untouched)
  host.reload({ ...config, stallMinutes: 45 })
  assert.equal(knobs(byHand.session).approval, 'never')
  assert.equal(knobs(untouched.session).approval, 'ask')
  assert.equal(eventsOf(untouched), untouchedBefore, 'a policy that did not change is not set again')
  // A change that does move the policy still reaches the session the person left alone, and not the other one.
  const byHandBefore = eventsOf(byHand)
  host.reload({ ...config, stallMinutes: 45, workerApproval: 'never' })
  assert.equal(knobs(untouched.session).approval, 'never')
  assert.equal(eventsOf(byHand), byHandBefore, 'the person\'s session is not written to')
})

test('P33: switched to inherit mid-chain, the plugin takes back its own override and leaves a person\'s change alone', async (t) => {
  const { services, knobs } = permissionServices()
  const config = { ...baseConfig, workerApproval: 'never' }
  const { host, drive, chainId, store } = await servicedChain(services, config)
  t.after(() => host.dispose())
  // The first worker follows the head's ask; the plugin overrides it with never.
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  // The head is tightened to never before the second: it follows never, and the person later lets it ask.
  drive.agent.session.append('approval/policy', { policy: 'never' })
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F002'] })).ok, true)
  const [overridden, byHand] = store.readChain(chainId).sessions.filter(session => session.role === 'worker').map(session => host.ctx.agents.get(session.sessionId))
  assert.equal(knobs(overridden.session).approval, 'never')
  assert.equal(knobs(byHand.session).approval, 'never')
  byHand.session.append('approval/policy', { policy: 'ask' })
  host.reload({ ...config, workerApproval: 'inherit' })
  assert.equal(knobs(overridden.session).approval, 'ask', 'the plugin\'s never is taken back: the worker follows the head again')
  assert.equal(knobs(byHand.session).approval, 'ask', 'the person\'s own change stays')
  // Back to never later: the session the plugin gave back is not the plugin's any more, the person's stays theirs.
  host.reload({ ...config, workerApproval: 'never' })
  assert.equal(knobs(byHand.session).approval, 'ask')
})

test('X01: the settings page and README say when never would keep head approval and Feishu from being asked', () => {
  const read = name => readFileSync(join(import.meta.dirname, '..', '..', name), 'utf8')
  const client = read('client.js')
  const hint = (key) => { const at = client.indexOf(`{ key: '${key}'`); return client.slice(at, client.indexOf("en: '", client.indexOf('hint: {', at))) }
  assert.match(hint('workerApproval'), /配了飞书审批人时.*改用 ask/)
  assert.match(hint('headApprovesWorkers'), /inherit 时跟链头，链头是 never 就不生效，要改成 ask/)
  const readme = read('README.md')
  const row = key => readme.split('\n').find(line => line.startsWith(`| \`${key}\``)) ?? ''
  assert.match(row('workerApproval'), /配了飞书审批人时.*改用 `ask`/)
  assert.match(row('headApprovesWorkers'), /为 `inherit` 且链头是 `never` 时不生效，要改成 `ask`/)
})

// ---- L02: the head answering first takes the Host's card back -----------------------------------------------------

// R55: the take-back is G4 U02b's raceApproval; with G3's head-approval.js this case fails at the last assertion
// (checked: G4's lib/head-approval.js copied in, it passes). The head drops the todo once G4 is merged.
test('L02: once the head approves or refuses, the Host card the worker waits on is aborted', async (t) => {
  const { host, chainId, store } = await servicedChain({}, { headApprovesWorkers: true })
  t.after(() => host.dispose())
  assert.equal((await host.callTool('s1', 'relay_spawn', { features: ['F001'] })).ok, true)
  const worker = host.ctx.agents.get(workerOf(store, chainId))
  const request = { toolName: 'bash', reason: 'run it', agent: worker, signal: new AbortController().signal }
  let card
  const outcome = handleApprovalRequest(host.ctx, host.engine, request, () => { card = request.signal; return new Promise(() => {}) })
  await new Promise(resolve => setImmediate(resolve))
  const [offer] = host.engine.workerApprovals.pending()
  assert.ok(offer, 'the head was offered the call')
  assert.equal(host.engine.workerApprovals.decide(offer.id, false, 'not this one'), true)
  assert.equal(await outcome, 'rejected')
  assert.ok(card, 'the Host card was raised')
  assert.equal(card.aborted, true, 'the Host card is taken back')
})

test('Y05: a reviewer opened as a separate session has the head\'s tightened sandbox and approval before its first request', async (t) => {
  const { services, knobs } = permissionServices()
  const { host, drive, chainId, store, cwd } = await servicedChain(services)
  t.after(() => host.dispose())
  drive.agent.session.append('sandbox/mode', { mode: 'read-only' })
  drive.agent.session.append('approval/policy', { policy: 'never' })
  let before
  const opened = await host.engine.startReviewerSession({
    chain: store.readChain(chainId), store, head: drive.agent, cwd, prompt: '<relay_review>review it</relay_review>', requestId: 'y05', label: 'review',
    register: (sessionId) => {
      store.update(chainId, (record) => { record.sessions.push({ sessionId, role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null, featureReview: 'F001' }) })
      host.engine.members.set(sessionId, { chainId, truthDir: store.truthDir })
      host.engine.statusCache = null
    },
    unregister: () => {},
    // Asked just before the prompt goes out.
    shouldPrompt: () => { before = knobs(host.ctx.agents.get([...host.stored.keys()].at(-1)).session); return false },
  })
  assert.ok(opened.sessionId)
  assert.deepEqual(before, { sandbox: 'read-only', approval: 'never' })
})
