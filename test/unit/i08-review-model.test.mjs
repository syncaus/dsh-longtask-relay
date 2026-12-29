// DSH #8 Q1: the reviews run on the model named in `reviewModel`, on both ways a reviewer opens (its own session, a
// native child of the head); empty changes nothing; a model that cannot be used, before or in the middle of a review,
// puts the review on the head's model at once and leaves a to-do.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseModelChoice, resolveConfig } from '../../lib/config.js'
import { waitingItems } from '../../lib/inbox.js'
import * as plugin from '../../index.js'
import { createHost } from '../host.mjs'
import { BASE_CONFIG, chainWorld, feature, pressureService, settle, usageService, workspace } from './relay-world.mjs'

const STRONG = { provider: 'other', model: 'strong', reasoningEffort: 'high' }
const HEAD = { provider: 'fake', model: 'fake-model' }

async function until(holds, what, ms = 30000) {
  for (const at = Date.now(); Date.now() - at < ms;) {
    if (holds()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** DSH's native subagents: the child runs on `agentOptions`, as the in-process provider resolves them. */
function nativeSubagents() {
  const specs = []
  return {
    host: undefined,
    specs,
    async startActivation(spec) {
      specs.push(spec)
      this.host.open({ id: spec.childId, cwd: spec.cwd, origin: 'subagent' })
      const drive = this.host.drive(spec.childId)
      if (spec.agentOptions !== undefined) drive.agent.model.select(spec.agentOptions)
      drive.agent.followup({ id: `spawn-${spec.childId}`, role: 'user', content: spec.prompt, source: { kind: 'user' } })
      return { result: new Promise(() => {}), dispose: () => {} }
    },
  }
}

/** The Host's model service: `missing` models are refused as dsh-llm refuses them. */
const llmService = (missing = new Set()) => ({
  missing,
  asked: [],
  async resolveCallConfig(choice) {
    this.asked.push(choice)
    if (missing.has(choice.provider)) throw new Error(`no adapter is registered for provider "${choice.provider}"`)
    return choice
  },
  listProviders: () => [{ id: 'other', name: 'Other' }, { id: 'broken', name: 'Broken' }],
  async listModels(provider) {
    if (provider === 'broken') throw new Error('catalog unavailable')
    return [{ provider, id: 'strong', name: 'Strong' }]
  },
})

async function world(t, config = {}, llm = llmService()) {
  const subagents = nativeSubagents()
  const made = await chainWorld({ config: { independentReview: true, featureReview: true, reviewModel: 'other/strong high', ...config }, services: { subagents, llm } })
  subagents.host = made.host
  t.after(() => made.host.dispose())
  await until(() => made.chain().greenBeforeWork != null, 'the trial verify run')
  const audit = kind => made.store.readAudit(made.chainId, 1000).filter(record => record.kind === kind)
  const reviewers = featureId => made.chain().sessions.filter(entry => entry.role === 'reviewer' && entry.featureReview === featureId)
  const say = () => { if (!made.drive.turnActive) { made.host.say('s1', 'go'); made.drive.step() } }
  const pass = async (id) => {
    say()
    const result = await made.host.callTool('s1', 'relay_checkpoint', { features: [{ id, passes: true, evidence: 'ran it' }] })
    assert.notEqual(result.ok, false, JSON.stringify(result))
  }
  /** A model error as DSH ends a turn with it. */
  const fail = async (sessionId) => {
    const drive = made.host.drive(sessionId)
    if (!drive.turnActive) drive.step()
    await drive.endTurn({ reason: { kind: 'error', error: { code: 'PROVIDER_ERROR', message: 'bad key sk-secret' } } })
    await settle(3)
  }
  const modelOf = sessionId => made.host.drive(sessionId).agent.model.current()
  const todos = () => waitingItems(made.engine.status(), { detail: chainId => made.engine.detail(chainId), headGone: () => false, resumeOf: () => null, canSay: () => true }).filter(item => item.kind === 'review-model')
  return { ...made, subagents, llm, audit, reviewers, pass, fail, modelOf, todos, say }
}

const match = id => ({ id, verdict: 'match', evidence: `src/${id}.js:1`, readScope: 'full', setup: { data: 'real', peer: 'real' } })
const opened = (w, id, count = 1) => until(() => w.reviewers(id).length === count && w.host.drive(w.reviewers(id).at(-1).sessionId) !== undefined && w.audit('feature-review.started').filter(record => record.detail.id === id).length === count, `review ${count} of ${id}`)

/** Pass both features, their reviews found a match, and ask to finish. */
async function finishing(w) {
  for (const id of ['F001', 'F002']) {
    await w.pass(id)
    await opened(w, id)
    const verdict = await w.host.callTool(w.reviewers(id)[0].sessionId, 'relay_review', { verdicts: [match(id)], summary: 'fine' })
    assert.equal(verdict.ok, true, JSON.stringify(verdict))
  }
  w.say()
  void w.host.callTool('s1', 'relay_finish', { evidence: 'all done' })
  await until(() => w.chain().status === 'reviewing' && typeof w.chain().review?.sessionId === 'string' && w.host.drive(w.chain().review.sessionId) !== undefined, 'the final review')
}

test('the setting: provider/model, a model id with slashes, an effort after a space; anything else is refused', () => {
  assert.deepEqual(parseModelChoice(' other/strong high '), STRONG)
  assert.deepEqual(parseModelChoice('router/org/model-1'), { provider: 'router', model: 'org/model-1' })
  assert.equal(parseModelChoice(''), undefined)
  for (const bad of ['strong', '/strong', 'other/', 'other/strong high extra', 7]) assert.throws(() => resolveConfig({ reviewModel: bad }), /reviewModel must be/, String(bad))
  for (const good of ['', 'other/strong', 'other/strong high']) assert.equal(resolveConfig({ reviewModel: good }).reviewModel, good)
})

test('empty: a reviewer runs on the head\'s model and the Host is not asked about any', async (t) => {
  const w = await world(t, { reviewModel: '' })
  await finishing(w)
  for (const id of ['F001', 'F002']) assert.deepEqual(w.modelOf(w.reviewers(id)[0].sessionId), HEAD)
  assert.equal(w.subagents.specs.length > 0, true, 'the final review is a native child')
  assert.equal(w.subagents.specs.some(spec => 'agentOptions' in spec), false)
  assert.deepEqual(w.llm.asked, [])
  assert.equal(w.chain().sessions.some(entry => 'reviewModel' in entry), false)
})

test('set: a feature review in its own session and the final review as a native child both run on it', async (t) => {
  const w = await world(t)
  await finishing(w)
  assert.equal(w.subagents.specs.some(spec => spec.childId === w.reviewers('F001')[0].sessionId), false, 'the feature review had its own session')
  assert.deepEqual(w.modelOf(w.reviewers('F001')[0].sessionId), STRONG)
  assert.ok(w.audit('session.model').some(record => record.detail.sessionId === w.reviewers('F001')[0].sessionId && record.detail.model === 'strong'))
  const main = w.chain().review.sessionId
  assert.deepEqual(w.subagents.specs.find(spec => spec.childId === main)?.agentOptions, STRONG)
  assert.deepEqual(w.modelOf('s1'), HEAD, 'the head keeps its own')
  assert.deepEqual(w.todos(), [])
})

test('a model the Host does not have: the review opens on the head\'s model, with one to-do that a person dismisses', async (t) => {
  const w = await world(t, {}, llmService(new Set(['other'])))
  await w.pass('F001')
  await opened(w, 'F001')
  assert.deepEqual(w.modelOf(w.reviewers('F001')[0].sessionId), HEAD)
  assert.equal(w.audit('review.model-fallback').length, 1)
  assert.equal(w.todos().length, 1)
  assert.match(w.todos()[0].text, /other\/strong high[^]*no adapter/)
  await w.pass('F002')
  await opened(w, 'F002')
  assert.equal(w.llm.asked.length, 1, 'not asked again within the hour')
  assert.equal(w.host.remote.dismissReviewModelFault(w.chainId).dismissed, true)
  assert.deepEqual(w.todos(), [])
  assert.equal(w.host.remote.dismissReviewModelFault(w.chainId).dismissed, false)
})

test('after an hour the model is tried again, and a verdict from it clears the fault', async (t) => {
  const w = await world(t)
  w.store.update(w.chainId, (record) => { record.reviewModelFault = { model: 'other/strong high', reason: 'x', at: new Date(Date.now() - 61 * 60_000).toISOString() } })
  await w.pass('F001')
  await opened(w, 'F001')
  const reviewer = w.reviewers('F001')[0].sessionId
  assert.deepEqual(w.modelOf(reviewer), STRONG)
  await w.host.callTool(reviewer, 'relay_review', { verdicts: [match('F001')], summary: 'fine' })
  assert.equal(w.chain().reviewModelFault, null)
})

test('a model error in a feature review: reviewed again at once on the head\'s model, without the provider\'s words', async (t) => {
  const w = await world(t)
  await w.pass('F001')
  await opened(w, 'F001')
  const first = w.reviewers('F001')[0].sessionId
  await w.fail(first)
  await opened(w, 'F001', 2)
  const [gone, again] = w.reviewers('F001')
  assert.equal(gone.retireReason, 'review-model-failed')
  assert.deepEqual(w.modelOf(again.sessionId), HEAD)
  assert.equal(w.audit('feature-review.timeout').length, 0)
  assert.match(w.todos()[0].text, /PROVIDER_ERROR/)
  assert.doesNotMatch(JSON.stringify([w.todos(), w.audit('review.model-fallback')]), /sk-secret/)
  const verdict = await w.host.callTool(again.sessionId, 'relay_review', { verdicts: [match('F001')], summary: 'fine' })
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  assert.equal(w.todos().length, 1, 'a verdict from the head\'s model says nothing about the chosen one')
})

test('a model error in the final review: the round starts again on the head\'s model instead of pausing the chain', async (t) => {
  const w = await world(t)
  await finishing(w)
  const first = w.chain().review.sessionId
  await w.fail(first)
  await until(() => w.chain().status === 'reviewing' && w.chain().review.sessionId !== first && w.subagents.specs.at(-1).childId === w.chain().review.sessionId, 'the review again')
  assert.equal('agentOptions' in w.subagents.specs.at(-1), false)
  assert.equal(w.audit('review.restarted').at(-1).actor, 'system')
  w.store.update(w.chainId, (record) => { record.status = 'done' })
  assert.equal(w.todos().length, 1, 'still said once the chain is done')
  w.store.update(w.chainId, (record) => { record.status = 'reviewing' })
  assert.equal(w.chain().pausedBy ?? null, null)
})

test('a model error in the mapping review: the next round runs on the head\'s model and freezes the list', async (t) => {
  const subagents = nativeSubagents()
  const host = createHost({ plugin, config: { ...BASE_CONFIG, independentReview: true, reviewModel: 'other/strong high' }, services: { subagents, llm: llmService(), sessionProjections: usageService().service, tokenMeter: pressureService().service } })
  subagents.host = host
  t.after(() => host.dispose())
  const cwd = workspace()
  mkdirSync(join(cwd, '.relay', 'sets'), { recursive: true })
  writeFileSync(join(cwd, '.relay', 'sets', 'demo.md'), '- [S1] first thing\n  do the first thing\n  bar: it is done\n')
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const { chainId } = await host.callTool('s1', 'relay_start', { objective: 'ship the thing', sources: '.relay/sets/demo.md' })
  const { store } = host.engine.findChain(chainId)
  const file = join(store.truthDir, chainId, 'features.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), verifyFull: 'node check.js', features: [feature('F001', { sources: ['S1'] })] }, null, 2))
  writeFileSync(join(store.truthDir, chainId, 'PLAN.md'), '# Plan\n\nDo the feature.\n')
  const mapping = () => store.readChain(chainId).mappingReview ?? {}
  const live = id => typeof id === 'string' && host.drive(id) !== undefined
  await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  await until(() => live(mapping().sessionId), 'the mapping reviewer')
  const first = mapping().sessionId
  await until(() => store.readAudit(chainId, 100).some(record => record.kind === 'mapping-review.started'), 'its start')
  assert.deepEqual(host.drive(first).agent.model.current(), STRONG)
  if (!host.drive(first).turnActive) host.drive(first).step()
  await host.drive(first).endTurn({ reason: { kind: 'error', error: { code: 'PROVIDER_ERROR', message: 'bad key' } } })
  await until(() => mapping().status === 'unopened', 'the round to end')
  await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
  await until(() => mapping().sessionId !== first && store.readAudit(chainId, 100).filter(record => record.kind === 'mapping-review.started').length === 2, 'the next reviewer')
  assert.deepEqual(host.drive(mapping().sessionId).agent.model.current(), HEAD)
  await host.callTool(mapping().sessionId, 'relay_review', { verdicts: [{ id: 'F001', verdict: 'match' }], summary: 'fine' })
  await until(() => mapping().status === 'passed', 'the verdict')
  assert.equal(store.readChain(chainId).reviewModelFault.model, 'other/strong high')
})

test('a model error of a reviewer on the head\'s model is left as before: the chain pauses for a person', async (t) => {
  const w = await world(t, { reviewModel: '' })
  await finishing(w)
  await w.fail(w.chain().review.sessionId)
  await until(() => w.chain().status === 'paused', 'the pause')
  assert.equal(w.chain().pausedBy, 'review-failed')
  assert.deepEqual(w.audit('review.model-fallback'), [])
})

test('the settings page is offered the Host\'s models; a provider that cannot list its own is left out', async (t) => {
  const w = await world(t)
  assert.deepEqual(await w.host.remote.listModels(), { models: [{ value: 'other/strong', name: 'Strong' }] })
  w.host.services.llm = undefined
  assert.deepEqual(await w.host.remote.listModels(), { models: [] })
})
