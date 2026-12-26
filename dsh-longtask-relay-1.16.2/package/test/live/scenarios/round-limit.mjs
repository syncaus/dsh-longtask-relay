// H02: a head that still has work uses up its goal rounds (3 here) with automatic handoff on. The chain goes straight
// to a successor with fresh rounds: no "waits for a human" blocker shows up even for a moment, the chain is never
// paused, decisions.md records no blocker and the audit no goal-blocked pause. The successor passes the feature.
// (1.15.0: the round limit became an external blocker that paused the chain; only a leftover cooldown timer, if any,
// handed it off.)
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, brief, chainOf, feature, featuresOf, playChain, startChain } from '../lib.mjs'

export const sources = ['H02']
export const config = { autoHandoff: true, goalRoundsPerHandoff: 3, requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, dir, isHead } = await startChain(kit, [feature('F001')])
  brief(dir, 'pass F001')
  playChain(kit, () => ({ chainId }))
  const successor = model.fallback
  // The first head only talks: its goal spends its rounds on text. Every other session plays its role.
  model.fallback = body => isHead(body) ? { text: 'I am thinking about F001.' } : successor(body)
  const seen = { statuses: new Set(), blockers: [] }
  const watch = setInterval(() => {
    const chain = chainOf(kit, chainId)
    if (chain === undefined) return
    seen.statuses.add(chain.status)
    if (chain.blocker) seen.blockers.push(chain.blocker.action)
  }, 50)
  try {
    model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'frozen, now thinking' }])
    await kit.say(agent.id, 'freeze the list and work on F001')
    check(await waitFor(() => chainOf(kit, chainId).currentSessionId !== agent.id, 'the handoff', 90000), 'out of rounds, the chain went to a successor', { head: chainOf(kit, chainId).currentSessionId, goal: kit.goal(agent) })
    const goal = kit.goal(agent)
    log('the old head\'s goal', goal?.phase, goal?.blockedReason?.code, goal?.maxGoalRounds)
    check(await waitFor(() => featuresOf(kit, chainId).features.every(item => item.passes === true), 'the successor passes F001', 60000), 'the successor went on with the work', featuresOf(kit, chainId).features)
  } finally {
    clearInterval(watch)
  }
  const chain = chainOf(kit, chainId)
  check(seen.blockers.length === 0, 'no blocker showed up, not even for a moment', seen.blockers.slice(0, 3))
  check(!seen.statuses.has('paused'), 'the chain was never paused', [...seen.statuses])
  check((chain.handoffCount ?? 0) >= 1, 'a handoff was counted', { handoffs: chain.handoffCount })
  const decisions = readFileSync(join(dir, 'decisions.md'), 'utf8')
  check(!decisions.includes('blocked (external'), 'decisions.md records no blocker', decisions.slice(-600))
  const audit = auditLines(kit, chainId)
  check(!audit.some(line => line.includes('goal-blocked')), 'the audit has no goal-blocked pause', audit.filter(line => line.includes('goal')).slice(-5))
  check(audit.some(line => line.includes('goal-rounds')), 'the audit names the round limit as the handoff reason', audit.slice(-8))
  log('done', chain.status, 'handoffs', chain.handoffCount)
}
