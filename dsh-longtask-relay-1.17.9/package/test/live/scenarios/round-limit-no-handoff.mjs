// H02: with automatic handoff off, a head that still has work uses up its goal rounds (3 here). The chain shows one
// to-do that says what to do (press 「立即交接」 in the relay panel); a person only asking the head a question does not
// hand it off; doing what the to-do says hands the chain to a successor, the to-do goes away and the work goes on.
// (1.15.0: the to-do told the person to resume the goal, which DSH refuses once its rounds are used up.)
import { brief, chainOf, feature, featuresOf, playChain, startChain } from '../lib.mjs'

export const sources = ['H02']
export const config = { autoHandoff: false, goalRoundsPerHandoff: 3, requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log, sleep } = kit
  const { agent, chainId, dir, isHead } = await startChain(kit, [feature('F001')])
  brief(dir, 'pass F001')
  playChain(kit, () => ({ chainId }))
  const successor = model.fallback
  model.fallback = body => isHead(body) ? { text: 'I am thinking about F001.' } : successor(body)
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'frozen, now thinking' }])
  await kit.say(agent.id, 'freeze the list and work on F001')
  check(await waitFor(() => (chainOf(kit, chainId).blocker?.action ?? '').includes('立即交接'), 'the to-do', 60000), 'out of rounds, the chain shows a to-do naming 「立即交接」', { blocker: chainOf(kit, chainId).blocker, goal: kit.goal(agent) })
  const todo = chainOf(kit, chainId).blocker
  log('to-do', todo?.kind, todo?.action)
  check(!/Resume or clear the goal/.test(todo?.action ?? ''), 'the to-do does not send the person to resume a goal DSH would refuse', todo)
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)

  // A person asks the head a question: it answers, nothing hands the chain off.
  await kit.say(agent.id, 'what are you doing?')
  await waitFor(() => agent.status !== 'idle', 'the question turn starts', 5000)
  await waitFor(() => agent.status === 'idle', 'the question turn ends', 20000)
  await sleep(8000)
  check(chainOf(kit, chainId).currentSessionId === agent.id && (chainOf(kit, chainId).handoffCount ?? 0) === 0, 'a question alone does not hand the chain off', { head: chainOf(kit, chainId).currentSessionId, handoffs: chainOf(kit, chainId).handoffCount })

  // Doing what the to-do says.
  const result = await kit.panel('handoffNow', chainId)
  log('handoffNow', JSON.stringify(result).slice(0, 300))
  check(await waitFor(() => chainOf(kit, chainId).currentSessionId !== agent.id, 'the handoff', 30000), 'pressing 「立即交接」 handed the chain to a successor', { result, head: chainOf(kit, chainId).currentSessionId })
  check(await waitFor(() => !(chainOf(kit, chainId).blocker?.action ?? '').includes('立即交接'), 'the to-do goes', 15000), 'the to-do went away', chainOf(kit, chainId).blocker)
  check(await waitFor(() => featuresOf(kit, chainId).features.every(item => item.passes === true), 'the successor passes F001', 60000), 'the successor went on with the work', { status: chainOf(kit, chainId).status, features: featuresOf(kit, chainId).features })
  log('done', chainOf(kit, chainId).status)
}
