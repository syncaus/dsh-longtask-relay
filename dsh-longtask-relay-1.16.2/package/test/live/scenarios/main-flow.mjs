// The main flow on the real host: a person asks for a chain, its head passes three features one by one, the final review
// passes, and the person accepts the delivery in the panel. The chain ends done.
import { auditLines, chainOf, feature, playChain, startChain } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 150

export default async (kit) => {
  const { model, log, waitFor, check, equal } = kit
  let chainId
  playChain(kit, () => ({ chainId }))
  model.delay = 200
  const started = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
  chainId = started.chainId
  const { agent } = started
  // Nobody says anything more: the goal service drives the head's next rounds.
  const delivered = await waitFor(() => ['awaiting_acceptance', 'done', 'paused'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  check(delivered?.status === 'awaiting_acceptance', 'the chain waits for the person\'s acceptance', { status: delivered?.status, pausedBy: delivered?.pausedBy, lastError: delivered?.lastError })
  check(delivered?.review?.outcome === 'passed', 'the final review passed', delivered?.review)
  if (delivered?.status === 'awaiting_acceptance') {
    const accepted = await kit.panel('acceptChain', chainId)
    equal(accepted?.status, 'done', 'accepting in the panel finishes the chain')
  }
  equal(chainOf(kit, chainId)?.status, 'done', 'the chain is done')
  check(kit.requestsOf(agent.id) > 0, 'the head\'s model requests are counted', { head: kit.requestsOf(agent.id), all: model.requests.length })
  log('audit', auditLines(kit, chainId, 400).map(line => line.split(' ')[0]).join(' '))
}
