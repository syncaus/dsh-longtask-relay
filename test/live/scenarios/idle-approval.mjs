// H02 (gate-12): the head reports its only feature done, and the pass waits for a human to approve the verify command
// (the default). For 60 s the head spends at most 2 requests, is not handed off and raises no blocker. Once the human
// approves, the head's goal goes on, it reports F001 again and finishes, with no one speaking to it. (1.15.0: the
// goal kept sending rounds, 42 refused checkpoints in 43 s, and handed the chain off twice.)
import { quietWait } from '../chain-kit.mjs'
import { chainOf, startChain, feature, featuresOf } from '../lib.mjs'

export const sources = ['H02']
export const config = { requireCommandApproval: true, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001')])
  const unapproved = () => kit.engine.commandsOf(chainId, featuresOf(kit, chainId)).commands.filter(entry => !entry.approved)
  model.fallback = () => {
    const chain = chainOf(kit, chainId)
    // Told by its next round that the command is approved, the head reports F001 again.
    if (chain.status === 'active' && unapproved().length === 0 && featuresOf(kit, chainId).features.some(item => item.passes !== true)) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js: exit 0', coverage: 'full' }] } }
    if (chain.status === 'active' && featuresOf(kit, chainId).features.every(item => item.passes === true)) return { tool: 'relay_finish', input: { evidence: 'F001 passes; node check.js exits 0' } }
    return { text: 'F001 waits for a human to approve its verify command.' }
  }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js: exit 0', coverage: 'full' }] } }, { text: 'reported, waiting for the approval' }])
  await kit.say(agent.id, 'F001 is done, report it')
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  check(unapproved().length > 0, 'the pass waits for an approval')
  await quietWait(kit, { agent, chainId })
  kit.panel('approveCommands', chainId, unapproved().map(entry => entry.command))
  check(await waitFor(() => featuresOf(kit, chainId).features.every(item => item.passes === true), 'the pass', 30000), 'after the approval the head went on by itself and F001 passes')
  check(await waitFor(() => chainOf(kit, chainId).status !== 'active', 'the head finishes', 60000), 'after the approval the head went on and finished without anyone speaking', { status: chainOf(kit, chainId).status })
  log('done', chainOf(kit, chainId).status)
}
