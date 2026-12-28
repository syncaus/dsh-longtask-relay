// H17 (E06b), three legs of one chain on the real host:
// (A) the head sends relay_checkpoint ready and a git commit in one batch: the commit completes and the turn ends before
//     the handoff (1.15.0: the handoff at the step boundary cancelled the commit).
// (B) the first successor starts a background job and reports ready: the second successor's brief names the job (id,
//     command, where its output goes); when the job ends its output reaches the second successor, and the retired one
//     is not woken (1.15.0: nobody was told, and the job's end woke the retired head).
// (C) the last write of the next handoff fails: the successor it opened is stopped with its goal paused; once the person
//     resumes the chain, one new head works and the stopped one stays still (1.15.0: the stopped one went on working,
//     and the resume opened another beside it).
import { execFileSync } from 'node:child_process'
import { frozenChain } from '../chain-kit.mjs'
import { auditLines, brief, feature, mark, storeOf } from '../lib.mjs'

export const sources = ['H17']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 60 }
export const timeout = 300

const said = (record, text) => JSON.stringify(record.body.messages).includes(text)

export default async (kit) => {
  const { model, check, waitFor, sleep, log } = kit
  const { agent, chainId, dir, isHead } = await frozenChain(kit, [feature('F001')])
  const chain = () => storeOf(kit, chainId)?.readChain(chainId)
  const dump = () => { for (const record of model.requests) log('request', (record.session ?? 'title').slice(8, 16), JSON.stringify(record.step ?? {}).slice(0, 90)) }
  const isLeg1 = body => mark('LEG-ONE')(body) && !mark('LEG-TWO')(body)
  const isLeg2 = body => mark('LEG-TWO')(body) && !mark('LEG-THREE')(body)
  // A head with nothing to do answers slowly, or its goal rounds run out in seconds and hand the chain off on their own.
  model.fallback = () => ({ text: 'ok, nothing more to do in this turn.', delay: 2500 })
  // The real host's shell tool: pwsh on Windows, bash elsewhere.
  const windows = process.platform === 'win32'
  const shell = windows ? 'pwsh' : 'bash'
  const commit = windows
    ? "Start-Sleep -Seconds 4; git -c commit.gpgsign=false commit -q --allow-empty -m WRAP-COMMIT; if ($LASTEXITCODE -eq 0) { 'COMMITTED' }"
    : 'sleep 4 && git -c commit.gpgsign=false commit -q --allow-empty -m WRAP-COMMIT && echo COMMITTED'
  const slowJob = windows ? "Start-Sleep -Seconds 25; 'JOB-OUTPUT-END'" : 'sleep 25; echo JOB-OUTPUT-END'

  // (A) ready and a git commit in one batch.
  brief(dir, 'LEG-ONE: pass F001')
  model.play(isHead, [
    { tools: [{ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up' } }, { tool: shell, input: { command: commit, description: 'Commit the wrap-up' } }] },
    { text: 'COMMIT-TURN-DONE' },
  ])
  // (B) the first successor leaves a background job running and reports ready.
  model.play(isLeg1, [
    { tool: shell, input: { command: slowJob, run_in_background: true, description: 'Run the slow job' }, delay: 1500 },
    { tool: 'relay_checkpoint', input: { ready: true, note: 'the job runs on' }, delay: 1500 },
    { text: 'LEG-ONE-DONE' },
  ])
  const leg2 = model.play(isLeg2, [{ text: 'LEG-TWO-READ' }])
  await kit.say(agent.id, 'wrap up and commit')
  const first = await waitFor(() => (chain()?.currentSessionId !== agent.id ? chain().currentSessionId : undefined), 'the first handoff', 60000)
  if (!check(first !== undefined, 'the chain went to a successor')) return dump()
  const commits = execFileSync('git', ['log', '--format=%s'], { cwd: kit.ws, encoding: 'utf8' })
  check(/WRAP-COMMIT/.test(commits), 'the git commit sent with ready completed', commits)
  check(model.requests.some(record => record.session === agent.id && record.step?.text === 'COMMIT-TURN-DONE'), 'the turn that sent them ended before the handoff')
  check(model.requests.some(record => record.session === agent.id && kit.toolResults(record.body).some(text => /COMMITTED/.test(text))), 'the head read the commit\'s result')

  brief(dir, 'LEG-TWO: pass F001, second leg')
  const second = await waitFor(() => (![agent.id, first].includes(chain()?.currentSessionId) ? chain().currentSessionId : undefined), 'the second handoff', 60000)
  if (!check(second !== undefined, 'the chain went to a second successor')) return dump()
  const started = model.requests.filter(record => record.session === first).flatMap(record => kit.toolResults(record.body)).join('\n')
  const jobId = /\b((?:bash|pwsh)-[0-9a-z-]+)/i.exec(started)?.[1]
  check(jobId !== undefined, 'the first successor started a background job', started.slice(-400))
  const read = await waitFor(() => model.requests.find(record => record.session === second && said(record, '<relay_background_jobs>')), 'the brief with the jobs', 20000)
  if (check(read !== undefined, 'the second successor\'s brief names the jobs left running')) {
    check(jobId !== undefined && said(read, jobId), 'with the job id', jobId)
    check(said(read, windows ? 'Start-Sleep -Seconds 25' : 'sleep 25; echo JOB-OUTPUT-END'), 'with its command')
    check(said(read, 'relay_job_settled'), 'and how its output reaches the new head')
  }
  const settled = await waitFor(() => model.requests.find(record => record.session === second && said(record, '<relay_job_settled>')), 'the job\'s end at the new head', 60000)
  if (check(settled !== undefined, 'the new head is told when the job ends')) check(said(settled, 'JOB-OUTPUT-END'), 'with the end of its output')
  const firstAfter = kit.requestsOf(first)
  await sleep(5000)
  check(kit.requestsOf(first) === firstAfter, 'the retired head is not woken by the job\'s end', { before: firstAfter, after: kit.requestsOf(first) })

  // (C) the last write of the third handoff fails.
  brief(dir, 'LEG-THREE: pass F001, third leg')
  const store = storeOf(kit, chainId)
  const update = store.update
  store.update = (id, mutate) => update.call(store, id, (record) => {
    mutate(record)
    if (record.currentSessionId !== second) throw Object.assign(new Error('EPERM: operation not permitted, rename relay.json'), { code: 'EPERM' })
  })
  leg2.steps.length = 0
  leg2.steps.push({ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up the second leg' } }, { text: 'LEG-TWO-DONE' })
  await kit.say(second, 'wrap up now')
  const failed = await waitFor(() => chain()?.pausedBy === 'handoff-failed', 'the failed handoff', 60000)
  store.update = update
  if (!check(failed !== undefined, 'the handoff failed on its last write and paused the chain')) return dump()
  const orphan = chain().pendingHandoff?.sessionId
  check(typeof orphan === 'string', 'the opened successor is on record', chain().pendingHandoff)
  const orphanAgent = kit.ctx.agents.get(orphan)
  check(orphanAgent !== undefined && kit.goal(orphanAgent)?.phase === 'paused', 'its goal is paused', orphanAgent === undefined ? 'not loaded' : kit.goal(orphanAgent))
  check(await waitFor(() => orphanAgent?.status === 'idle', 'the opened successor idle', 10000), 'it was stopped')
  check(auditLines(kit, chainId).some(line => /handoff\.successor-stopped/.test(line)), 'the stop is in the audit')
  const orphanBefore = kit.requestsOf(orphan)
  await sleep(6000)
  check(kit.requestsOf(orphan) === orphanBefore, 'the stopped successor does nothing while the chain is paused', { before: orphanBefore, after: kit.requestsOf(orphan) })

  // The person resumes; the head reports ready again and one new head takes over.
  kit.panel('setPaused', chainId, false)
  leg2.steps.length = 0
  leg2.steps.push({ tool: 'relay_checkpoint', input: { ready: true, note: 'wrapping up again' } }, { text: 'LEG-TWO-AGAIN' })
  await kit.say(second, 'the disk is back, wrap up again')
  const third = await waitFor(() => (![second, orphan].includes(chain()?.currentSessionId) ? chain().currentSessionId : undefined), 'the handoff after the resume', 60000)
  if (!check(third !== undefined, 'after the resume the chain went to a new head')) return dump()
  await sleep(8000)
  check(kit.requestsOf(third) > 0, 'the new head works')
  check(kit.requestsOf(orphan) === orphanBefore, 'the stopped successor still does nothing', { before: orphanBefore, after: kit.requestsOf(orphan) })
  check(kit.goal(orphanAgent)?.phase === 'paused', 'and its goal stays paused')
  dump()
}
