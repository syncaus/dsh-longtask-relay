// Review of 1.15.0, M23 (C02a): the host stops while a worktree group opens: its worktree is made and its worker got
// its brief, but the launch never wrote the group's result. After the restart the launch goes again and takes the
// worker and the worktree over: one worker, one worktree, the features its; no session or folder is left with nobody.
// The worker then passes its feature. In 1.15.0 the second launch is refused (the feature "is already delegated").
// DSH writes a new session down up to 200 ms after it opened, so the stop waits for that here (#3); a session it never
// wrote down is group-open-lost.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, featuresOf, isReviewBody, isWorkerBody, lastText, reviewAnswer, startChain } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, requireHumanAcceptedCoverage: false, worktreeReserveGiB: 1, worktreeBudgetGiB: 0.2 }
export const timeout = 150
export const sources = ['M23']

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const worktreeCount = ws => git(ws, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length

/** What DSH keeps of one session on disk. */
const savedFiles = sessionId => readdirSync(process.env.DSH_HOME, { recursive: true }).filter(name => name.includes(sessionId)).map(name => join(process.env.DSH_HOME, name))

/** The session's log is published: DSH makes its folder first, with nothing in it a restart could load. */
const isSaved = sessionId => savedFiles(sessionId).some(path => /\.jsonl(\.zstd)?$/.test(path))

/** @param {boolean} lost - the host stops before it wrote the worker's session down: a new one takes the group. */
export const openCrash = lost => [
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
    // The person approved the plan: plan mode ends (R02a reads it per session), so relay_propose is taken.
    kit.ctx.get('agentPresets')?.serviceFor?.(started.agent, 'planMode')?.set(started.agent, false)
    model.play(started.isHead, [{ tool: 'relay_propose', input: { groups: [{ title: 'group one', features: ['F001'], isolation: 'worktree', reason: 'own file' }], workerMcp: 'relay' } }, { text: 'proposed' }])
    await kit.say(started.agent.id, 'the plan is fine, propose the groups')
    check(await waitFor(() => stopped, 'the worker to get its brief', 60000), 'the worker got its brief')
    const chain = chainOf(kit, started.chainId)
    check(chain.status === 'planning', 'the launch did not finish before the host stopped', chain.status)
    log('before the stop', { results: chain.launchPlan?.results, partial: chain.launchPlan?.partial, worktrees: worktreeCount(kit.ws) })
    kit.save({ chainId: started.chainId, headId: started.agent.id, workerId: stopped })
    // At the exit, after the last write the host could still make.
    if (lost) process.on('exit', () => { for (const path of savedFiles(stopped)) rmSync(path, { recursive: true, force: true }) })
    else check(await waitFor(() => isSaved(stopped), 'the worker\'s session on disk', 10000), 'DSH wrote the worker\'s session down before it stopped')
  },
  async (kit) => {
    const { model, waitFor, check, equal, log, ctx, ws } = kit
    const { chainId, headId, workerId: first } = kit.load()
    let workerId = first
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
    // P53: nobody opens the planning session: the plugin loads it after the restart, and the launch the stop cut off
    // goes again by itself (not given up because the planning session was not loaded yet).
    check(await waitFor(() => ctx.get('agents').get(headId) !== undefined, 'the planning session to be loaded by the plugin', 30000), 'the plugin loaded the planning session again')
    check(await waitFor(() => chainOf(kit, chainId)?.status === 'active', 'a launch by itself', 60000), 'the launch went again by itself after the restart', { status: chainOf(kit, chainId)?.status, auto: chainOf(kit, chainId)?.launchPlan?.auto })
    const chain = chainOf(kit, chainId)
    check(chain?.launchPlan?.auto?.status === 'launched', 'launched by the plugin, not from the panel', chain?.launchPlan?.auto)
    const result = chain?.launchPlan?.results?.find(item => item.id === 'G1')
    if (lost) {
      workerId = result?.sessionId
      check(result?.launched === true && typeof workerId === 'string' && workerId !== first, 'a new worker takes the group of the one DSH never saved', result)
      check(chain?.sessions.every(session => session.blocker == null) && !auditLines(kit, chainId, 300).some(line => line.startsWith('blocker.set')), 'nothing is left for a person to do')
    } else check(result?.launched === true && result.sessionId === workerId, 'the worker that got its brief keeps the group', result)
    check(result?.worktree !== undefined && existsSync(result.worktree.path), 'the group keeps its worktree', result?.worktree)
    cwd = result?.worktree?.sessionCwd
    equal(worktreeCount(ws), 2, 'the workspace and the one group worktree: no folder left with nobody')
    equal(chain?.sessions.filter(session => session.role === 'worker').map(session => session.sessionId), [workerId], 'one worker in the chain: no second session')
    equal(featuresOf(kit, chainId)?.features.find(item => item.id === 'F001')?.assignedSessionId, workerId, 'F001 is the worker\'s')
    check(chain?.lastError == null, 'no group is said to have failed', chain?.lastError)
    // P53: the worker is loaded by the plugin too, and goes on in its worktree by the goal seeded before the stop.
    check(await waitFor(() => ctx.get('agents').get(workerId) !== undefined, 'the worker to be loaded by the plugin', 30000), 'the plugin loaded the worker again')
    check(await waitFor(() => featuresOf(kit, chainId)?.features[0]?.passes === true, 'F001 to pass', 60000), 'the worker passed its feature in the group worktree by its goal', featuresOf(kit, chainId)?.features[0])
    const noGoal = kit.warnings?.filter?.(line => /has no goal/.test(line)) ?? []
    check(noGoal.length <= 2, 'the "has no goal" warning is not repeated every second', noGoal.length)
    log('audit', auditLines(kit, chainId, 300).filter(line => /^cluster\.|^delegation\.|^feature\.assigned|^session\.reviv/.test(line)))
  },
]

export const phases = openCrash(false)
