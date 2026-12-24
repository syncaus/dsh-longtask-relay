// M04 (gate-15, notify-15): the final review reaches maxChainTokens while its reviewer is idle (its first turn ended
// without a verdict; the usage is read as it goes idle). The review stops as review-failed with a budget blocker that
// says why, and the reviewer runs no next round. Running the review again under the same cap is refused with the reason
// and opens no reviewer; with the cap raised it runs and settles the chain. (1.15.0: the cancel skipped an idle reviewer,
// no blocker said why, and a review started again was opened only to be stopped.)
import { frozenChain, isReviewBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, lastText } from '../lib.mjs'

export const sources = ['M04']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: true, requireHumanFinish: true, maxChainTokens: 10_000_000, goalRoundsPerHandoff: 200 }
export const timeout = 150

const reviewers = chain => (chain?.sessions ?? []).filter(entry => entry.role === 'reviewer' && typeof entry.featureReview !== 'string')

export default async (kit) => {
  const { model, check, waitFor, engine, log, sleep } = kit
  const { agent, chainId } = await frozenChain(kit, [feature('F001')], { tag: 'BUDGET-REVIEW' })
  let verdicts = false
  model.fallback = (body) => {
    if (isReviewBody(body)) {
      if (/tool_result/.test(lastText(kit, body)) && /"ok":\s*true/.test(lastText(kit, body))) return { text: 'reviewed' }
      if (!verdicts) return { text: 'reviewer: read the plan, the verdict comes next', usage: { input_tokens: 4_000_000, output_tokens: 20 } }
      return { tool: 'relay_review', input: { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' }], requirementsCheck: 'PLAN.md: the demo feature maps to F001, read in check.js', summary: 'the delivery matches the plan' } }
    }
    const chain = chainOf(kit, chainId)
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain?.status === 'active' && open.length > 0) return { tool: 'relay_checkpoint', input: { features: [{ id: open[0].id, passes: true, evidence: `ran node check.js for ${open[0].id}: exit 0`, coverage: 'full' }] } }
    if (chain?.status === 'active') return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return { text: 'head: waiting', delay: 2500 }
  }
  await kit.say(agent.id, 'BUDGET-REVIEW: pass the feature and finish')
  check(await waitFor(() => reviewers(chainOf(kit, chainId)).length > 0, 'the final reviewer', 60000), 'the final review opens')
  // The cap now sits between what was used and the reviewer's first turn.
  engine.config = { ...engine.config, maxChainTokens: (chainOf(kit, chainId).tokens ?? 0) + 2_000_000 }
  const stopped = await waitFor(() => chainOf(kit, chainId)?.pausedBy === 'review-failed' && chainOf(kit, chainId), 'the review stopped', 60000)
  const first = reviewers(chainOf(kit, chainId))[0]
  const asked = model.requests.filter(record => record.session === first?.sessionId).length
  check(stopped?.status === 'paused' && /maxChainTokens/.test(stopped.lastError ?? ''), 'the review stops as review-failed, its reason the cap', { status: stopped?.status, pausedBy: stopped?.pausedBy, lastError: stopped?.lastError, audit: auditLines(kit, chainId, 400).slice(-8) })
  check(stopped?.blocker?.budget === true && /maxChainTokens/.test(stopped.blocker.action), 'a budget blocker that says why', stopped?.blocker)
  check(auditLines(kit, chainId, 400).some(line => line.startsWith('review.failed') && line.includes('"budget":true')), 'the audit says the budget stopped the review')
  await sleep(3000)
  const later = model.requests.filter(record => record.session === first?.sessionId).length
  check(first?.retiredAt != null && later === asked, 'the reviewer runs no next round after the stop', { retired: first?.retiredAt, asked, later })
  // Again under the same cap: refused with the reason, and no reviewer opened only to be stopped.
  const before = reviewers(chainOf(kit, chainId)).length
  let refused
  try { await kit.panel('restartReview', chainId) } catch (error) { refused = error.message }
  check(/没有重新评审/.test(refused ?? '') && /maxChainTokens/.test(refused ?? ''), 'running the review again first says why it is refused', refused)
  await sleep(1500)
  check(reviewers(chainOf(kit, chainId)).length === before && chainOf(kit, chainId)?.status === 'paused', 'no reviewer is opened', { reviewers: reviewers(chainOf(kit, chainId)).length, before, status: chainOf(kit, chainId)?.status })
  // The cap raised: the review runs again, the budget blocker goes, and the verdict settles the chain.
  engine.config = { ...engine.config, maxChainTokens: 100_000_000 }
  verdicts = true
  await kit.panel('restartReview', chainId)
  check(chainOf(kit, chainId)?.blocker == null, 'the budget blocker is cleared once the review runs again', chainOf(kit, chainId)?.blocker)
  const settled = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, chainId)?.status), 'the review settles', 60000)
  check(settled, 'the review runs again and settles the chain', { status: chainOf(kit, chainId)?.status, audit: auditLines(kit, chainId, 400).slice(-8) })
  log('audit', auditLines(kit, chainId, 400).slice(-12).map(line => line.split(' ')[0]).join(' '))
}
