// H17 (E06a): (1) the head reports ready and works on, answering a person; while the handoff opens the successor, a
// plugin notice (a worker's question) comes in and the person queues more words; the handoff cuts the head's turn: the
// successor reads all three. (2) The person stops the new head, a notice is held for it, and the settings are saved
// (the plugin reloads): the notice reaches the head once the person speaks to it again. (1.15.0: the retired head's
// inbox and held notices were cleared with it, and a reload dropped the notices held in memory.)
// The live driver depends on the relay service, so the reload restarts this scenario too: part (2) goes on from the
// state saved before the reload, with the failures of part (1).
import { brief, feature, startChain } from '../lib.mjs'

export const sources = ['H17']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 60 }
export const timeout = 240

const STARTED = 'PERSON-STARTED: please keep port 5173 for the dev server'
const QUEUED = 'PERSON-QUEUED: and do not touch the README'
const HELD = 'HELD-NOTICE: worker w-9 asks which branch to merge into'
const RELOADED = 'RELOAD-NOTICE: worker w-9 asks whether to bump the lockfile'

const said = (record, text) => JSON.stringify(record.body.messages).includes(text)

export default async (kit) => {
  const saved = kit.load()
  if (saved.reloading !== undefined) return afterReload(kit, saved.reloading)
  const { model, check, waitFor } = kit
  const failures = []
  const dump = () => { for (const record of model.requests) kit.log('request', ((record.at - model.requests[0].at) / 1000).toFixed(1), (record.session ?? 'title').slice(8, 16), JSON.stringify(record.step ?? {}).slice(0, 70), ['HELD-', 'PERSON-STARTED', 'PERSON-QUEUED', 'relay_handoff_carried'].filter(text => said(record, text)).join(',')) }
  const note = (ok, what, detail) => { if (!check(ok, what, detail)) failures.push(what); return ok }
  const { agent, chainId, dir, isHead } = await startChain(kit, [feature('F001')])
  const chain = () => kit.ctx.get('relay')?.engine?.findChain(chainId)?.chain
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'frozen' }])
  await kit.say(agent.id, 'freeze the list')
  note(await waitFor(() => chain()?.greenBeforeWork != null && agent.status === 'idle', 'the list frozen and the head idle', 40000), 'the list is frozen')

  // (1a) The head reports ready at the first step of a turn that answers a person; a notice comes while that step's
  // request is in flight. The handoff follows that step within milliseconds and cuts the turn: the notice waits in the
  // head's next step, and the person's words were being answered.
  brief(dir, 'pass F001')
  const slow = { tool: 'read', input: { file_path: 'src/a.js' }, delay: 1500 }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up' }, delay: 3000 }, ...Array.from({ length: 8 }, () => slow), { text: 'OLD-HEAD-DONE' }])
  // (1b) The first successor reports ready while a person's words wait in its inbox: the handoff waits until it takes
  // them in, and cuts that turn.
  let first
  const isFirst = (body, record) => first !== undefined && record.session === first
  model.play(isFirst, [{ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up too' }, delay: 3000 }, slow, slow, { text: 'FIRST-DONE' }, slow, slow, slow, slow, { text: 'FIRST-QUEUED-DONE' }])
  const before = kit.requestsOf(agent.id)
  await kit.say(agent.id, STARTED)
  note(await waitFor(() => kit.requestsOf(agent.id) >= before + 1, 'the ready step in flight', 20000), 'the head is at its ready step')
  note(kit.engine.notifySession(agent.id, `<relay_worker_blocked>\n${HELD}\n</relay_worker_blocked>`), 'the notice was taken')
  first = await waitFor(() => (chain()?.currentSessionId !== agent.id ? chain().currentSessionId : undefined), 'the handoff', 30000)
  note(first !== undefined, 'the chain went to a successor')
  if (first === undefined) return dump()
  // The first successor reports ready at its first step; the person's words come while that step is in flight.
  brief(dir, 'pass F001, second leg')
  await kit.say(first, QUEUED)
  note(!model.requests.some(record => record.step?.text === 'OLD-HEAD-DONE'), 'the handoff cut the old head\'s turn')
  const carried = await waitFor(() => model.requests.find(record => said(record, '<relay_handoff_carried>')), 'the carried notice in a request', 30000)
  note(carried !== undefined, 'a request carries what the old head left unread')
  if (carried !== undefined) {
    note(said(carried, STARTED), 'the successor reads the words the cut turn was answering')
    note(said(carried, HELD), 'the successor reads the worker\'s question held at the handoff')
    note(!said(carried, 'HEAD-SESSION'), 'the carrying request is not the old head\'s')
  }
  const successor = await waitFor(() => (chain()?.currentSessionId !== first ? chain().currentSessionId : undefined), 'the second handoff', 40000)
  note(successor !== undefined, 'the chain went to a second successor')
  if (successor === undefined) return dump()
  note(model.requests.some(record => record.step?.text === 'FIRST-DONE') && !model.requests.some(record => record.step?.text === 'FIRST-QUEUED-DONE'), 'the queued words held the handoff until they were taken in, and that turn was cut')
  const again = await waitFor(() => model.requests.find(record => record.session !== first && said(record, '<relay_handoff_carried>') && said(record, first)), 'the second carried notice', 30000)
  note(again !== undefined && said(again, QUEUED), 'the second successor reads the person\'s queued words')

  // (2) A reload of the plugin with a notice held for the stopped new head.
  const next = kit.ctx.agents.get(successor)
  await kit.ctx.get('sessionController').cancel({ sessionId: successor })
  note(await waitFor(() => next.status === 'idle', 'the new head stopped', 15000), 'the person stopped the new head')
  const engine = kit.ctx.get('relay').engine
  await waitFor(() => engine.heldForPerson(successor), 'the stop noted', 5000)
  note(engine.notifySession(successor, `<relay_worker_blocked>\n${RELOADED}\n</relay_worker_blocked>`), 'the reload notice was taken')
  note((engine.pendingNotices.get(successor) ?? []).length === 1, 'and held for the stopped head')
  dump()
  kit.save({ reloading: { chainId, successor, failures } })
  const relay = kit.ctx.get('relay')
  const { config: current, revision } = relay.getConfig()
  await relay.saveConfig({ ...current, staleHandoffMinutes: Number(current.staleHandoffMinutes) + 1 }, revision)
  // This driver instance goes with the reload; the next one finishes the run.
  await new Promise(() => {})
}

async function afterReload(kit, { chainId, successor, failures }) {
  const { model, check, waitFor, log, textOf } = kit
  for (const what of failures) check(false, `before the reload: ${what}`)
  check(true, 'saving the settings reloaded the plugin')
  const chain = () => kit.ctx.get('relay')?.engine?.findChain(chainId)?.chain
  check(JSON.stringify(chain()?.untold ?? []).includes(RELOADED), 'the held notice was kept as untold', chain()?.untold)
  await kit.say(successor, 'go on')
  const reached = await waitFor(() => model.requests.find(record => said(record, RELOADED)), 'the kept notice in a request', 40000)
  check(reached !== undefined, 'the head reads the notice after the reload')
  log('reached', reached === undefined ? '-' : textOf(reached.body.messages.at(-1)?.content).slice(0, 200))
}
