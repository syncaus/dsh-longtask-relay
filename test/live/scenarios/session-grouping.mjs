// L01 and L04 on the real host. The person runs the head in a workspace of the repository. The worker the head
// delegates to, the successor it hands off to, the final reviewer and the follow-up after the acceptance all sit in that
// workspace (1.15.0: under "Ungrouped"); once let go each is archived, and the chain detail still lists and opens it.
// A follow-up that never ends its turn lets the follow-up of the next finished chain start after its time is up, and
// leaves a to-do (1.15.0: the queue waited for it for good).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, brief, chainOf, feature, featuresOf, firstText, lastText, startChain } from '../lib.mjs'
import { waitingItems } from '../../../lib/inbox.js'

export const sources = ['L01', 'L04']
export const config = { requireCommandApproval: false, featureReview: true, aftercareEnabled: true, aftercarePromptFile: 'prompt.md' }
export const timeout = 240

const HANG = { text: 'still on it', delay: 600_000 }

export default async (kit) => {
  const { ctx, engine, model, check, equal, waitFor, log } = kit
  const done = { text: 'done for this turn' }
  model.delay = 100
  model.fallback = () => done
  const registry = ctx.get('workspaceRegistry')
  check(registry !== undefined, 'the Host has a workspace registry')
  // The prompt the follow-up session receives (relative to <DSH_HOME>/longtask-relay/aftercare).
  const home = join(process.env.DSH_HOME, 'longtask-relay', 'aftercare')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'prompt.md'), 'AFTERCARE: look back at the finished chain\n')
  // The person works in a workspace of the repository, as the Host's own new-session action puts a session.
  const workspace = await registry.create(kit.ws)
  const { agent, chainId, dir } = await startChain(kit, [feature('F001'), feature('F002')])
  await workspace.attachSession(agent.id)
  const members = () => registry.list().find(entry => entry.path === workspace.path)?.sessionIds ?? []
  const archived = () => registry.archivedSessionIds

  let aftercareMode = 'answer'
  const kindOf = (body) => {
    const first = firstText(kit, body)
    if (/【任务链结束触发】/.test(first)) return 'aftercare'
    if (/<relay_feature_review>/.test(first)) return 'featureReviewer'
    if (/<relay_review>/.test(first)) return 'reviewer'
    if (/<relay_delegation>/.test(first)) return 'worker'
    if (/<relay_handoff>/.test(first)) return 'successor'
    if (/HEAD-SESSION/.test(first)) return 'head'
    return undefined
  }
  const seen = {}
  // A reviewer runs either as a native subagent nested under the head (the Host records its creator as parentSession,
  // origin 'subagent') or as a separate session; its header is read while it asks the model, before it is let go.
  const headers = {}
  const nativeParent = id => headers[id]?.origin === 'subagent' ? headers[id].parentSession : undefined
  const inWorkspace = id => nativeParent(id) !== undefined ? members().includes(nativeParent(id)) : members().includes(id)
  const reviewed = () => auditLines(kit, chainId, 400).filter(line => /^feature-review\.(passed|no-verdict) /.test(line))
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  let phase = 'delegate'
  model.fallback = (body, record) => {
    const kind = kindOf(body)
    if (kind !== undefined && record.session !== undefined) (seen[kind] ??= new Set()).add(record.session)
    const chain = chainOf(kit, chainId)
    if ((kind === 'reviewer' || kind === 'featureReviewer') && record.session !== undefined && headers[record.session] === undefined) {
      const header = ctx.agents.get(record.session)?.session?.header
      headers[record.session] = { origin: header?.origin, parentSession: header?.parentSession }
    }
    if (kind === 'featureReviewer') {
      const id = /\b(F\d{3})\b/.exec(firstText(kit, body))?.[1]
      if (answered(body)) return done
      return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (kind === 'aftercare') return aftercareMode === 'hang' ? HANG : { text: 'looked back: nothing to fix' }
    if (kind === 'reviewer') {
      if (answered(body)) return done
      return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: F001 and F002 each map to their line of the plan', summary: 'the delivery matches the plan' } }
    }
    if (kind === 'worker') {
      if (answered(body)) return done
      return { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', passes: true, evidence: 'ran node check.js for F002: exit 0', coverage: 'full' }], note: 'F002 done' } }
    }
    if (kind === 'head' && phase === 'delegate') {
      if (chain.status === 'initializing') return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
      if (!chain.sessions.some(session => session.role === 'worker')) return { tool: 'relay_spawn', input: { features: ['F002'] } }
      return done
    }
    if (kind === 'successor') {
      const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
      if (open.some(item => item.id === 'F001')) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }], note: 'F001 done' } }
      if (!['F001', 'F002'].every(id => reviewed().some(line => line.includes(`"${id}"`)))) return done
      if (open.length === 0 && chain.status === 'active' && chain.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    }
    return done
  }

  // ---- L01: worker ------------------------------------------------------------------------------------------------
  await kit.say(agent.id, 'HEAD-SESSION: freeze the list and delegate F002')
  check(await waitFor(() => featuresOf(kit, chainId).features.find(item => item.id === 'F002')?.passes === true, 'the worker passes F002', 60000), 'the worker passed F002')
  const worker = chainOf(kit, chainId).sessions.find(session => session.role === 'worker')?.sessionId
  check(typeof worker === 'string', 'a worker was opened')
  check(await waitFor(() => members().includes(worker), 'the worker in the workspace', 10000), 'the worker sits in the chain\'s workspace, not under "Ungrouped"', { members: members(), worker })
  check(await waitFor(() => chainOf(kit, chainId).sessions.find(session => session.sessionId === worker)?.retiredAt, 'the worker retired', 30000), 'the worker is retired once its feature passes')
  check(await waitFor(() => archived().includes(worker), 'the worker archived', 10000), 'the retired worker is archived', archived())
  await waitFor(() => agent.status === 'idle', 'the head idle', 30000)

  // ---- L01: successor, reviewer -----------------------------------------------------------------------------------
  phase = 'handoff'
  brief(dir, 'pass F001, then finish')
  log('handoff', await kit.panel('handoffNow', chainId).catch(error => ({ error: error.message })))
  const successor = await waitFor(() => chainOf(kit, chainId).currentSessionId !== agent.id && chainOf(kit, chainId).currentSessionId, 'the successor', 30000)
  check(await waitFor(() => members().includes(successor), 'the successor in the workspace', 10000), 'the successor sits in the chain\'s workspace', { members: members(), successor })
  check(!archived().includes(agent.id), 'the session the person started the chain in is not archived')
  const delivered = await waitFor(() => ['awaiting_acceptance', 'paused', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  check(delivered?.status === 'awaiting_acceptance', 'the successor finished and the final review ran', { status: chainOf(kit, chainId)?.status, lastError: chainOf(kit, chainId)?.lastError })
  const reviewers = chainOf(kit, chainId).sessions.filter(session => session.role === 'reviewer')
  const reviewer = reviewers.find(session => session.featureReview === undefined)?.sessionId
  check(typeof reviewer === 'string', 'a final reviewer was opened', reviewers)
  const separate = reviewers.filter(session => nativeParent(session.sessionId) === undefined).map(session => session.sessionId)
  log('reviewers', reviewers.map(session => ({ id: session.sessionId.slice(0, 16), feature: session.featureReview ?? 'final', ...headers[session.sessionId] })))
  check(separate.length > 0, 'at least one reviewer ran as a separate session (covered with the feature reviews)', headers)
  for (const session of reviewers) {
    const what = session.featureReview === undefined ? 'the final reviewer' : `the reviewer of ${session.featureReview}`
    const parent = nativeParent(session.sessionId)
    check(inWorkspace(session.sessionId), parent === undefined ? `${what} (a separate session) sits in the chain's workspace` : `${what} (a native subagent) is nested under a session in the chain's workspace`, { members: members(), reviewer: session.sessionId, parent })
  }
  for (const id of separate) check(await waitFor(() => archived().includes(id), 'the reviewer archived', 10000), 'a separate reviewer is archived once it gave its verdict', { id, archived: archived() })

  // ---- L01: the follow-up after the acceptance ----------------------------------------------------------------------
  equal((await kit.panel('acceptChain', chainId))?.status, 'done', 'the person accepts the delivery')
  await kit.sleep(500)
  check(chainOf(kit, chainId).aftercare === undefined, 'acceptance alone does not open a follow-up session', chainOf(kit, chainId).aftercare)
  equal((await kit.panel('triggerAftercare', chainId))?.ok, true, 'the person manually triggers the follow-up from the panel')
  const followUp = await waitFor(() => chainOf(kit, chainId).aftercare?.sessionId, 'the follow-up session', 30000)
  check(typeof followUp === 'string', 'a follow-up session was opened after the acceptance', chainOf(kit, chainId).aftercare)
  check(await waitFor(() => members().includes(followUp), 'the follow-up in the workspace', 10000), 'the follow-up sits in the chain\'s workspace', { members: members(), followUp })
  check(await waitFor(() => chainOf(kit, chainId).aftercare?.outcome === 'done', 'the follow-up done', 30000), 'the follow-up ended its turn', chainOf(kit, chainId).aftercare)
  check(await waitFor(() => archived().includes(followUp), 'the follow-up archived', 10000), 'the follow-up is archived once its turn ended', archived())
  // Every retired one is still in the chain detail, which opens it by its id.
  const listed = kit.panel('chainDetail', chainId).sessions
  for (const [what, id] of [['worker', worker], ['successor\'s predecessor', agent.id], ['reviewer', reviewer], ['follow-up', followUp]]) {
    check(listed.some(session => session.sessionId === id), `the chain detail lists the ${what}`, listed.map(session => [session.role, session.sessionId.slice(0, 16)]))
  }
  check(listed.find(session => session.sessionId === followUp)?.role === 'aftercare', 'the follow-up is listed as the follow-up')

  // ---- L04: a follow-up that never ends does not hold the next chain ----------------------------------------------
  engine.aftercare.timeoutMs = 15000
  aftercareMode = 'hang'
  const second = await startChain(kit, [feature('F001')], { tag: 'SECOND-HEAD' })
  // The second chain finishes and is accepted in its own right; the third finishes while the second's follow-up hangs.
  const finishOf = async (id) => {
    const { store } = engine.findChain(id)
    store.update(id, (record) => { record.status = 'done' })
    engine.aftercare.enqueue(store.readChain(id), store, 'done in this scenario')
  }
  await finishOf(second.chainId)
  const stuck = await waitFor(() => chainOf(kit, second.chainId).aftercare?.sessionId, 'the second follow-up', 30000)
  const third = await startChain(kit, [feature('F001')], { tag: 'THIRD-HEAD' })
  await finishOf(third.chainId)
  await kit.sleep(1000)
  check(chainOf(kit, third.chainId).aftercare === undefined, 'the third follow-up waits while the second runs within its time', chainOf(kit, third.chainId).aftercare)
  check(await waitFor(() => chainOf(kit, third.chainId).aftercare?.sessionId, 'the third follow-up', 30000), 'once the second is overdue, the third chain\'s follow-up starts', engine.aftercare.state)
  equal(chainOf(kit, second.chainId).aftercare?.outcome, 'timeout', 'the stuck follow-up is recorded as overdue on its chain')
  check(ctx.agents.get(stuck)?.status === 'running', 'the stuck follow-up still runs (nobody stopped it behind the person\'s back)', ctx.agents.get(stuck)?.status)
  const todo = waitingItems(kit.panel('listChains').chains, { detail: () => null, headGone: () => false }).find(item => item.kind === 'aftercare' && item.chainId === second.chainId)
  check(todo !== undefined && /还没结束/.test(todo.text), 'the overdue follow-up is a to-do', todo)
  equal(kit.panel('dismissAftercare', second.chainId)?.dismissed, true, 'the person dismisses it')
  check(!waitingItems(kit.panel('listChains').chains, { detail: () => null, headGone: () => false }).some(item => item.kind === 'aftercare'), 'the to-do is gone once dismissed')
  log('requests by kind', Object.fromEntries(Object.entries(seen).map(([kind, ids]) => [kind, ids.size])))
}
