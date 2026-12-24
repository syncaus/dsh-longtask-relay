// Review of 1.15.0, M23 (C02a): the host stops while a worktree group opens: its worktree is made and its worker got
// its brief, but the launch never wrote the group's result. After the restart the launch goes again and takes the
// worker and the worktree over: one worker, one worktree, the features its; no session or folder is left with nobody.
// The worker then passes its feature. In 1.15.0 the second launch is refused (the feature "is already delegated").
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, featuresOf, isReviewBody, isWorkerBody, lastText, reviewAnswer, startChain } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, requireHumanAcceptedCoverage: false, worktreeReserveGiB: 1, worktreeBudgetGiB: 0.2 }
export const timeout = 150
export const sources = ['M23']

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const worktreeCount = ws => git(ws, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length

export const phases = [
  async (kit) => {
    const { model, waitFor, check, log, engine } = kit
    const started = await startChain(kit, [feature('F001')], { cluster: true, tag: 'CLUSTER-HEAD' })
    writeFileSync(join(started.dir, 'SPEC.md'), '# Spec\n\nDemo files, one feature each.\n')
    model.fallback = body => (isReviewBody(body) ? reviewAnswer(kit, body, ['F001']) : { text: isWorkerBody(body) ? 'worker: reading the brief' : 'waiting for the launch' })
    // The host stops right after the worker got its brief, before the launch writes the group's result.
    const real = Object.getPrototypeOf(engine).spawnWorker
    let stopped
    engine.spawnWorker = async function (...args) {
      const worker = await real.apply(this, args)
      stopped = worker.sessionId
      return new Promise(() => {})
    }
    model.play(started.isHead, [{ tool: 'relay_propose', input: { groups: [{ title: 'group one', features: ['F001'], isolation: 'worktree', reason: 'own file' }], workerMcp: 'relay' } }, { text: 'proposed' }])
    await kit.say(started.agent.id, 'the plan is fine, propose the groups')
    check(await waitFor(() => stopped, 'the worker to get its brief', 60000), 'the worker got its brief')
    const chain = chainOf(kit, started.chainId)
    check(chain.status === 'planning', 'the launch did not finish before the host stopped', chain.status)
    log('before the stop', { results: chain.launchPlan?.results, partial: chain.launchPlan?.partial, worktrees: worktreeCount(kit.ws) })
    kit.save({ chainId: started.chainId, headId: started.agent.id, workerId: stopped })
  },
  async (kit) => {
    const { model, waitFor, check, equal, log, ctx, ws } = kit
    const { chainId, headId, workerId } = kit.load()
    let wrote = false
    let cwd
    // The worker is told apart by its session: after the restart its first messages are not what the brief made them.
    model.fallback = (body, record) => {
      if (isReviewBody(body)) return reviewAnswer(kit, body, ['F001'])
      if (record.session !== workerId) return { text: 'waiting for the worker', delay: 3000 }
      if (/"ok":\s*(true|false)/.test(lastText(kit, body))) return { text: 'F001 is done' }
      if (!wrote && cwd !== undefined) {
        wrote = true
        return { tool: 'write', input: { file_path: join(cwd, 'src', 'F001.js'), content: 'export const F001 = true\n' } }
      }
      return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'wrote src/F001.js; node check.js exits 0', coverage: 'full' }] } }
    }
    // The planning session is opened again, as a person does; the launch goes by itself or from the panel's card.
    const head = await ctx.get('sessionController').resolveAgent(headId)
    check(head.agent?.id === headId, 'the planning session is loaded again', head.error?.message)
    if (!(await waitFor(() => chainOf(kit, chainId)?.status === 'active', 'a launch by itself', 5000))) {
      try {
        await kit.panel('launchCluster', chainId)
      } catch (error) {
        log('the launch from the panel was refused:', error?.message)
      }
    }
    const chain = chainOf(kit, chainId)
    check(chain?.status === 'active', 'the launch went through after the restart', { status: chain?.status, lastError: chain?.lastError, auto: chain?.launchPlan?.auto })
    const result = chain?.launchPlan?.results?.find(item => item.id === 'G1')
    check(result?.launched === true && result.sessionId === workerId, 'the worker that got its brief keeps the group', result)
    check(result?.worktree !== undefined && existsSync(result.worktree.path), 'the group keeps its worktree', result?.worktree)
    cwd = result?.worktree?.sessionCwd
    equal(worktreeCount(ws), 2, 'the workspace and the one group worktree: no folder left with nobody')
    equal(chain?.sessions.filter(session => session.role === 'worker').map(session => session.sessionId), [workerId], 'one worker in the chain: no second session')
    equal(featuresOf(kit, chainId)?.features.find(item => item.id === 'F001')?.assignedSessionId, workerId, 'F001 is the worker\'s')
    check(chain?.lastError == null, 'no group is said to have failed', chain?.lastError)
    // The worker goes on in its worktree once its session is open again (this branch's plugin does not open sessions
    // after a restart by itself; a person does, as with the planning session): its goal was seeded before the stop.
    const worker = await ctx.get('sessionController').resolveAgent(workerId)
    check(worker.agent?.id === workerId, 'the worker session is there to be loaded', worker.error?.message)
    if (!(await waitFor(() => featuresOf(kit, chainId)?.features[0]?.passes === true, 'the worker by its goal', 20000))) {
      log('the worker did not go on by its goal; it is told to go on')
      await kit.say(workerId, 'go on with your feature')
    }
    check(await waitFor(() => featuresOf(kit, chainId)?.features[0]?.passes === true, 'F001 to pass', 60000), 'the worker passed its feature in the group worktree', featuresOf(kit, chainId)?.features[0])
    log('audit', auditLines(kit, chainId, 300).filter(line => /^cluster\.|^delegation\.|^feature\.assigned/.test(line)))
  },
]
