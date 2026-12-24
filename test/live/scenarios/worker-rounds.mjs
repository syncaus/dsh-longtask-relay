// H07 (cluster-03, notify-3): a worker uses up its goal rounds (goalRoundsPerHandoff 3 here) with its features open; DSH's
// round driver blocks the goal (round-limit). The plugin gives it 3 more and it goes on, twice; the third time, nothing of
// its having passed, its features go back to the head, which is told and delegates them again. A person stops the new
// worker in its last round; 「继续」 in the panel gives its goal more rounds, and it goes on round after round, not for one
// request. (1.15.0: the goal stayed blocked, nobody was told, and 「继续」 got one model call.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H07']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 3 }
export const timeout = 240

export default async (kit) => {
  const { model, check, waitFor, log, sleep, textOf } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  const state = { second: false, respawned: false, slowAt: 0 }
  const last = body => textOf(body.messages.at(-1)?.content)
  const roleOf = body => isWorkerBody(body) ? 'worker' : 'head'
  model.fallback = (body) => {
    if (isReviewBody(body)) return { text: 'reviewed' }
    const role = roleOf(body)
    if (role === 'head' && last(body).includes('<relay_worker_out_of_rounds>') && !state.respawned) {
      state.respawned = true
      return { tool: 'relay_spawn', input: { features: ['F001', 'F002'] } }
    }
    // The new worker's last round runs long, so that a person can stop it in the middle.
    if (role === 'worker' && state.second && state.slowAt === 0 && /Round: 3\/3/.test(last(body))) {
      state.slowAt = Date.now()
      return { text: 'worker: a long step', delay: 20000 }
    }
    return { text: `${role}: working on it`, delay: 300 }
  }
  const isRound = record => last(record.body).includes('<goal_round>')
  const workerRequests = since => model.requests.filter(record => !record.title && record.at > since && roleOf(record.body) === 'worker')
  const audit = () => auditLines(kit, chainId, 600)
  const workers = () => chainOf(kit, chainId).sessions.filter(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')

  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F001', 'F002'] } }, { text: 'F001 and F002 are with a worker' }])
  const t0 = Date.now()
  await kit.say(agent.id, 'freeze the list and delegate both features')
  const firstId = await waitFor(() => workers()[0]?.sessionId, 'the worker', 40000)
  check(typeof firstId === 'string', 'both features went to a worker')
  const first = kit.ctx.agents.get(firstId)

  // Out of rounds twice: more rounds each time, and it goes on.
  const extended = () => audit().filter(line => line.startsWith('goal.resumed') && line.includes(firstId) && line.includes('"why":"round-limit"')).length
  check(await waitFor(() => extended() >= 2, 'two extensions', 60000), 'the worker\'s goal got more rounds twice', audit().filter(line => line.startsWith('goal.')))
  log('first worker goal', JSON.stringify(kit.goal(first)))
  // The third time: its features go back to the head, which is told.
  const returned = () => audit().find(line => line.startsWith('delegation.returned') && line.includes(firstId) && line.includes('"why":"rounds"'))
  check(await waitFor(() => returned(), 'the features go back', 60000), 'after two extensions with nothing passing its features go back to the head', audit().slice(-12))
  check(kit.goal(first)?.phase === 'blocked' && kit.goal(first)?.maxGoalRounds === 9, 'no third extension: 3 + 3 + 3 rounds', kit.goal(first))
  const rounds = workerRequests(t0).filter(isRound).length
  log('first worker goal rounds asked', rounds)
  check(rounds >= 9, 'it worked all nine rounds', rounds)
  check(await waitFor(() => chainOf(kit, chainId).sessions.find(item => item.sessionId === firstId)?.retiredAt, 'the worker retired', 20000), 'the worker is retired')
  check(await waitFor(() => model.requests.some(record => roleOf(record.body) === 'head' && last(record.body).includes('<relay_worker_out_of_rounds>')), 'the head told', 30000), 'the head is told')
  state.second = true

  // The head delegates them again; a person stops the new worker in its last round.
  const secondId = await waitFor(() => workers().find(item => item.sessionId !== firstId)?.sessionId, 'the second worker', 40000)
  check(typeof secondId === 'string', 'the head delegated them again')
  const second = kit.ctx.agents.get(secondId)
  check(await waitFor(() => state.slowAt > 0, 'the last round', 60000), 'the new worker reached its last round')
  await sleep(1000)
  kit.ctx.get('sessionController').cancel({ sessionId: secondId })
  check(await waitFor(() => second.status === 'idle', 'stopped', 15000), 'the person stopped it')
  const stoppedAt = Date.now()
  await sleep(10000)
  check(workerRequests(stoppedAt).length === 0, 'a stopped worker does not go on by itself', workerRequests(stoppedAt).length)
  const stopped = kit.goal(second)
  log('stopped goal', JSON.stringify(stopped))
  check(stopped?.activation !== 'armed' && stopped?.roundsStarted >= stopped?.maxGoalRounds, 'its goal is stopped with no round left', stopped)

  // 「继续」 in the panel: round after round.
  const pressedAt = Date.now()
  const pressed = await kit.panel('continueWorker', chainId, secondId)
  log('continueWorker', JSON.stringify(pressed))
  check(pressed?.sent === true, 'the panel\'s 「继续」 reaches the worker', pressed)
  check(await waitFor(() => workerRequests(pressedAt).filter(isRound).length >= 3, 'three goal rounds after the press', 60000), 'the worker goes on round after round, not for one request', { asked: workerRequests(pressedAt).length, goal: kit.goal(second) })
  check(kit.goal(second)?.maxGoalRounds > stopped.maxGoalRounds, 'its goal got more rounds', kit.goal(second))
  check(audit().some(line => line.startsWith('goal.resumed') && line.includes(secondId) && line.includes('"why":"continue"')), 'the audit says 「继续」 resumed it')
  log('done', chainOf(kit, chainId).status)
}
