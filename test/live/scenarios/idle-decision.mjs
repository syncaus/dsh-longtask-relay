// H02: the head asks a human to choose (a decision blocker with options) and has nothing else to do. For 60 s it
// spends at most 2 requests, is not handed off, and no blocker of the plugin's replaces its question. Once the human
// picks an option the head goes on, passes its feature and finishes. (1.15.0: 39 requests in 45 s, two handoffs.)
import { quietWait } from '../chain-kit.mjs'
import { chainOf, startChain, feature, featuresOf } from '../lib.mjs'

export const sources = ['H02']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log, textOf } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001')])
  model.fallback = (body) => {
    const chain = chainOf(kit, chainId)
    const answered = body.messages.some(message => textOf(message.content).includes('<relay_blocker_answer>'))
    if (!answered) return { text: 'I wait for the person to decide the currency in the relay panel.' }
    if (chain.status === 'active' && featuresOf(kit, chainId).features.some(item => item.passes !== true)) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js: exit 0', coverage: 'full' }] } }
    if (chain.status === 'active') return { tool: 'relay_finish', input: { evidence: 'F001 passes; node check.js exits 0' } }
    return { text: 'done' }
  }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_checkpoint', input: { note: 'need a choice', blocker: { kind: 'decision', who: 'human', action: 'Which currency?', options: ['CNY', 'USD'], recommend: { option: 1, why: 'the market' } } } }, { text: 'asked, waiting' }])
  await kit.say(agent.id, 'ask which currency')
  check(await waitFor(() => chainOf(kit, chainId).blocker?.kind === 'decision', 'the question', 20000), 'the head asked its question')
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  await quietWait(kit, { agent, chainId })
  check(chainOf(kit, chainId).blocker?.kind === 'decision', 'its own question still stands', chainOf(kit, chainId).blocker)
  kit.panel('answerBlocker', chainId, null, 0)
  check(await waitFor(() => chainOf(kit, chainId).status !== 'active', 'the head finishes', 60000), 'after the answer the head went on and finished', { status: chainOf(kit, chainId).status })
  log('done', chainOf(kit, chainId).status)
}
