// H07, M19 (drive-4, drive-17): a person presses stop on the head and on a worker mid-round. Neither goes on by itself,
// and a plugin notice does not wake the stopped head. The person says something to the head: the held notice goes in
// with that turn, and once it is over the chain goes on (goal rounds again). 「继续」 pressed in the panel for the worker
// does the same for it. (1.15.0: the head answered once and stood still; a worker report woke a stopped session.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H07', 'M19']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 180

const NOTE = 'relay note for the stopped head: F003 report'

export default async (kit) => {
  const { model, check, waitFor, log, sleep, textOf } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
  const roleOf = body => isWorkerBody(body) ? 'worker' : 'head'
  model.fallback = (body) => {
    if (isReviewBody(body)) return { text: 'reviewed' }
    return { text: `${roleOf(body)}: working on it`, delay: 3000 }
  }
  const requests = (role, since) => model.requests.filter(record => !record.title && record.at > since && roleOf(record.body) === role)
  const resumed = sessionId => auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.resumed') && line.includes(sessionId) && line.includes('"why":"talk"')).length
  const isRound = record => textOf(record.body.messages.at(-1)?.content).includes('<goal_round>')
  const stop = sessionId => kit.ctx.get('sessionController').cancel({ sessionId })

  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F003'] } }, { text: 'F003 is with a worker; I go on with F001' }])
  await kit.say(agent.id, 'freeze the list and delegate F003')
  const workerId = await waitFor(() => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')?.sessionId, 'the worker', 40000)
  check(typeof workerId === 'string', 'F003 went to a worker')
  const worker = kit.ctx.agents.get(workerId)

  // Both mid-round: stop.
  const roundOf = sessionId => kit.events.some(event => event.session === sessionId && event.type === 'user/message' && event.data?.source?.kind === 'goal')
  check(await waitFor(() => roundOf(agent.id) && agent.status === 'running', 'the head in a goal round', 40000), 'the head works in a goal round')
  stop(agent.id)
  check(await waitFor(() => roundOf(workerId) && worker.status === 'running', 'the worker in a goal round', 40000), 'the worker works in a goal round')
  stop(workerId)
  await waitFor(() => agent.status === 'idle' && worker.status === 'idle', 'both stopped', 15000)
  const stoppedAt = Date.now()
  kit.engine.notifySession(agent.id, `<relay_note>\n${NOTE}\n</relay_note>`)
  await sleep(20000)
  check(requests('head', stoppedAt).length === 0 && requests('worker', stoppedAt).length === 0, 'neither stopped session goes on by itself, the notice wakes neither', { head: requests('head', stoppedAt).length, worker: requests('worker', stoppedAt).length })
  check(kit.goal(agent)?.activation !== 'armed' && kit.goal(worker)?.activation !== 'armed', 'both goals stay stopped', { head: kit.goal(agent), worker: kit.goal(worker) })
  log('goals after the stop', JSON.stringify(kit.goal(agent)), JSON.stringify(kit.goal(worker)))

  // The person speaks to the head: the held notice goes in with that turn, and after it the chain goes on.
  const spoke = Date.now()
  await kit.say(agent.id, 'what is the state of F001?')
  check(await waitFor(() => requests('head', spoke).some(record => JSON.stringify(record.body.messages).includes(NOTE)), 'the held notice', 30000), 'the held notice goes in with the person\'s turn')
  check(await waitFor(() => resumed(agent.id) > 0, 'the head\'s goal goes on', 40000), 'once that turn is over the head\'s goal goes on', kit.goal(agent))
  const after = Date.now()
  check(await waitFor(() => requests('head', after).some(isRound), 'a goal round of the head', 30000), 'the head works on in goal rounds')
  check(requests('worker', stoppedAt).length === 0, 'the worker is still stopped: nobody spoke to it', requests('worker', stoppedAt).length)

  // 「继续」 for the worker in the panel.
  const pressed = await kit.panel('continueWorker', chainId, workerId)
  log('continueWorker', JSON.stringify(pressed))
  check(pressed?.sent === true, 'the panel\'s 「继续」 reaches the worker', pressed)
  // E04b: 「继续」 resumes the worker's goal at the press (why "continue"), not only after that turn (why "talk").
  const goesOn = () => resumed(workerId) > 0 || auditLines(kit, chainId, 400).some(line => line.startsWith('goal.resumed') && line.includes(workerId) && line.includes('"why":"continue"'))
  check(await waitFor(goesOn, 'the worker\'s goal goes on', 40000), 'the worker\'s goal goes on', kit.goal(worker))
  const later = Date.now()
  check(await waitFor(() => requests('worker', later).some(isRound), 'a goal round of the worker', 30000), 'the worker works on in goal rounds')
  log('done', chainOf(kit, chainId).status)
}
