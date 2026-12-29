// DSH #8 Q1 on the real host: the model chosen for reviews fails in the middle of a feature review (the provider answers
// with an error the host does not retry). The feature is reviewed again on the head's model, the chain goes on to its end
// without a person, one to-do says so, and the provider's own words are nowhere on the chain.
import { auditLines, chainOf, feature, firstText, playChain, startChain } from '../lib.mjs'

export const sources = ['DSH #8 Q1']
export const config = { requireCommandApproval: false, requireHumanFinish: false }
export const timeout = 200

const MODELS = ['deepseek-flash', 'deepseek-v4-pro']
const SECRET = 'account 4711 may not use this model'

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const state = {}
  const { agent, chainId } = await startChain(kit, [feature('F001')])
  state.chainId = chainId
  const own = agent.model.current()
  const strong = MODELS.find(id => id !== own.model)
  // As the settings page would leave it; delivery-walk.mjs goes through the page.
  kit.engine.config.reviewModel = `${own.provider}/${strong}`
  playChain(kit, () => state)
  const played = model.fallback
  const reviews = []
  model.fallback = (body) => {
    const first = firstText(kit, body)
    if (/<relay_feature_review>|<relay_review>/.test(first)) {
      reviews.push(`${/<relay_feature_review>/.test(first) ? 'feature' : 'final'}:${body.model}`)
      if (body.model === strong) return { error: { status: 400, type: 'invalid_request_error', message: SECRET } }
    }
    const step = played(body)
    // As a model reading its tool results would, the head finishes once the feature's review answered.
    return step.tool === 'relay_finish' && !auditLines(kit, chainId).some(line => line.startsWith('feature-review.passed')) ? { text: 'waiting for the review', delay: 3000 } : step
  }
  await kit.say(agent.id, 'HEAD-SESSION: go on')
  const done = await waitFor(() => chainOf(kit, chainId)?.status === 'done', 'the chain done', 150000)
  log('reviews', reviews)
  const chain = chainOf(kit, chainId)
  check(done === true, 'the chain finished without a person', { status: chain.status, pausedBy: chain.pausedBy, lastError: chain.lastError, sessions: chain.sessions.map(session => `${session.role} ${session.retireReason ?? '-'}`) })
  check(reviews[0] === `feature:${strong}`, 'the feature review started on the chosen model', reviews)
  check(reviews.includes(`feature:${own.model}`) && reviews.includes(`final:${own.model}`), 'both reviews then ran on the head\'s model', reviews)
  check(reviews.filter(entry => entry.endsWith(`:${strong}`)).every(entry => entry.startsWith('feature')), 'the final review did not try the failed model again', reviews)
  const { inbox } = await kit.panel('listChains')
  const told = inbox.filter(item => item.chainId === chainId)
  check(told.length === 1 && told[0].kind === 'review-model', 'one to-do says the review model could not be used', told)
  check(!JSON.stringify([chain, kit.engine.audit(chainId, 1000), inbox]).includes(SECRET), 'the provider\'s own words are not kept on the chain')
  await kit.panel('dismissReviewModelFault', chainId)
  check((await kit.panel('listChains')).inbox.every(item => item.chainId !== chainId), 'dismissing it clears the to-do')
}
