// H06: deliveries at a step boundary. (1) A notice for the head that arrives while it runs tool after tool shows up in
// its next model request, not only after its turn ends. (2) A worker running tool after tool with its context nearly full
// gets its wrap-up within that same turn. (1.15.0: both are handed in from inside the session/event listener, which DSH
// refuses with "session append cannot reenter"; the notice waits for the turn's end, the worker's wrap-up never comes.)
import { isWorkerBody, proposeCluster } from '../chain-kit.mjs'
import { chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H06']
export const config = { requireCommandApproval: false, featureReview: false, compactTokenLimit: 50000 }
export const timeout = 150
export const phases = [
  async (kit) => {
    const { model, log, waitFor, check, textOf, engine } = kit
    const { agent, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
    const steps = Array.from({ length: 14 }, () => ({ tool: 'read', input: { file_path: 'src/a.js' }, delay: 400 }))
    model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, ...steps, { text: 'done with the reads' }])
    await kit.say(agent.id, 'freeze the list, then read the source a few times')
    await waitFor(() => kit.requestsOf(agent.id) >= 6, 'a few steps into the turn', 20000)
    const at = model.requests.length
    check(engine.notifySession(agent.id, 'MID-TURN NOTICE: the worker of F002 reported back'), 'the notice was taken')
    const reached = await waitFor(() => model.requests.slice(at).filter(record => record.session === agent.id)
      .findIndex(record => textOf(record.body.messages.at(-1)?.content).includes('MID-TURN NOTICE')) + 1, 'the notice in a request', 15000)
    check(reached !== undefined && reached <= 2, 'the notice is in one of the next two requests of the head', { reached })
    check(agent.status !== 'idle', 'the head was still in the same turn when it saw the notice')
    log('reached at request', reached)
    await waitFor(() => agent.status === 'idle', 'the turn ends', 20000)
  },
  async (kit) => {
    const { model, log, waitFor, check, textOf, events } = kit
    let workerTurnEnds = 0
    const { chainId } = await proposeCluster(kit, {
      features: [feature('F001'), feature('F002')],
      groups: [{ title: 'one', features: ['F001'], isolation: 'shared', reason: 'own file' }],
      answer: (role, body) => {
        if (role !== 'worker') return undefined
        if (/<relay_worker_wrapup>/.test(JSON.stringify(body.messages))) return { text: 'wrapping up, stopping' }
        return { tool: 'read', input: { file_path: 'src/a.js' }, delay: 300, usage: { input_tokens: 32000 } }
      },
    })
    const worker = await waitFor(() => chainOf(kit, chainId).sessions.find(session => session.role === 'worker'), 'the worker', 20000)
    check(worker !== undefined, 'a worker was opened')
    if (worker === undefined) return
    // The worker's requests are told by their body: the recorded session is a guess that goes wrong while the head's
    // goal rounds run beside the worker.
    const wrapped = await waitFor(() => model.requests.find(record => isWorkerBody(record.body)
      && /<relay_worker_wrapup>/.test(textOf(record.body.messages.at(-1)?.content))), 'the worker wrap-up in a request', 40000)
    workerTurnEnds = events.filter(event => event.session === worker.sessionId && event.type === 'turn/end' && event.at < (wrapped?.at ?? Date.now())).length
    check(wrapped !== undefined, 'the worker got its wrap-up while it ran tool after tool')
    check(workerTurnEnds === 0, 'it came within the worker\'s first turn', { workerTurnEnds })
    log('worker requests before its wrap-up', model.requests.filter(record => isWorkerBody(record.body) && record.at <= (wrapped?.at ?? 0)).length)
  },
]
