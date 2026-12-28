// M15 on the real host: the person picked another model in the head than the Host's default for a new session. The
// worker the head delegates to, the successor it hands off to and the final reviewer all send their first request on
// the head's model. (1.15.0: every one of them ran on the Host default, silently.)
import { brief, chainOf, feature, featuresOf, firstText, lastText, startChain } from '../lib.mjs'

export const sources = ['M15']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 200

const MODELS = ['deepseek-flash', 'deepseek-v4-pro']

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const done = { text: 'done for this turn' }
  model.delay = 100
  model.fallback = () => done
  const { agent, chainId, dir } = await startChain(kit, [feature('F001'), feature('F002')])
  const fallback = agent.model.current()
  const chosen = { provider: fallback.provider, model: MODELS.find(id => id !== fallback.model) }
  agent.model.select(chosen)
  log('host default', fallback, 'head picks', chosen)

  const kindOf = (body) => {
    const first = firstText(kit, body)
    if (/<relay_review>/.test(first)) return 'reviewer'
    if (/<relay_delegation>/.test(first)) return 'worker'
    if (/<relay_handoff>/.test(first)) return 'successor'
    if (/HEAD-SESSION/.test(first)) return 'head'
    return undefined
  }
  const firstModel = {}
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  let phase = 'delegate'
  model.fallback = (body) => {
    const kind = kindOf(body)
    if (kind !== undefined && firstModel[kind] === undefined) firstModel[kind] = body.model
    const chain = chainOf(kit, chainId)
    if (kind === 'reviewer') {
      if (answered(body)) return done
      return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: F001 and F002 each map to their line of the plan', summary: 'the delivery matches the plan' } }
    }
    if (kind === 'worker') {
      if (answered(body)) return done
      return { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', passes: true, evidence: 'ran node check.js for F002: exit 0', coverage: 'full' }], note: 'F002 done' } }
    }
    if (kind === 'head' && phase === 'delegate') {
      if (chain.status === 'initializing') return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
      if (!chain.sessions.some(session => session.role === 'worker')) return { tool: 'relay_spawn', input: { features: ['F002'] } }
      return done
    }
    if (kind === 'successor') {
      const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
      if (open.some(item => item.id === 'F001')) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }], note: 'F001 done' } }
      if (open.length === 0 && chain.status === 'active' && chain.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    }
    return done
  }
  await kit.say(agent.id, 'HEAD-SESSION: freeze the list and delegate F002')
  check(await waitFor(() => featuresOf(kit, chainId).features.find(item => item.id === 'F002')?.passes === true, 'the worker passes F002', 60000), 'the worker passed F002')
  await waitFor(() => agent.status === 'idle', 'the head idle', 30000)
  phase = 'handoff'
  brief(dir, 'pass F001, then finish')
  log('handoff', await kit.panel('handoffNow', chainId).catch(error => ({ error: error.message })))
  const delivered = await waitFor(() => ['awaiting_acceptance', 'paused', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  check(delivered?.status === 'awaiting_acceptance', 'the successor finished and the final review ran', { status: chainOf(kit, chainId)?.status, pausedBy: chainOf(kit, chainId)?.pausedBy, lastError: chainOf(kit, chainId)?.lastError })
  log('first request models', firstModel)
  check(firstModel.head === chosen.model, 'the head itself runs on the model the person picked', firstModel.head)
  for (const kind of ['worker', 'successor', 'reviewer']) check(firstModel[kind] === chosen.model, `the ${kind}'s first request runs on the head's model, not the Host default ${fallback.model}`, firstModel[kind])
}
