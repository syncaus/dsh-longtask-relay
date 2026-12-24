// H02: the head's only feature passed with partial coverage and its finish is refused until a human accepts that.
// For 60 s the head spends at most 2 requests, is not handed off and raises no blocker. Once the human accepts the
// coverage the head finishes, with no one speaking to it. (1.15.0: 36 requests in 35 s, one handoff, then stuck.)
import { quietWait } from '../chain-kit.mjs'
import { chainOf, startChain, feature, featuresOf } from '../lib.mjs'

export const sources = ['H02']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001')])
  model.fallback = () => {
    const chain = chainOf(kit, chainId)
    const accepted = featuresOf(kit, chainId).features.every(item => item.coverage === 'full' || item.acceptedBy === 'human')
    if (chain.status === 'active' && accepted) return { tool: 'relay_finish', input: { evidence: 'F001 passes and its coverage is accepted' } }
    return { text: 'The finish waits for a human to accept the partial coverage of F001.' }
  }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
    { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js: exit 0', coverage: 'partial', rest: { what: 'windows', kind: 'deferred', ref: 'issue 1' } }] } },
    { tool: 'relay_finish', input: { evidence: 'all pass' } },
    { text: 'the finish waits for the coverage' },
  ])
  await kit.say(agent.id, 'report F001 and finish')
  check(await waitFor(() => featuresOf(kit, chainId).features[0].passes === true, 'the pass', 20000), 'F001 passed with partial coverage')
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  await quietWait(kit, { agent, chainId })
  kit.panel('acceptCoverage', chainId, 'F001', true)
  check(await waitFor(() => chainOf(kit, chainId).status !== 'active', 'the head finishes', 60000), 'after the acceptance the head finished without anyone speaking', { status: chainOf(kit, chainId).status })
  log('done', chainOf(kit, chainId).status)
}
