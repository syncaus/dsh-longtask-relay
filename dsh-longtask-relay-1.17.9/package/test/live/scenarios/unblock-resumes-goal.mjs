// H06 (gate-3): the head raises a blocker and its goal stops. (1) A human clears it in the panel while DSH refuses the
// first resume: the plugin's "resume this goal" mark stays, a later try resumes it, and the goal drives rounds again.
// (2) With the blocker raised the host restarts; the human clears it in the panel and then talks to the head, whose first
// evaluation runs at a step boundary: the goal resumes and goes on. (1.15.0: the resume is made inside the session/event
// listener and refused; the mark was cleared first, so nothing tries again and the goal stays stopped.)
import { turn } from '../chain-kit.mjs'
import { chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H06']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 120

const block = action => ({ tool: 'relay_checkpoint', input: { blocked: true, blocker: { kind: 'external', who: 'human', action }, note: 'blocked' } })
const goalRounds = (kit, sessionId, since) => kit.model.requests.filter(record => record.session === sessionId && record.at >= since && kit.textOf(record.body.messages.at(-1)?.content).includes('<goal_round>')).length

export const phases = [
  async (kit) => {
    const { model, check, waitFor, goal, save, sleep, log, ctx } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
    model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, block('grant access to the staging box'), { text: 'blocked, waiting' }])
    check(await turn(kit, agent, 'deploy to staging'), 'the head raised its blocker')
    check(await waitFor(() => goal(agent)?.phase !== 'active', 'the goal stops', 10000), 'the goal stopped for the blocker', goal(agent))
    check(chainOf(kit, chainId).goalPausedByRelay != null, 'the plugin marked it for resuming')
    // DSH refuses the first resume.
    const goals = ctx.get('goals')
    const resume = goals.resume
    let refused = 0
    goals.resume = function (...args) {
      if (refused === 0) { refused += 1; throw new Error('session append cannot reenter while another append is being published') }
      return resume.apply(this, args)
    }
    model.fallback = () => ({ text: 'working again', delay: 200 })
    const since = Date.now()
    kit.panel('clearBlocker', chainId, 'access granted')
    const resumed = await waitFor(() => goal(agent)?.phase === 'active' && goal(agent)?.activation === 'armed', 'the goal resumes', 20000)
    goals.resume = resume
    check(refused === 1, 'DSH refused the first resume', { refused })
    check(resumed === true, 'a later try resumed the goal', goal(agent))
    check(await waitFor(() => goalRounds(kit, agent.id, since) > 0, 'a goal round', 15000), 'the goal drives rounds again')
    log('goal rounds since the clear', goalRounds(kit, agent.id, since))
    // Phase 2 starts from a raised blocker: the head raises one at its next round.
    let blocked = false
    model.fallback = (body) => {
      if (!blocked && !/session_retired/.test(kit.textOf(body.messages.at(-1)?.content))) { blocked = true; return block('grant access to production') }
      return { text: 'blocked again' }
    }
    check(await waitFor(() => chainOf(kit, chainId).blocker?.action === 'grant access to production', 'the second blocker', 20000), 'the head raised another blocker')
    const head = chainOf(kit, chainId).currentSessionId
    const live = ctx.agents.get(head)
    check(await waitFor(() => goal(live)?.phase !== 'active' && live.status === 'idle', 'the goal stops', 15000), 'the goal stopped again', goal(live))
    await sleep(500)
    save({ head, chainId })
  },
  async (kit) => {
    const { model, check, waitFor, goal, load, log, ctx } = kit
    const { head, chainId } = load()
    check(ctx.agents.get(head) === undefined, 'after the restart the head is not loaded yet')
    kit.panel('clearBlocker', chainId, 'production access granted')
    model.fallback = () => ({ text: 'working after the restart', delay: 200 })
    const since = Date.now()
    await kit.say(head, 'go ahead now')
    const agent = await waitFor(() => ctx.agents.get(head), 'the head loads', 15000)
    const resumed = await waitFor(() => goal(agent)?.phase === 'active' && goal(agent)?.activation === 'armed', 'the goal resumes', 20000)
    check(resumed === true, 'the goal resumed after the human talked to the head', goal(agent))
    check(chainOf(kit, chainId).goalPausedByRelay == null, 'the resume mark went with the resume')
    check(await waitFor(() => goalRounds(kit, head, since) > 0, 'a goal round', 15000), 'the goal drives rounds again')
    log('goal rounds since the restart', goalRounds(kit, head, since))
  },
]
