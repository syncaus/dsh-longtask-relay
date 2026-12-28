// H07 (drive-4): the model service fails the head's and a worker's requests until DSH's own retries give up and their
// turns end on the error; the round driver disarms both goals. The plugin resumes each after the backoff (stallMinutes
// 1 here, so a minute), not before, with no blocker. A credential error (the worker) and a balance error (the head) wait
// for a human at once: a blocker the panel and the Feishu bot list as a to-do; cleared, each goes on. One failed turn
// more than the retries also waits for a human (the count of the earlier failures is set, not waited for: 1+2+5+15
// minutes). (1.15.0: after the error 0 steps, no blocker, no to-do, nothing in the audit.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'
import { waitingItems } from '../../../lib/inbox.js'

export const sources = ['H07']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, stallMinutes: 1, goalRoundsPerHandoff: 200 }
export const timeout = 330

const ERRORS = {
  server: { error: { status: 503, type: 'overloaded_error', message: 'the provider is overloaded' } },
  quota: { error: { status: 402, type: 'invalid_request_error', message: 'Insufficient Balance' } },
  auth: { error: { status: 401, type: 'authentication_error', message: 'invalid api key' } },
  bad: { error: { status: 400, type: 'invalid_request_error', message: 'the request is malformed' } },
}

export default async (kit) => {
  const { model, check, waitFor, log, sleep, engine } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
  const modes = { head: 'server', worker: 'server' }
  const roleOf = body => isWorkerBody(body) ? 'worker' : 'head'
  model.fallback = (body) => {
    if (isReviewBody(body)) return { text: 'reviewed' }
    const role = roleOf(body)
    return ERRORS[modes[role]] ?? { text: `${role}: working on it`, delay: 2000 }
  }
  const asked = (role, since) => model.requests.filter(record => !record.title && record.at > since && roleOf(record.body) === role).length
  const errorEnd = (sessionId, since) => kit.events.find(event => event.session === sessionId && event.type === 'turn/end' && event.at > since && event.data?.reason?.kind === 'error')
  const todos = () => waitingItems(engine.status(), { detail: id => engine.detail(id), headGone: () => false, resumeOf: () => null, canSay: () => true })
  const resumed = (sessionId, why) => auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.resumed') && line.includes(sessionId) && line.includes(`"why":"${why}"`)).length

  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F003'] } }, { text: 'F003 is with a worker; I go on with F001' }])
  const t0 = Date.now()
  await kit.say(agent.id, 'freeze the list and delegate F003')
  const workerId = await waitFor(() => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')?.sessionId, 'the worker', 40000)
  check(typeof workerId === 'string', 'F003 went to a worker')
  const worker = kit.ctx.agents.get(workerId)

  // Both turns end on the error once DSH's own retries are spent.
  const headError = await waitFor(() => errorEnd(agent.id, t0), 'the head\'s turn ends on the error', 90000)
  modes.head = 'ok'
  const workerError = await waitFor(() => errorEnd(workerId, t0), 'the worker\'s turn ends on the error', 90000)
  modes.worker = 'ok'
  check(headError !== undefined && workerError !== undefined, 'both turns ended on the model error', { head: headError?.data?.reason, worker: workerError?.data?.reason })
  log('errors', JSON.stringify(headError?.data?.reason), JSON.stringify(workerError?.data?.reason))
  const headAt = headError?.at ?? Date.now()
  const workerAt = workerError?.at ?? Date.now()
  await sleep(20000)
  check(asked('head', headAt) === 0 && asked('worker', workerAt) === 0, 'not at once: nothing asks the model during the backoff', { head: asked('head', headAt), worker: asked('worker', workerAt) })
  check(kit.goal(agent)?.activation === 'disarmed' && kit.goal(worker)?.activation === 'disarmed', 'both goals stay disarmed during the backoff', { head: kit.goal(agent), worker: kit.goal(worker) })
  check(chainOf(kit, chainId).blocker == null && chainOf(kit, chainId).sessions.find(item => item.sessionId === workerId)?.blocker == null, 'a retried error raises no blocker', chainOf(kit, chainId).blocker)
  check(await waitFor(() => asked('head', headAt) > 0, 'the head goes on', 90000), 'the head goes on by itself after the backoff')
  check(await waitFor(() => asked('worker', workerAt) > 0, 'the worker goes on', 90000), 'the worker goes on by itself after the backoff')
  const headGap = (model.requests.find(record => !record.title && record.at > headAt && roleOf(record.body) === 'head')?.at ?? 0) - headAt
  log('head went on after', headGap, 'ms')
  check(headGap >= 55000, 'after the backoff of a minute, not before', { headGap })
  check(resumed(agent.id, 'error') > 0 && resumed(workerId, 'error') > 0, 'the audit says both goals were resumed after the error', auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.')))

  // A credential error of the worker waits for a human at once.
  modes.worker = 'auth'
  const own = () => chainOf(kit, chainId).sessions.find(item => item.sessionId === workerId)?.blocker
  check(await waitFor(() => /AUTH/.test(own()?.action ?? ''), 'the worker\'s blocker', 40000), 'a credential error gives the worker an external blocker at once', own())
  check(own()?.kind === 'external', 'it waits for a human', own())
  check(todos().some(item => item.kind === 'blocker' && /AUTH/.test(item.text)), 'the panel and the Feishu bot list it as a to-do', todos().map(item => item.text.slice(0, 120)))
  // A balance error of the head too.
  modes.head = 'quota'
  check(await waitFor(() => /QUOTA/.test(chainOf(kit, chainId).blocker?.action ?? ''), 'the head\'s blocker', 40000), 'a balance error gives the chain an external blocker at once', chainOf(kit, chainId).blocker)
  check(chainOf(kit, chainId).status === 'paused', 'the chain waits for the human', chainOf(kit, chainId).status)
  check(todos().some(item => item.kind === 'blocker' && /QUOTA/.test(item.text)), 'the panel and the Feishu bot list it as a to-do', todos().map(item => item.text.slice(0, 120)))
  log('to-dos', JSON.stringify(todos().map(item => item.text.slice(0, 160))))

  // Topped up: the human clears both blockers in the panel and both go on.
  modes.head = 'ok'
  modes.worker = 'ok'
  await waitFor(() => agent.status === 'idle' && worker.status === 'idle', 'both idle', 20000)
  let since = Date.now()
  kit.panel('clearBlocker', chainId, 'topped up the balance')
  check(await waitFor(() => chainOf(kit, chainId).status === 'active', 'the chain goes on', 15000), 'clearing the head\'s blocker lets the chain go on')
  check(await waitFor(() => asked('head', since) > 1 && kit.goal(agent)?.activation === 'armed', 'the head\'s goal goes on', 40000), 'the head works on with its goal armed', kit.goal(agent))
  since = Date.now()
  kit.panel('clearBlocker', chainId, 'replaced the key', workerId)
  check(await waitFor(() => asked('worker', since) > 0 && own() == null, 'the worker goes on', 40000), 'clearing the worker\'s blocker lets it go on', { blocker: own(), goal: kit.goal(worker) })

  // One failed turn more than the retries: the earlier four are counted, not waited for.
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  engine.statsFor(agent.id).driverErrors = 4
  modes.head = 'bad'
  check(await waitFor(() => /连续 5 轮报错/.test(chainOf(kit, chainId).blocker?.action ?? ''), 'the blocker after five failures', 40000), 'the fifth failed turn in a row waits for a human', chainOf(kit, chainId).blocker)
  check(todos().some(item => item.kind === 'blocker' && /连续 5 轮报错/.test(item.text)), 'listed as a to-do too')
  log('done', chainOf(kit, chainId).status)
}
