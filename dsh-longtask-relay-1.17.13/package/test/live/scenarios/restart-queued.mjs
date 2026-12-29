// #5: a person speaks to the head and to a worker while a turn of each runs, and DSH restarts before those turns end.
// DSH brings the queued words back but starts no turn for them; the plugin starts it: each session asks the model with
// the words, once, and goes on with its feature. (1.17.3: both stayed idle for good, with nothing on the panel.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, startChain } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 120

const roleOf = body => isReviewBody(body) ? 'review' : isWorkerBody(body) ? 'worker' : 'head'
const WORDS = { head: 'HEAD-WORDS: mind the README', worker: 'WORKER-WORDS: use tabs' }

export const phases = [
  async (kit) => {
    const { model, check, waitFor } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
    model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F002'] } }])
    // Every other round is long: it is still running when the host stops.
    model.fallback = body => ({ text: `${roleOf(body)}: working on it`, delay: 60_000 })
    await kit.say(agent.id, 'freeze the list, delegate F002 and do the rest')
    const worker = await waitFor(() => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string')?.sessionId, 'the worker', 40000)
    check(typeof worker === 'string', 'F002 went to a worker')
    const atWork = role => model.requests.some(record => record.step?.delay === 60_000 && roleOf(record.body) === role)
    check(await waitFor(() => atWork('head') && atWork('worker'), 'both in a long round', 30000), 'both are in a round')
    await kit.say(agent.id, WORDS.head)
    await kit.say(worker, WORDS.worker)
    const queued = id => kit.ctx.agents.get(id)?.inbox.nextTurn.length
    check(queued(agent.id) === 1 && queued(worker) === 1, 'the words of both wait for the next turn', [queued(agent.id), queued(worker)])
    // DSH writes its session logs a moment later: the words are on disk before it stops.
    for (const id of [agent.id, worker]) await kit.ctx.get('sessions').flush(kit.ctx.agents.get(id).session)
    kit.save({ chainId, head: agent.id, worker })
  },
  async (kit) => {
    const { model, check, equal, waitFor } = kit
    const { chainId, head, worker } = kit.load()
    const passed = id => featuresOf(kit, chainId).features.find(item => item.id === id)?.passes === true
    const tried = { head: 0, worker: 0 }
    model.fallback = (body) => {
      const role = roleOf(body)
      if (role === 'review') return { text: 'reviewed' }
      const id = role === 'worker' ? 'F002' : 'F001'
      if (!passed(id) && tried[role]++ % 3 === 0) return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' }], note: `${id} done` } }
      return { text: `${role}: going on`, delay: 1000 }
    }
    const told = (record, role) => record.body.messages.filter(message => message.role === 'user' && kit.textOf(message.content).includes(WORDS[role])).length
    for (const [role, sessionId, id] of [['head', head, 'F001'], ['worker', worker, 'F002']]) {
      const asked = await waitFor(() => model.requests.find(record => record.session === sessionId && told(record, role) > 0), `the ${role} takes up the words`, 30000)
      check(asked !== undefined, `the ${role} asks the model with the words queued before the restart`, { inbox: kit.ctx.agents.get(sessionId)?.inbox.nextTurn.length, goal: kit.goal(kit.ctx.agents.get(sessionId)) })
      check(await waitFor(() => passed(id), `${id} passes`, 30000), `the ${role} goes on and passes ${id}`)
      const last = model.requests.filter(record => record.session === sessionId).at(-1)
      equal(last === undefined ? 0 : told(last, role), 1, `the ${role} was told once`)
      check(auditLines(kit, chainId, 400).filter(line => line.startsWith('session.queue-started') && line.includes(sessionId)).length === 1, `the audit says the queue of the ${role} was started once`)
    }
    check(chainOf(kit, chainId).blocker == null && chainOf(kit, chainId).sessions.every(item => item.blocker == null), 'no blocker')
  },
]
