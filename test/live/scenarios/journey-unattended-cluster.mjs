// J02 (journey): a person runs a cluster chain unattended on every default setting. From a fresh DSH_HOME, before
// leaving, they do two things in the relay panel: approve the plan (the head's exit_plan_mode waits there as a to-do)
// and approve the verify commands (the defaults ask for that). One group shares the workspace, the other has a worktree
// of its own. While they are away the model fails one worker's turn (DSH's retries give up; the plugin resumes it after
// the backoff), the host restarts once, and the head has nothing left but to wait for its workers: its requests do not
// grow with the wait. Nobody touches the panel again until the chain waits for the acceptance; the final run runs every
// command for real; the person accepts and the chain is done, the worktree merged and cleaned up.
// Settings: none set here. run.mjs gives every scenario finishMinFreeGiB 0 (its run directory sits on the temporary disk,
// whose free space would judge this machine, not the plugin); every other setting is the plugin's default.
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workerFeature } from '../chain-kit.mjs'
import { roleOf } from '../journey-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, lastText, sessionCwd, startChain, storeOf } from '../lib.mjs'
import { waitingItems } from '../../../lib/inbox.js'

export const config = {}
export const timeout = 420
export const sources = []

const GROUP_IDS = ['F001', 'F002']
const IDS = [...GROUP_IDS, 'H001']
const GROUPS = [
  { title: 'shared files', features: ['F001'], isolation: 'shared', reason: 'its own file, beside the workspace' },
  { title: 'own copy', features: ['F002'], isolation: 'worktree', reason: 'its own file, built on a branch of its own' },
]
const WAIT_WINDOW = 60_000
const ok = (kit, body) => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
const refused = (kit, body) => /"ok":\s*false/.test(lastText(kit, body))
const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The to-dos the panel, the badge and the Feishu bot show. */
const todos = kit => waitingItems(kit.engine.status(), { detail: id => kit.engine.detail(id), headGone: () => false, resumeOf: () => null, canSay: () => true })
/** Head requests in [from, to). */
const headAsks = (kit, headId, from, to) => kit.model.requests.filter(record => record.session === headId && record.at >= from && record.at < to).length

/**
 * The model of every session, by its role on the chain record. Workers write their file and wait until `state.release`;
 * the F002 worker's requests fail until one of its turns ends on the error (`state.failWorker`).
 */
function play(kit, state) {
  const getChain = () => (state.chainId === undefined ? undefined : chainOf(kit, state.chainId))
  const done = text => ({ text })
  kit.model.fallback = async (body, record) => {
    const chain = getChain()
    const who = await roleOf(kit, getChain, record.session)
    if (who.role === 'feature-review') {
      if (ok(kit, body)) return done('reviewed')
      return { tool: 'relay_review', input: { verdicts: [{ id: who.feature, verdict: 'match', evidence: `src/${who.feature}.js:1 read in this session`, setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (who.role === 'final-review') {
      if (ok(kit, body)) return done('reviewed')
      return { tool: 'relay_review', input: { verdicts: IDS.map(id => ({ id, verdict: 'match', evidence: `src/${id}.js:1 read in this session` })), requirementsCheck: 'SPEC.md and PLAN.md: each demo file maps to its own feature of the list', summary: 'the delivery matches the plan' } }
    }
    if (who.role === 'head') {
      if (refused(kit, body)) kit.log('head refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 300))
      if (chain?.status === 'planning') {
        const agent = kit.ctx.agents.get(record.session)
        if (agent !== undefined && kit.engine.planActive(agent)) {
          if (state.presented) return done('the plan waits for the person')
          state.presented = true
          return { tool: 'exit_plan_mode', input: { plan: '# Demo plan\n\nF001 in the workspace, F002 in a worktree of its own, H001 by the head.\n' } }
        }
        if (!state.proposed) {
          state.proposed = true
          return { tool: 'relay_propose', input: { groups: GROUPS, workerMcp: 'relay' } }
        }
        return done('proposed; the launch waits for the person')
      }
      if (chain?.status !== 'active') return done('nothing to do')
      const doc = featuresOf(kit, state.chainId)
      if (doc.features.find(item => item.id === 'H001')?.passes !== true) {
        if (state.ownAsked && !refused(kit, body)) return done('checking H001')
        state.ownAsked = true
        return { tool: 'relay_checkpoint', input: { features: [{ id: 'H001', passes: true, evidence: 'ran node check.js for H001: exit 0', coverage: 'full' }], note: 'H001 done' } }
      }
      const reviewing = chain.sessions.some(session => typeof session.featureReview === 'string' && session.retiredAt == null)
      if (doc.features.every(item => item.passes === true) && !reviewing && chain.review?.outcome === undefined) {
        if (state.finishAsked && !refused(kit, body)) return done('the finish runs')
        state.finishAsked = true
        return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0 in the workspace and in the worktree' } }
      }
      // Its own part is done: it can only wait for the workers.
      return done('F001 and F002 are with the workers; I wait for their report.')
    }
    if (who.role === 'worker' || /<relay_delegation>/.test(JSON.stringify(body.messages.slice(0, 6)))) {
      const id = workerFeature(body)
      const cwd = sessionCwd(body)
      state.workers[id] = record.session
      if (id === 'F002' && state.failWorker && !kit.events.some(event => event.session === record.session && event.type === 'turn/end' && event.data?.reason?.kind === 'error')) {
        return { error: { status: 503, type: 'overloaded_error', message: 'the provider is overloaded' } }
      }
      const file = join(cwd, 'src', `${id}.js`)
      if (!existsSync(file)) return { tool: 'write', input: { file_path: file, content: `export const ${id} = true\n` } }
      if (!state.release) return { text: `working on ${id}`, delay: 30_000 }
      const passed = featuresOf(kit, state.chainId).features.find(item => item.id === id)?.passes === true
      if (passed) return done(`${id} is done`)
      if (state.asked[id] && !refused(kit, body)) return done(`checking ${id}`)
      state.asked[id] = true
      // The worker in the shared workspace commits its file, as a worker does; the worktree's is committed by the host.
      if (id === 'F001' && git(cwd, 'status', '--porcelain', 'src/F001.js') !== '') {
        git(cwd, 'add', 'src/F001.js')
        git(cwd, 'commit', '-q', '-m', 'F001')
      }
      return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `wrote src/${id}.js; ran node check.js: exit 0`, coverage: 'full' }], note: `${id} done` } }
    }
    return done('ok')
  }
}

export const phases = [
  // ---- before the person leaves, and the first part of the unattended run ------------------------------------------
  async (kit) => {
    const { check, waitFor, log, sleep } = kit
    const state = { workers: {}, asked: {}, release: false, failWorker: true }
    const panelCalls = []
    const panel = async (method, ...args) => { panelCalls.push(method); return kit.panel(method, ...args) }
    const config = kit.engine.config
    check(config.requireCommandApproval === true && config.featureReview === true && config.independentReview === true && config.autoMergeOnFinish === true && config.goalRoundsPerHandoff === 16 && config.worktreeReserveGiB === 5, 'the plugin runs on its defaults', { requireCommandApproval: config.requireCommandApproval, featureReview: config.featureReview, goalRoundsPerHandoff: config.goalRoundsPerHandoff })
    const started = await startChain(kit, IDS.map(id => feature(id)), { cluster: true, tag: 'CLUSTER-HEAD', objective: 'three demo files, two of them built by workers' })
    state.chainId = started.chainId
    writeFileSync(join(started.dir, 'SPEC.md'), '# Spec\n\nDemo files, one feature each.\n')
    const head = started.agent
    check(kit.engine.planActive(head), 'the planning head is in plan mode')
    play(kit, state)

    // 1. The person approves the plan in the panel: the head's exit_plan_mode waits there as a question to-do.
    await kit.say(head.id, 'present the plan')
    const question = await waitFor(() => [...(kit.engine.headQuestions?.values() ?? [])].find(entry => entry.chainId === state.chainId), 'the plan review in the to-dos', 30000)
    check(question !== undefined && todos(kit).some(item => item.kind === 'question' && item.chainId === state.chainId), 'the plan review waits in the relay to-dos', todos(kit).map(item => item.kind))
    const approve = question?.questions[0]?.options.findIndex(option => option.label === 'Approve') ?? -1
    check(approve >= 0, 'the plan review offers Approve', question?.questions)
    await panel('answerQuestion', state.chainId, question?.id, approve)
    check(await waitFor(() => !kit.engine.planActive(head), 'plan mode ends', 15000), 'approving the plan in the panel ends plan mode')
    check(await waitFor(() => chainOf(kit, state.chainId)?.launchPlan?.groups !== undefined, 'the proposal', 30000), 'the head proposed the two groups')

    // 2. The launch waits for the commands (the default asks for approval); the person approves them in the panel.
    await waitFor(() => todos(kit).some(item => item.chainId === state.chainId && (item.kind === 'commands' || item.kind === 'launch')), 'the commands to-do', 20000)
    const before = todos(kit).filter(item => item.chainId === state.chainId).map(item => item.kind)
    check(chainOf(kit, state.chainId)?.status === 'planning' && before.includes('commands'), 'nothing launched before the person approved the commands; the panel asks for them', { status: chainOf(kit, state.chainId)?.status, todos: before })
    const { commands } = kit.engine.commandsOf(state.chainId, storeOf(kit, state.chainId).readFeatures(state.chainId))
    await panel('approveCommands', state.chainId, commands.filter(entry => entry.approved !== true).map(entry => entry.command))
    const leftAt = Date.now()
    log('the person left', panelCalls)
    kit.save({ chainId: state.chainId, head: head.id, leftAt, panelCalls })

    const launched = await waitFor(() => chainOf(kit, state.chainId)?.status === 'active' && chainOf(kit, state.chainId)?.launchPlan?.results?.length === 2 && chainOf(kit, state.chainId), 'the launch', 60000)
    check(launched !== undefined, 'the plugin launched both groups by itself', { status: chainOf(kit, state.chainId)?.status, plan: chainOf(kit, state.chainId)?.launchPlan })
    const results = chainOf(kit, state.chainId)?.launchPlan?.results ?? []
    const tree = results.find(item => item.worktree !== undefined)?.worktree
    check(results.length === 2 && results.filter(item => item.worktree !== undefined).length === 1 && tree !== undefined && existsSync(tree.path), 'one group runs in the workspace, the other in a worktree of its own', results.map(item => ({ id: item.id, launched: item.launched, worktree: item.worktree?.path })))

    // 3. The head passes its own feature, then only waits.
    check(await waitFor(() => featuresOf(kit, state.chainId).features.find(item => item.id === 'H001')?.passes === true, 'H001 passes', 60000), 'the head passed its own feature')
    await waitFor(() => head.status === 'idle', 'the head idle', 30000)
    const waitFrom = Date.now()

    // 4. The model fails the worktree worker's turn; the plugin resumes it after the backoff, with no blocker.
    const workerId = await waitFor(() => state.workers.F002, 'the F002 worker', 60000)
    const errorEnd = await waitFor(() => kit.events.find(event => event.session === workerId && event.type === 'turn/end' && event.data?.reason?.kind === 'error'), 'the worker\'s turn ends on the error', 150000)
    check(errorEnd !== undefined, 'the model failed the F002 worker until its turn ended on the error', { workerId })
    const resumed = await waitFor(() => auditLines(kit, state.chainId, 800).find(line => line.startsWith('goal.resumed') && line.includes(workerId) && line.includes('"why":"error"')), 'the worker resumed after the backoff', 120000)
    check(resumed !== undefined, 'the plugin resumed the worker after the backoff', auditLines(kit, state.chainId, 800).filter(line => line.startsWith('goal.')).slice(-8))
    check(await waitFor(() => kit.model.requests.some(item => item.session === workerId && item.at > (errorEnd?.at ?? 0) && item.step?.error === undefined), 'the worker asks again', 30000), 'the worker went on by itself')
    const blockers = chainOf(kit, state.chainId)
    check(blockers.blocker == null && blockers.sessions.every(session => session.blocker == null), 'a retried model error raised no blocker', blockers.blocker)

    // 5. The head's requests while it waits do not grow with the wait.
    const until = waitFrom + 2 * WAIT_WINDOW
    if (Date.now() < until) await sleep(until - Date.now())
    const windows = [headAsks(kit, head.id, waitFrom, waitFrom + WAIT_WINDOW), headAsks(kit, head.id, waitFrom + WAIT_WINDOW, until)]
    log('head requests per minute of waiting', windows)
    check(windows.every(count => count <= 2) && windows[1] <= Math.max(windows[0], 1), 'the waiting head spent at most 2 requests a minute, and no more in the second minute than in the first', windows)
    const chain = chainOf(kit, state.chainId)
    check(chain.status === 'active' && chain.currentSessionId === head.id && (chain.handoffCount ?? 0) === 0, 'no handoff and no pause while it waits', { status: chain.status, head: chain.currentSessionId, handoffs: chain.handoffCount })
    for (const id of Object.values(state.workers)) {
      const entry = chain.sessions.find(session => session.sessionId === id)
      check(entry !== undefined && entry.retiredAt == null && entry.userInterruptedAt == null, `worker ${id.slice(0, 16)} is neither retired nor marked interrupted`, entry)
    }
    kit.save({ chainId: state.chainId, head: head.id, leftAt, panelCalls, workers: state.workers, tree, waitWindows: windows })
    // The host stops here, with both workers still at work.
  },

  // ---- after the restart: the rest of the unattended run, then the person comes back --------------------------------
  async (kit) => {
    const { check, equal, waitFor, log, sleep } = kit
    const saved = kit.load()
    const state = { chainId: saved.chainId, workers: { ...saved.workers }, asked: {}, release: false, failWorker: false, presented: true, proposed: true, ownAsked: true }
    play(kit, state)
    const { chainId, head } = saved
    const seen = new Set()
    const watch = setInterval(() => { try { for (const item of todos(kit)) if (item.chainId === chainId) seen.add(item.kind) } catch { /* not loaded yet */ } }, 500)

    // The plugin loads the head and the workers by itself; the head still only waits.
    check(await waitFor(() => Object.values(saved.workers).every(id => kit.model.requests.some(item => item.session === id)), 'the workers ask the model again', 60000), 'after the restart both workers went on by themselves')
    const from = Date.now()
    await sleep(WAIT_WINDOW)
    const asked = headAsks(kit, head, from, Date.now())
    log('head requests in the minute after the restart', asked)
    check(asked <= 2, 'after the restart the waiting head still spent at most 2 requests a minute', { asked, before: saved.waitWindows })
    const revived = auditLines(kit, chainId, 800).filter(line => line.startsWith('session.revived'))
    check(Object.values(saved.workers).every(id => revived.some(line => line.includes(id))), 'the audit says the plugin loaded both workers', revived)

    // The workers report; the head finishes; nobody touches the panel.
    state.release = true
    const delivered = await waitFor(() => ['awaiting_acceptance', 'done', 'paused'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 240000)
    clearInterval(watch)
    const chain = chainOf(kit, chainId)
    check(delivered?.status === 'awaiting_acceptance', 'without the person, the chain went on to wait for the acceptance', { status: chain?.status, blocker: chain?.blocker, lastError: chain?.lastError, todos: [...seen] })
    const kinds = [...seen].filter(kind => kind !== 'review')
    check(kinds.length === 0, 'nothing waited for the person on the way (no command asked again, no blocker, no question)', [...seen])
    const audit = storeOf(kit, chainId).readAudit(chainId, 2000)
    const approvals = audit.filter(record => record.kind === 'commands.approved')
    check(approvals.length === 1 && Date.parse(approvals[0].at) <= saved.leftAt + 1000, 'the commands were approved once, before the person left; no command asked again', approvals.map(record => ({ at: record.at, actor: record.actor })))
    equal((chain?.launchPlan?.results ?? []).filter(item => item.worktree !== undefined).map(item => item.merge?.status ?? null), ['merged'], 'the worktree group was merged at the finish')

    // The final run ran every command for real on the delivered code: run there, or (#99) the run the merge of the
    // worktree group made in the workspace moments before, on the same commit with nothing changed since. Never a pass
    // taken from what a worker reported at its checkpoint (the 1.15.0 "reused, 0 ms").
    const finalAt = audit.findLastIndex(record => record.kind === 'verify.final')
    const runs = audit[finalAt]?.detail?.runs ?? []
    const lastChange = audit.findLastIndex((record, index) => index < finalAt && ['cluster.merged', 'cluster.work-committed', 'feature.passed'].includes(record.kind))
    const realRun = run => audit.some((record, index) => index > lastChange && index < finalAt && record.kind === 'verify.ran' && (record.detail?.runs ?? []).some(item => item.command === run.command && item.head === run.head && item.exitCode === 0 && item.durationMs > 0 && item.reused !== true))
    log('final runs', JSON.stringify(runs.map(run => ({ command: run.command?.slice(0, 40), exitCode: run.exitCode, reused: run.reused, durationMs: run.durationMs, head: run.head?.slice(0, 8) }))))
    check(runs.length > 0 && runs.every(run => run.exitCode === 0 && run.durationMs > 0 && (run.reused !== true || realRun(run))), 'the final run ran every command for real on the delivered code and each passed', runs)
    const sameCode = head => typeof head === 'string' && git(kit.ws, 'diff', '--name-only', head, '--', 'src', 'check.js', 'package.json') === ''
    check(runs.every(run => sameCode(run.head)), 'what the final run judged is what was delivered: no code changed since its commit', { runs: runs.map(run => run.head), head: git(kit.ws, 'rev-parse', 'HEAD') })

    // The person comes back and accepts.
    equal((await kit.panel('acceptChain', chainId))?.status, 'done', 'the person accepts the delivery')
    check(chainOf(kit, chainId)?.status === 'done', 'the chain is done')
    const tree = saved.tree
    const cleaned = await waitFor(() => storeOf(kit, chainId).readAudit(chainId, 2000).some(record => record.kind === 'cluster.worktree-removed') && !existsSync(join(tree.path, '.git')), 'the worktree cleaned up', 60000)
    check(cleaned === true, 'the worktree was cleaned up', { exists: existsSync(tree.path), audit: auditLines(kit, chainId, 800).filter(line => line.startsWith('cluster.')) })
    check(!git(kit.ws, 'worktree', 'list', '--porcelain').includes(tree.path.replace(/\\/g, '/')) && git(kit.ws, 'branch', '--list', tree.branch) === '', 'git lists neither the worktree nor its branch', git(kit.ws, 'worktree', 'list'))
    for (const id of GROUP_IDS) check(git(kit.ws, 'show', `HEAD:src/${id}.js`).includes(id), `src/${id}.js is in the workspace's history`)
    log('audit', auditLines(kit, chainId, 2000).map(line => line.split(' ')[0]).join(' '))
  },
]
