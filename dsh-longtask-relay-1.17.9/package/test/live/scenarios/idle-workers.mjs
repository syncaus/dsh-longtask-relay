// H02 (cluster-01, drive-6): the head delegated both features and only waits for its workers. For 60 s it spends at
// most 2 requests, is not handed off, raises no blocker, and its workers are neither cancelled nor marked interrupted.
// Once the workers pass their features the head goes on by itself and finishes. (1.15.0: the goal ran its 16 rounds in
// seconds, its round limit became a "waits for a human" blocker that paused the chain and cancelled both workers.)
import { isWorkerBody, quietWait, requestsSince, workerFeature } from '../chain-kit.mjs'
import { chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H02']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  let release = false
  const told = new Set()
  model.fallback = (body) => {
    if (isWorkerBody(body)) {
      const id = workerFeature(body)
      if (!release || told.has(id)) return { text: `working on ${id}`, delay: 25000 }
      told.add(id)
      return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' }], note: `${id} done` } }
    }
    const chain = chainOf(kit, chainId)
    if (chain.status === 'active' && release && told.size === 2) return { tool: 'relay_finish', input: { evidence: 'both features pass; node check.js exits 0' } }
    return { text: 'Both features are with the workers; I wait for their report.' }
  }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F001'] } }, { tool: 'relay_spawn', input: { features: ['F002'] } }, { text: 'delegated both, waiting' }])
  await kit.say(agent.id, 'delegate both features')
  check(await waitFor(() => chainOf(kit, chainId).sessions.filter(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer').length === 2, 'both workers', 40000), 'both features went to workers')
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  const workers = chainOf(kit, chainId).sessions.filter(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer').map(item => item.sessionId)
  await quietWait(kit, { agent, chainId, workers })
  release = true
  const since = Date.now()
  check(await waitFor(() => chainOf(kit, chainId).status !== 'active', 'the head finishes', 90000), 'with the workers back, the head went on and finished without anyone speaking', { status: chainOf(kit, chainId).status })
  log('head requests after the workers reported', requestsSince(kit, agent.id, since))
}
