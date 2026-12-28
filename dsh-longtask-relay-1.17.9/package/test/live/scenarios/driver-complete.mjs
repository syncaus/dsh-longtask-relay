// H07 (prompt-3, drive-5): in a goal round the model marks its goal complete (update_goal action=complete, DSH's own goal
// tool) while features are still open; DSH queues no round after that. The plugin gives the head, and a worker, a fresh
// goal and they go on. The third time in a row with nothing passing between, the head waits for a human: a blocker the
// panel and the Feishu bot list; cleared, the goal is rebuilt again. The goal, the start prompt and the delegation prompt
// say not to mark it complete. (1.15.0: goal complete, chain active, no blocker, no to-do, nothing in the audit, and the
// goal read "0/0 features pass".)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'
import { waitingItems } from '../../../lib/inbox.js'

export const sources = ['H07']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 240

const RULE = 'Never mark this session\'s goal complete yourself'

export default async (kit) => {
  const { model, check, waitFor, log, textOf, engine } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
  let workerId
  const roleOf = body => isWorkerBody(body) ? 'worker' : 'head'
  const isRound = body => textOf(body.messages.at(-1)?.content).includes('<goal_round>')
  const marks = { head: 0, worker: 0 }
  const wanted = { head: 0, worker: 0 }
  model.fallback = (body) => {
    if (isReviewBody(body)) return { text: 'reviewed' }
    const role = roleOf(body)
    if (isRound(body) && marks[role] < wanted[role]) {
      const goal = kit.goal(role === 'head' ? agent : kit.ctx.agents.get(workerId))
      marks[role] += 1
      return { tool: 'update_goal', input: { goal_id: goal.id, revision: goal.revision, action: 'complete' } }
    }
    return { text: `${role}: working on it`, delay: 1500 }
  }
  const rounds = (role, since) => model.requests.filter(record => !record.title && record.at > since && roleOf(record.body) === role && isRound(record.body))
  const completed = (sessionId, since) => kit.events.filter(event => event.session === sessionId && event.type === 'goal/change' && event.data?.operation === 'complete' && event.at > since).length
  const rebuilt = sessionId => auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.rebuilt') && line.includes(sessionId)).length
  const todos = () => waitingItems(engine.status(), { detail: id => engine.detail(id), headGone: () => false, resumeOf: () => null, canSay: () => true })

  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F003'] } }, { text: 'F003 is with a worker; I go on with F001' }])
  const t0 = Date.now()
  await kit.say(agent.id, 'freeze the list and delegate F003')
  workerId = await waitFor(() => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')?.sessionId, 'the worker', 40000)
  check(typeof workerId === 'string', 'F003 went to a worker')
  const worker = kit.ctx.agents.get(workerId)

  // The prompts and the goals say not to mark the goal complete.
  const bodies = role => model.requests.filter(record => !record.title && record.at > t0 && roleOf(record.body) === role).map(record => JSON.stringify(record.body.messages))
  check(await waitFor(() => bodies('worker').length > 0, 'the worker asks', 30000), 'the worker started')
  check(bodies('worker')[0].includes(RULE), 'the delegation prompt says not to mark the goal complete')
  check(model.requests.some(record => JSON.stringify(record.body.messages).includes('<relay_start>') && JSON.stringify(record.body.messages).includes(RULE)), 'the start prompt says it too')
  check((kit.goal(agent)?.objective ?? '').includes(RULE) && (kit.goal(worker)?.objective ?? '').includes(RULE), 'both goals say it', { head: kit.goal(agent)?.objective, worker: kit.goal(worker)?.objective })
  check(!/features pass\./.test(kit.goal(agent)?.objective ?? ''), 'the head\'s goal has no progress count that reads as done', kit.goal(agent)?.objective)

  // The head marks its goal complete in a goal round: a fresh goal goes on.
  let since = Date.now()
  const first = kit.goal(agent)?.id
  wanted.head = 1
  check(await waitFor(() => completed(agent.id, since) > 0, 'the head marks its goal complete', 40000), 'the head marked its goal complete through DSH\'s goal tool', kit.goal(agent))
  check(await waitFor(() => rebuilt(agent.id) > 0, 'the head\'s goal rebuilt', 30000), 'the plugin rebuilt the head\'s goal', auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.')))
  const fresh = kit.goal(agent)
  check(fresh?.id !== first && fresh?.phase === 'active', 'a fresh, active goal', fresh)
  since = Date.now()
  check(await waitFor(() => rounds('head', since).length > 0, 'a goal round of the head', 30000), 'the head goes on in goal rounds')

  // The worker too.
  since = Date.now()
  const workerFirst = kit.goal(worker)?.id
  wanted.worker = 1
  check(await waitFor(() => completed(workerId, since) > 0, 'the worker marks its goal complete', 40000), 'the worker marked its goal complete', kit.goal(worker))
  check(await waitFor(() => rebuilt(workerId) > 0, 'the worker\'s goal rebuilt', 30000), 'the plugin rebuilt the worker\'s goal')
  check(kit.goal(worker)?.id !== workerFirst && kit.goal(worker)?.phase === 'active', 'a fresh goal for the worker', kit.goal(worker))
  since = Date.now()
  check(await waitFor(() => rounds('worker', since).length > 0, 'a goal round of the worker', 30000), 'the worker goes on in goal rounds')

  // The third time in a row for the head, nothing passing between: a human is asked.
  wanted.head = 3
  check(await waitFor(() => /连续 3 次把目标标成完成/.test(chainOf(kit, chainId).blocker?.action ?? ''), 'the blocker', 60000), 'the third mark in a row waits for a human', chainOf(kit, chainId).blocker)
  check(chainOf(kit, chainId).blocker?.kind === 'external' && kit.goal(agent)?.phase === 'complete', 'an external blocker; the goal is left complete', { blocker: chainOf(kit, chainId).blocker, goal: kit.goal(agent) })
  check(todos().some(item => item.kind === 'blocker' && /标成完成/.test(item.text)), 'the panel and the Feishu bot list it as a to-do', todos().map(item => item.text.slice(0, 120)))
  log('to-dos', JSON.stringify(todos().map(item => item.text.slice(0, 160))))
  await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
  kit.panel('clearBlocker', chainId, 'told it what is left')
  check(await waitFor(() => kit.goal(agent)?.phase === 'active', 'the goal rebuilt after the clear', 40000), 'cleared, the head gets a fresh goal', kit.goal(agent))
  since = Date.now()
  check(await waitFor(() => rounds('head', since).length > 0, 'a goal round of the head', 30000), 'and goes on in goal rounds')
  log('done', chainOf(kit, chainId).status, JSON.stringify(marks))
}
