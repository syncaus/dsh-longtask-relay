// H13 / M13 on the real host: every kind of reviewer (mapping, feature, final) that ends its turn without a verdict is
// asked once at the host's turn boundary and answers in another step of the same turn. One asked and still silent is
// let go at once: the feature reviewer of F002 ends without waiting 20 minutes, and the first final review pauses as
// review-failed until the person runs it again from the panel. review.nudged is recorded only for a reminder the
// reviewer's model actually received.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, featuresOf, firstText, lastText, startChain } from '../lib.mjs'

export const sources = ['H13', 'M13']
export const config = { requireCommandApproval: false, featureReview: true }
export const timeout = 150

const BASELINE = '- [S1] the first part\n  build F001\n  bar: node check.js exits 0\n- [S2] the second part\n  build F002\n  bar: node check.js exits 0\n'

export default async (kit) => {
  const { model, log, waitFor, check, equal } = kit
  mkdirSync(join(kit.ws, '.relay', 'sets'), { recursive: true })
  writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), BASELINE)
  let chainId
  const due = body => /<relay_review_due>/.test(lastText(kit, body))
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  const asked = { mapping: 0, feature: {}, final: {} }
  // The first final reviewer stays silent; the one the person starts again from the panel answers.
  let firstFinal
  const done = { text: 'done for this turn' }
  model.delay = 100
  model.fallback = (body, record) => {
    const first = firstText(kit, body)
    if (/<relay_mapping_review>/.test(first)) {
      if (answered(body)) return done
      if (!due(body)) return { text: 'I read the list; nothing more for now.' }
      asked.mapping += 1
      return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match' })), summary: 'every acceptance item reaches its source' } }
    }
    if (/<relay_feature_review>/.test(first)) {
      const id = /\b(F\d{3})\b/.exec(first)?.[1]
      if (answered(body)) return done
      if (!due(body)) return { text: `I read ${id}; nothing more for now.` }
      asked.feature[id] = (asked.feature[id] ?? 0) + 1
      if (id === 'F002') return { text: 'still nothing to say' }
      return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (/<relay_review>/.test(first)) {
      firstFinal ??= record.session
      const round = record.session === firstFinal ? 1 : 2
      if (answered(body)) return done
      if (!due(body)) return { text: 'I read the delivery; nothing more for now.' }
      asked.final[round] = (asked.final[round] ?? 0) + 1
      if (round === 1) return { text: 'still nothing to say' }
      return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: the demo features map to the feature list, F001 and F002 each to its own line of the plan', summary: 'the delivery matches the plan' } }
    }
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return done
    if (/"ok":\s*false/.test(lastText(kit, body))) log('refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 300))
    if (chain.status === 'initializing') return chain.mappingReview?.status === 'running' || answered(body) ? done : { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain.status === 'active' && open.length > 0) {
      const next = open[0].id
      return { tool: 'relay_checkpoint', input: { features: [{ id: next, passes: true, evidence: `ran node check.js for ${next}: exit 0`, coverage: 'full' }], note: `${next} done` } }
    }
    // Each feature's review is over (it answered, or it was let go) before the head asks to finish.
    const reviewed = auditLines(kit, chainId, 400).filter(line => /^feature-review\.(passed|no-verdict) /.test(line))
    if (!['F001', 'F002'].every(id => reviewed.some(line => line.includes(`"${id}"`)))) return done
    if (chain.status === 'active' && chain.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return done
  }
  const started = await startChain(kit, [feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'] })], { start: { sources: '.relay/sets/demo.md' } })
  chainId = started.chainId
  await kit.say(started.agent.id, 'freeze the list')

  const failedFirst = await waitFor(() => chainOf(kit, chainId)?.pausedBy === 'review-failed' && chainOf(kit, chainId), 'the first final review to stop', 100000)
  check(failedFirst !== undefined, 'the first final review, asked and still silent, pauses the chain as review-failed', { status: chainOf(kit, chainId)?.status, review: chainOf(kit, chainId)?.review })
  equal(asked.mapping, 1, 'the mapping reviewer got the reminder once and answered')
  equal([asked.feature.F001, asked.feature.F002], [1, 1], 'each feature reviewer got the reminder once')
  equal(asked.final, { 1: 1 }, 'the first final reviewer got the reminder once')
  const audit = auditLines(kit, chainId, 400)
  const nudged = audit.filter(line => line.startsWith('review.nudged '))
  equal(nudged.length, 4, 'review.nudged is recorded once per reminder the reviewers received')
  check(audit.some(line => line.startsWith('mapping-review.passed')), 'the mapping review passed after its reminder', audit.filter(line => line.startsWith('mapping-review')))
  check(audit.some(line => line.startsWith('feature-review.passed') && line.includes('F001')), 'the review of F001 passed after its reminder')
  check(audit.some(line => line.startsWith('feature-review.no-verdict') && line.includes('F002')), 'the review of F002, still silent, ended without a 20-minute wait')
  check(!audit.some(line => line.startsWith('feature-review.timeout')), 'no feature review timed out')

  log('the person runs the review again from the panel')
  await kit.panel('restartReview', chainId)
  const delivered = await waitFor(() => chainOf(kit, chainId)?.status === 'awaiting_acceptance' && chainOf(kit, chainId), 'the second final review', 40000)
  check(delivered?.review?.outcome === 'passed', 'the second final review passed after its reminder', { status: chainOf(kit, chainId)?.status, review: chainOf(kit, chainId)?.review })
  equal(asked.final, { 1: 1, 2: 1 }, 'the second final reviewer got the reminder once and answered')
  log('audit', auditLines(kit, chainId, 400).map(line => line.split(' ')[0]).join(' '))
}
