// H07 (drive-4): one reply of the head and one of a worker stop at the output limit; DSH ends their turns on
// max-tokens and the round driver disarms both goals. The plugin resumes each at once: the next request comes within
// seconds, the audit says why, no blocker. (1.15.0: after the cut 0 steps, no blocker, no to-do.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H07']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 150

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
  const cut = { head: true, worker: true }
  const roleOf = body => isWorkerBody(body) ? 'worker' : 'head'
  model.fallback = (body) => {
    if (isReviewBody(body)) return { text: 'reviewed' }
    const role = roleOf(body)
    if (cut[role]) {
      cut[role] = false
      return { text: `${role}: a very long answer that does not fit`, maxTokens: true }
    }
    return { text: `${role}: working on it`, delay: 2000 }
  }
  const asked = (role, since) => model.requests.filter(record => !record.title && record.at > since && roleOf(record.body) === role).length
  const cutEnd = sessionId => kit.events.find(event => event.session === sessionId && event.type === 'turn/end' && event.data?.reason?.kind === 'max-tokens')
  const resumed = sessionId => auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.resumed') && line.includes(sessionId) && line.includes('"why":"max-tokens"')).length

  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'relay_spawn', input: { features: ['F003'] } }, { text: 'F003 is with a worker; I go on with F001' }])
  await kit.say(agent.id, 'freeze the list and delegate F003')
  const workerId = await waitFor(() => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')?.sessionId, 'the worker', 40000)
  check(typeof workerId === 'string', 'F003 went to a worker')

  const headCut = await waitFor(() => cutEnd(agent.id), 'the head\'s turn ends at the output limit', 40000)
  const workerCut = await waitFor(() => cutEnd(workerId), 'the worker\'s turn ends at the output limit', 40000)
  check(headCut !== undefined && workerCut !== undefined, 'both turns ended on max-tokens', { head: headCut?.data?.reason, worker: workerCut?.data?.reason })
  check(await waitFor(() => asked('head', headCut?.at ?? 0) > 0, 'the head goes on', 15000), 'the head goes on at once after the cut')
  check(await waitFor(() => asked('worker', workerCut?.at ?? 0) > 0, 'the worker goes on', 15000), 'the worker goes on at once after the cut')
  // A notice queued behind the cut turn runs first; the goal is resumed once that turn is over.
  check(await waitFor(() => resumed(agent.id) > 0 && resumed(workerId) > 0, 'both goals resumed', 15000), 'the audit says both goals were resumed after max-tokens', auditLines(kit, chainId, 400).filter(line => line.startsWith('goal.')))
  check(chainOf(kit, chainId).blocker == null, 'no blocker', chainOf(kit, chainId).blocker)
  log('done', chainOf(kit, chainId).status)
}
