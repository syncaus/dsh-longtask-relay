// R03: the list is fixed where the plugin lets it be fixed. Before the freeze the head writes features.json (the opening
// prompt says so, and every refusal of the list says where to change it); relay_checkpoint refuses the fields it does not
// change instead of answering ok; the mapping review judges dependsOn and keepWhole too. Each case is named after the
// review item it covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { renderClusterPlanningPrompt, renderInitializerPrompt } from '../../lib/prompts.js'

const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r03-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const baseConfig = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, requireCommandApproval: false }
const feature = (id, more = {}) => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: [`${id} runs`], notes: '', files: [`src/${id}.js`], dependsOn: [], ...more })
const COMMANDS = { statusCheck: 'node -e "process.exit(0)"', verifyFast: 'node -e "1"', verifyFull: 'node -e "2"' }

/** A chain started by s1 (a cluster chain with `cluster`), its plan mode switched off as a person approving the plan would. */
async function started({ cluster = false, config = {}, start = {}, files = {} } = {}) {
  const host = createHost({ plugin, config: { ...baseConfig, ...config } })
  const cwd = workspace()
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(cwd, name, '..'), { recursive: true })
    writeFileSync(join(cwd, name), text)
  }
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const answer = await host.callTool('s1', 'relay_start', { objective: 'ship the thing', ...(cluster ? { mode: 'cluster' } : {}), ...start })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  host.ctx.get('agentPresets').serviceFor(drive.agent, 'planMode')?.set(drive.agent, false)
  const { store } = host.engine.findChain(answer.chainId)
  const dir = join(store.truthDir, answer.chainId)
  const path = join(dir, 'features.json')
  /** Write the list as the head does, with the write tool (the stand-in host runs its guards; the write lands here). */
  const writeList = async (features, root = {}) => {
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    const content = JSON.stringify({ ...doc, ...root, features }, null, 2)
    const answer = await host.callTool('s1', 'write', { file_path: path, content })
    if (answer.denied === undefined) writeFileSync(path, content)
    return answer
  }
  return { host, drive, cwd, chainId: answer.chainId, store, dir, path, writeList }
}
const frozen = (host, chainId) => host.engine.fingerprints.get(chainId) !== undefined || host.engine.guard.armed(chainId)
const chainOf = world => world.store.readChain(world.chainId)

// ---- H11: the opening -------------------------------------------------------------------------------------------

test('H11: the opening prompt tells the head to write features.json with the three project commands, and the list is fixed there until the freeze', () => {
  const prompt = renderInitializerPrompt({ objective: 'o', truthDir: '/t/c', chainId: 'c' })
  assert.match(prompt, /Write \S*features\.json as \{"version":1,"objective":"\.\.\.","statusCheck":"\.\.\.","verifyFast":"\.\.\.","verifyFull":"\.\.\."/)
  assert.match(prompt, /Until the list is frozen you write features\.json directly/)
  const planning = renderClusterPlanningPrompt({ objective: 'o', truthDir: '/t/c', maxSessions: 3 })
  assert.match(planning, /Until the launch the list is not frozen: when relay_propose refuses it .* fix features\.json directly and propose again/)
})

test('H11: the head writes features.json with its three commands as the opening prompt says; the freeze takes them as written; afterwards the write is refused', async (t) => {
  const world = await started()
  t.after(() => world.host.dispose())
  const wrote = await world.writeList([feature('F001')], COMMANDS)
  assert.equal(wrote.denied, undefined, `the write before the freeze is not refused: ${JSON.stringify(wrote)}`)
  const freeze = await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.equal(freeze.ok, true, JSON.stringify(freeze))
  assert.ok(frozen(world.host, world.chainId), 'the list is frozen')
  const doc = world.store.readFeatures(world.chainId)
  for (const [slot, command] of Object.entries(COMMANDS)) assert.equal(doc[slot], command, `${slot} is the command the head wrote, not a proposal`)
  assert.deepEqual(doc.features.map(item => item.id), ['F001'])
  const after = await world.writeList([feature('F001'), feature('F002')])
  assert.match(after.denied ?? '', /truth_source_protected/, 'after the freeze the write is refused')
})

// ---- H11: the dead ends of cluster planning -----------------------------------------------------------------------

test('H11: a planning head whose dependsOn makes a cycle is told to fix features.json, fixes it there, and the proposal goes through', async (t) => {
  const world = await started({ cluster: true })
  t.after(() => world.host.dispose())
  assert.equal((await world.writeList([feature('F001', { dependsOn: ['F002'] }), feature('F002', { dependsOn: ['F001'] })])).denied, undefined)
  const groups = [{ title: 'g', features: ['F001', 'F002'], isolation: 'shared', reason: 'one group' }]
  const refused = await world.host.callTool('s1', 'relay_propose', { groups })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.message, /wait for each other/)
  assert.ok(refused.message.includes(world.path), `the refusal names the file to fix: ${refused.message}`)
  assert.match(refused.message, /relay_propose again/)
  // The fix: the dependsOn already written, changed with the write tool while the chain plans.
  const fixed = await world.writeList([feature('F001'), feature('F002', { dependsOn: ['F001'] })])
  assert.equal(fixed.denied, undefined, `a planning head writes features.json: ${JSON.stringify(fixed)}`)
  const proposed = await world.host.callTool('s1', 'relay_propose', { groups })
  assert.equal(proposed.ok, true, JSON.stringify(proposed))
  assert.ok(Array.isArray(chainOf(world).launchPlan?.groups), 'the launch plan is recorded')
})

test('H11: a planning head whose page feature has no journey is told to fix features.json, writes its noJourney, and the proposal goes through', async (t) => {
  const world = await started({ cluster: true })
  t.after(() => world.host.dispose())
  await world.writeList([feature('F001', { files: ['src/pages/home.vue'] })])
  const groups = [{ title: 'g', features: ['F001'], isolation: 'shared', reason: 'one group' }]
  const refused = await world.host.callTool('s1', 'relay_propose', { groups })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.message, /no user journey passes through them: F001/)
  assert.ok(refused.message.includes(world.path), `the refusal names the file to fix: ${refused.message}`)
  // relay_checkpoint does not take noJourney: it says so instead of answering ok.
  const patched = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', noJourney: 'a wording fix' }] })
  assert.equal(patched.ok, false, JSON.stringify(patched))
  assert.equal(patched.code, 'field_not_patchable')
  assert.ok(patched.message.includes(world.path) && /relay_propose again/.test(patched.message), patched.message)
  assert.equal(world.store.readFeatures(world.chainId).features[0].noJourney, undefined, 'nothing was recorded')
  assert.equal((await world.writeList([feature('F001', { files: ['src/pages/home.vue'], noJourney: 'a wording fix no user walks to' })])).denied, undefined)
  const proposed = await world.host.callTool('s1', 'relay_propose', { groups })
  assert.equal(proposed.ok, true, JSON.stringify(proposed))
})

// ---- H11: relay_checkpoint and the fields it does not change ------------------------------------------------------

test('H11: relay_checkpoint refuses dependsOn, keepWhole, acceptance and title of a written feature, before and after the freeze, saying how to change them', async (t) => {
  const world = await started()
  t.after(() => world.host.dispose())
  await world.writeList([feature('F001'), feature('F002')], COMMANDS)
  const before = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F002', dependsOn: ['F001'], keepWhole: 'one screen' }], note: 'add the dependency' })
  assert.equal(before.ok, false, JSON.stringify(before))
  assert.equal(before.code, 'field_not_patchable')
  assert.match(before.message, /F002\.dependsOn, F002\.keepWhole/)
  assert.ok(before.message.includes(world.path) && /write or edit tool/.test(before.message) && /checkpoint again/.test(before.message), before.message)
  assert.deepEqual(world.store.readFeatures(world.chainId).features[1].dependsOn ?? [], [], 'nothing was recorded')
  assert.equal(frozen(world.host, world.chainId), false, 'the refused checkpoint froze nothing')
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
  const after = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', acceptance: ['more'], title: 'renamed' }] })
  assert.equal(after.ok, false, JSON.stringify(after))
  assert.equal(after.code, 'field_not_patchable')
  assert.match(after.message, /the list is frozen/)
  assert.match(after.message, /addFeatures/)
  assert.doesNotMatch(after.message, /write or edit tool/)
  // What it does change still goes through.
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', notes: 'still fine' }] })).ok, true)
})

// ---- M53: the mapping review judges dependsOn and keepWhole -------------------------------------------------------

const BASELINE = '- [S1] the first part\n  build F001\n  bar: it runs\n- [S2] the second part\n  build F002\n  bar: it runs\n'

/** A chain with a baseline whose mapping round 1 failed on the list as written. */
async function failedMapping(t) {
  const world = await started({ config: { independentReview: true }, start: { sources: '.relay/sets/demo.md' }, files: { '.relay/sets/demo.md': BASELINE } })
  t.after(() => world.host.dispose())
  await world.writeList([feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'] })], COMMANDS)
  const first = await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  assert.equal(first.ok, true, JSON.stringify(first))
  const running = chainOf(world).mappingReview
  assert.equal(running?.status, 'running', JSON.stringify(running))
  // The reviewer said: F002 needs F001 in dependsOn (and keepWhole). Round 1 failed on this content.
  world.host.engine.mappingRuns.delete(world.chainId)
  world.store.update(world.chainId, (record) => { record.mappingReview = { ...running, status: 'failed', findings: [{ id: 'F002', finding: 'add F001 to dependsOn' }] } })
  world.host.engine.statusCache = null
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { note: 'same list again' })).ok, true)
  assert.equal(chainOf(world).mappingReview.status, 'failed', 'the same list is not judged twice')
  return world
}

/** Pass the running round on the content it judged; the checkpoint after it freezes the list. */
async function passRound(world) {
  const state = chainOf(world).mappingReview
  world.host.engine.mappingRuns.delete(world.chainId)
  world.store.update(world.chainId, (record) => { record.mappingReview = { ...state, status: 'passed' } })
  world.host.engine.statusCache = null
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
}

test('M53: after the mapping review asks for a dependsOn, adding it is judged again and the list can freeze', async (t) => {
  const world = await failedMapping(t)
  const round = chainOf(world).mappingReview.round
  assert.equal((await world.writeList([feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'], dependsOn: ['F001'] })], COMMANDS)).denied, undefined)
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { note: 'dependsOn added' })).ok, true)
  const again = chainOf(world).mappingReview
  assert.equal(again.status, 'running', `the changed dependsOn is judged again: ${JSON.stringify(again)}`)
  assert.equal(again.round, round + 1)
  await passRound(world)
  assert.ok(frozen(world.host, world.chainId), 'the list froze after the new round passed')
  assert.deepEqual(world.store.readFeatures(world.chainId).features[1].dependsOn, ['F001'])
})

test('M53: after the mapping review asks for a keepWhole, writing it is judged again and the list can freeze', async (t) => {
  const world = await failedMapping(t)
  await world.writeList([feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'], keepWhole: 'one screen, one flow' })], COMMANDS)
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { note: 'keepWhole written' })).ok, true)
  assert.equal(chainOf(world).mappingReview.status, 'running', 'the written keepWhole is judged again')
  await passRound(world)
  assert.ok(frozen(world.host, world.chainId), 'the list froze after the new round passed')
})

test('M53: mappingHash changes with dependsOn and keepWhole of a feature that is no journey', () => {
  const host = createHost({ plugin, config: baseConfig })
  try {
    const hash = document => host.engine.mappingHash(document, { hash: 'b' }, '')
    const base = { features: [{ id: 'F001', title: 't', acceptance: ['a'], sources: [], files: [] }] }
    assert.notEqual(hash(base), hash({ features: [{ ...base.features[0], dependsOn: ['F000'] }] }), 'dependsOn is in the hash')
    assert.notEqual(hash(base), hash({ features: [{ ...base.features[0], keepWhole: 'one flow' }] }), 'keepWhole is in the hash')
    assert.equal(hash(base), hash({ features: [{ ...base.features[0], dependsOn: [] }] }), 'no dependsOn and an empty one are the same list')
  } finally {
    host.dispose()
  }
})

test('H11: before the freeze a checkpoint that refuses the list (a page no journey walks) says to fix features.json, and the fix freezes it', async (t) => {
  const world = await started()
  t.after(() => world.host.dispose())
  await world.writeList([feature('F001', { files: ['src/pages/home.vue'] })], COMMANDS)
  const refused = await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', notes: 'ready' }] })
  assert.equal(refused.code, 'journeys_missing', JSON.stringify(refused))
  assert.ok(refused.message.includes(world.path) && /write or edit tool/.test(refused.message), refused.message)
  assert.equal((await world.writeList([feature('F001', { files: ['src/pages/home.vue'], noJourney: 'a wording fix no user walks to' })], COMMANDS)).denied, undefined)
  assert.equal((await world.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', notes: 'ready' }] })).ok, true)
  assert.ok(frozen(world.host, world.chainId), 'the fixed list froze')
})
