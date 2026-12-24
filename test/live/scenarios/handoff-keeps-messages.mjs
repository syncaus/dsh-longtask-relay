// H17 (E06a, E06b): (1) the head reports ready; the handoff waits for the end of that turn. While it opens the
// successor the person speaks to the old head (which starts answering), a plugin notice (a worker's question) comes in
// and the person queues more words; the handoff cuts the head's turn: the successor reads all three. The next head
// reports ready while the person speaks to it: the handoff waits until it has answered. (2) The person stops the new head, a notice is held for it, and the settings are saved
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

  // (1a) The head reports ready; the handoff waits for the end of its turn (E06b). While the successor is being opened
  // (held open here by slowing createSession) the person speaks to the old head, which starts answering; a plugin notice
  // comes, and the person queues more words. The handoff then cuts that turn: the successor reads all three.
  brief(dir, 'pass F001')
  const slow = { tool: 'read', input: { file_path: 'src/a.js' }, delay: 1500 }
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up' } }, { text: 'READY-TURN-DONE' }, ...Array.from({ length: 8 }, () => slow), { text: 'OLD-HEAD-DONE' }])
  // (1b) The first successor reports ready while a person's words come: the handoff waits until it has answered them.
  let first
  const isFirst = (body, record) => first !== undefined && record.session === first
  model.play(isFirst, [{ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up too' }, delay: 3000 }, slow, slow, { text: 'FIRST-DONE' }, slow, slow, { text: 'FIRST-QUEUED-DONE' }])
  const opener = kit.engine
  const create = opener.createSession
  let opening = false
  let open
  const gate = new Promise(resolve => { open = resolve })
  opener.createSession = async (...args) => {
    opener.createSession = create
    opening = true
    await gate
    return create.apply(opener, args)
  }
  await kit.say(agent.id, 'wrap up now')
  note(await waitFor(() => opening, 'the handoff opening the successor', 30000), 'the handoff started once the ready turn ended')
  note(model.requests.some(record => record.step?.text === 'READY-TURN-DONE'), 'the turn that reported ready ended first')
  const before = kit.requestsOf(agent.id)
  await kit.say(agent.id, STARTED)
  note(await waitFor(() => kit.requestsOf(agent.id) >= before + 1, 'the old head answering', 20000), 'the old head started answering the person')
  note(kit.engine.notifySession(agent.id, `<relay_worker_blocked>\n${HELD}\n</relay_worker_blocked>`), 'the notice was taken')
  await kit.sleep(2000)
  await kit.say(agent.id, QUEUED)
  await kit.sleep(500)
  open()
  first = await waitFor(() => (chain()?.currentSessionId !== agent.id ? chain().currentSessionId : undefined), 'the handoff', 30000)
  note(first !== undefined, 'the chain went to a successor')
  if (first === undefined) return dump()
  brief(dir, 'pass F001, second leg')
  note(!model.requests.some(record => record.step?.text === 'OLD-HEAD-DONE'), 'the handoff cut the old head\'s turn')
  const carried = await waitFor(() => model.requests.find(record => said(record, '<relay_handoff_carried>')), 'the carried notice in a request', 30000)
  note(carried !== undefined, 'a request carries what the old head left unread')
  if (carried !== undefined) {
    note(said(carried, STARTED), 'the successor reads the words the cut turn was answering')
    note(said(carried, HELD), 'the successor reads the worker\'s question that came during the handoff')
    note(said(carried, QUEUED), 'the successor reads the person\'s queued words')
    note(!said(carried, 'HEAD-SESSION'), 'the carrying request is not the old head\'s')
  }
  // (1b) The first successor's ready step is in flight; the person's words come.
  await waitFor(() => model.requests.some(record => record.session === first && record.step?.tool === 'relay_checkpoint'), 'the first successor\'s ready step', 30000)
  await kit.say(first, `${QUEUED} (second leg)`)
  const successor = await waitFor(() => (chain()?.currentSessionId !== first ? chain().currentSessionId : undefined), 'the second handoff', 40000)
  note(successor !== undefined, 'the chain went to a second successor')
  if (successor === undefined) return dump()
  note(model.requests.some(record => record.session === first && said(record, `${QUEUED} (second leg)`)), 'the first successor read the person\'s words')
  note(model.requests.some(record => record.step?.text === 'FIRST-QUEUED-DONE'), 'the handoff waited until it had answered them')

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
  // M26: a numeric setting is committed hot (no reload); a text setting still reloads the plugin. This one only matters
  // when a worktree group opens, which this chain never does.
  await relay.saveConfig({ ...current, worktreeSymlinkDirectories: 'node_modules' }, revision)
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
