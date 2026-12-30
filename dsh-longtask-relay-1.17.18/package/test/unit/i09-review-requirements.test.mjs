// DSH #9 Q4: the human's standing rulings reach every review, not only the sessions that build: each reviewer is told to
// hold the delivery to them, and that a way of working (what a session may do on its own) is not judged.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderFeatureReviewPrompt, renderMappingReviewPrompt, renderReviewPartPrompt, renderReviewPrompt } from '../../lib/prompts.js'
import { chainWorld, feature, texts } from './relay-world.mjs'

const RULES = '每个新页面都要有菜单入口\n测试全绿可直接推送'
const chain = (text) => ({ chainId: 'chain-1', objective: 'ship', ...(text === undefined ? {} : { standingRulings: { text, by: 'human', at: '2026-12-29T00:00:00.000Z' } }) })
const RENDER = {
  mapping: record => renderMappingReviewPrompt({ chain: record, truthDir: '/t', round: 1, features: [feature('F001')], excludedSources: [] }),
  feature: record => renderFeatureReviewPrompt({ chain: record, truthDir: '/t', feature: feature('F001'), baseCommit: null }),
  final: record => renderReviewPrompt({ chain: record, truthDir: '/t', round: 1, baseCommit: null, features: [feature('F001')], carried: ['F001'] }),
  part: record => renderReviewPartPrompt({ chain: record, truthDir: '/t', round: 1, part: 1, of: 2, baseCommit: null, features: [feature('F001')] }),
}

test('each of the four review prompts carries the standing rulings word for word; without any it says nothing of them', () => {
  for (const [name, render] of Object.entries(RENDER)) {
    const text = render(chain(RULES))
    for (const line of RULES.split('\n')) assert.ok(text.includes(`  ${line}\n`), `${name}: ${line}`)
    assert.match(text, /only says how sessions work[^\n]*\n?[^\n]*not judged/, `${name}: a permission is not judged`)
    for (const none of [undefined, '', '  \n']) assert.doesNotMatch(render(chain(none)), /[Ss]tanding requirement/, name)
  }
})

test('what each review does with a requirement: the code is held to it, the feature list only must not contradict it', () => {
  for (const name of ['feature', 'part']) {
    assert.match(RENDER[name](chain(RULES)), /does not meet[^.]*mismatch[^.]*even when every acceptance item is met/, name)
  }
  assert.match(RENDER.final(chain(RULES)), /features already reviewed/, 'a requirement written after a feature\'s own review is still checked')
  const mapping = RENDER.mapping(chain(RULES))
  assert.match(mapping, /contradicts one/)
  assert.match(mapping, /does not repeat[^.]*no gap/)
})

test('a feature review opened on a chain with standing rulings is told them', async (t) => {
  const w = await chainWorld({ config: { independentReview: true, featureReview: true } })
  t.after(() => w.host.dispose())
  w.engine.setStandingRulings({ chainId: w.chainId, text: RULES })
  w.host.say('s1', 'go')
  w.drive.step()
  const passed = await w.host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: true, evidence: 'ran it' }] })
  assert.notEqual(passed.ok, false, JSON.stringify(passed))
  const reviewer = () => w.chain().sessions.find(entry => entry.featureReview === 'F001')?.sessionId
  for (const until = Date.now() + 30000; reviewer() === undefined && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(reviewer() !== undefined, 'a reviewer opened')
  const inbox = () => w.host.drive(reviewer())?.agent.inbox
  const told = () => texts([...(inbox()?.nextTurn ?? []), ...(inbox()?.nextStep ?? []), ...w.host.requests.filter(request => request.sessionId === reviewer()).flatMap(request => request.messages)])
  for (const until = Date.now() + 10000; !told().includes('<relay_feature_review>') && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(told().includes('每个新页面都要有菜单入口'), told().slice(0, 300))
})
