// M03, M04 (gate-14, gate-15, drive-23, notify-15): a cluster chain in planning reaches maxChainTokens while its head works
// and a message the user queued waits for the next turn. The plugin stops the head with a budget blocker that says why
// (the chain stays planning), and the queued message is not dropped: once the cap is raised and the blocker cleared, the
// model has it. (1.15.0: the cancel cleared the inbox, and a planning chain got no blocker: only "stopped".)
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['M03', 'M04']
export const config = { requireCommandApproval: false, featureReview: false, maxChainTokens: 8000 }
export const timeout = 120

const QUEUED = 'QUEUED-README: also check the README links'

export default async (kit) => {
  const { model, check, waitFor, engine, sleep, log } = kit
  const { agent, chainId } = await startChain(kit, [feature('F001')], { cluster: true, tag: 'BUDGET-PLAN' })
  check(chainOf(kit, chainId)?.status === 'planning', 'a cluster chain in planning', chainOf(kit, chainId)?.status)
  // The planning head works step after step; each answer reports 1020 tokens, so the cap is passed within a few steps.
  model.fallback = () => ({ tool: 'relay_status', input: {}, delay: 700 })
  await kit.say(agent.id, 'BUDGET-PLAN: work out the groups')
  check(await waitFor(() => agent.status !== 'idle', 'the planning turn', 10000), 'the head works')
  await sleep(800)
  await kit.say(agent.id, QUEUED)
  const blocker = await waitFor(() => chainOf(kit, chainId)?.blocker, 'the budget blocker', 60000)
  const stoppedAt = Date.now()
  model.fallback = () => ({ text: 'noted', delay: 300 })
  check(blocker?.kind === 'external' && blocker.budget === true && /maxChainTokens/.test(blocker.action) && /调整预算/.test(blocker.action), 'a budget blocker that says why', blocker)
  check(chainOf(kit, chainId)?.status === 'planning', 'the chain stays planning', chainOf(kit, chainId)?.status)
  check(auditLines(kit, chainId, 400).some(line => line.startsWith('chain.budget-stopped')), 'the head was stopped at the cap', auditLines(kit, chainId, 400).slice(-8))
  check(await waitFor(() => agent.status === 'idle', 'the head stops', 20000), 'the head is idle')
  // The human raises the cap and clears the blocker; the next turn goes with what was queued.
  engine.config = { ...engine.config, maxChainTokens: 10_000_000 }
  kit.panel('clearBlocker', chainId)
  check(chainOf(kit, chainId)?.blocker == null, 'the blocker is cleared')
  await kit.say(agent.id, 'BUDGET-PLAN: the cap is raised, go on')
  const seen = await waitFor(() => model.requests.some(record => record.session === agent.id && JSON.stringify(record.body.messages).includes('QUEUED-README')), 'the queued message reaches the model', 30000)
  check(seen, 'the message queued before the stop reaches the model', model.requests.filter(record => record.session === agent.id).slice(-3).map(record => kit.textOf(record.body.messages.at(-1)?.content).slice(0, 200)))
  log('requests after the stop', model.requests.filter(record => record.session === agent.id && record.at >= stoppedAt).length)
}
