// H06 (gate-11, native-08): PLAN.md is edited by hand while the head's goal drives rounds. The goal is paused and the
// locked chain stops spending rounds; once a human adopts the edit in the panel the goal resumes and the chain moves on.
// (1.15.0: the pause is made inside the session/event listener, refused, and never tried again: the head spends every
// round on a chain that refuses its writes, and after the adopt nothing resumes it.)
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, feature, featuresOf, playChain, startChain } from '../lib.mjs'

export const sources = ['H06']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 120

export default async (kit) => {
  const { model, check, waitFor, goal, sleep, log, engine } = kit
  const { agent, chainId, dir, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  // The head works without reporting: its goal keeps sending rounds.
  model.fallback = () => ({ text: 'looking around', delay: 300 })
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'starting' }])
  await kit.say(agent.id, 'go on with the features')
  check(await waitFor(() => goal(agent)?.phase === 'active' && goal(agent)?.activation === 'armed', 'an armed goal', 10000), 'the goal is armed')
  // Before the list is frozen PLAN.md is still being written: an edit then is no tamper, the freeze takes it in.
  check(await waitFor(() => chainOf(kit, chainId)?.status === 'active', 'the freeze', 20000), 'the list is frozen')
  await sleep(1500)
  // Where the tamper is found decides whether DSH takes the pause: read inside a session/event listener (a step
  // boundary), the change is refused. Who reads first is a race here, so DSH refuses the first pause as it does there.
  const goals = kit.ctx.get('goals')
  const pause = goals.pause.bind(goals)
  let refusals = 0
  goals.pause = (...args) => {
    if (refusals === 0) {
      refusals += 1
      throw new Error('session append cannot reenter while another append is being published')
    }
    return pause(...args)
  }
  appendFileSync(join(dir, 'PLAN.md'), '\nOne more line, typed by hand.\n')
  log('PLAN.md edited by hand')
  check(await waitFor(() => engine.guard.tamperOf(chainId) !== null, 'the tamper is found', 15000), 'the tamper was found')
  check(await waitFor(() => goal(agent)?.phase === 'paused', 'the goal pauses', 10000), 'the goal is paused after DSH refused the first try', { goal: goal(agent), refusals })
  await waitFor(() => agent.status === 'idle', 'idle', 15000)
  const before = kit.requestsOf(agent.id)
  await sleep(8000)
  const spent = kit.requestsOf(agent.id) - before
  check(spent === 0, 'the locked chain spent no rounds in 8 s', { spent })
  // A human adopts the edit; the head goes on with the features.
  playChain(kit, () => ({ chainId }))
  kit.panel('resolveTamper', chainId, 'adopt', 'my own edit')
  check(await waitFor(() => goal(agent)?.phase === 'active' && goal(agent)?.activation === 'armed', 'the goal resumes', 15000), 'adopting resumed the goal', goal(agent))
  check(await waitFor(() => featuresOf(kit, chainId).features.some(item => item.passes === true), 'a feature passes', 40000), 'the chain moves on: a feature passes')
}
