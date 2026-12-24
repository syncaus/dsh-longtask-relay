// H05 (drive-7): DSH restarts while a delegated worker is in its goal rounds; after the restart nobody opens the head or
// the worker. The plugin loads both (sessionController.resolveAgent): the worker asks the model again within 30 seconds
// and passes its feature, the head passes its own. (1.15.0: neither was loaded; 「继续」 in the panel answered
// `not loaded`.)
import { isReviewBody, isWorkerBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, startChain } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 150

const roleOf = body => isReviewBody(body) ? 'review' : isWorkerBody(body) ? 'worker' : 'head'
const workerOf = (kit, chainId) => chainOf(kit, chainId).sessions.find(item => typeof item.parentSessionId === 'string' && item.role !== 'reviewer')?.sessionId

export const phases = [
  async (kit) => {
    const { model, check, waitFor } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')])
    model.play(isHead, [
      { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
      { tool: 'relay_spawn', input: { features: ['F003'] } },
      { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }], note: 'F001 done' } },
      { text: 'F003 is with a worker; F002 next' },
    ])
    // Both go on with their goal rounds, slowly, without passing anything more before the restart.
    model.fallback = body => ({ text: `${roleOf(body)}: working on it`, delay: 1500 })
    await kit.say(agent.id, 'freeze the list, delegate F003 and do the rest')
    const worker = await waitFor(() => workerOf(kit, chainId), 'the worker', 40000)
    check(typeof worker === 'string', 'F003 went to a worker')
    const spawnedAt = Date.now()
    check(await waitFor(() => model.requests.filter(record => record.at > spawnedAt && roleOf(record.body) === 'worker').length >= 2, 'the worker at work', 40000), 'the worker is in its goal rounds when the host stops')
    check(await waitFor(() => featuresOf(kit, chainId).features.find(item => item.id === 'F001')?.passes === true, 'F001 passes', 30000), 'F001 passed before the restart')
    kit.save({ chainId, head: agent.id, worker })
  },
  async (kit) => {
    const { model, check, waitFor, log } = kit
    const { chainId, head, worker } = kit.load()
    const t0 = Date.now()
    const passed = id => featuresOf(kit, chainId).features.find(item => item.id === id)?.passes === true
    const tried = { worker: 0, head: 0 }
    model.fallback = (body) => {
      const role = roleOf(body)
      if (role === 'review') return { text: 'reviewed' }
      const id = role === 'worker' ? 'F003' : 'F002'
      // One checkpoint each few requests until it passes (the verify run takes a moment).
      if (!passed(id) && tried[role]++ % 3 === 0) return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' }], note: `${id} done` } }
      return { text: `${role}: ${passed(id) ? 'my part is done' : 'checking'}`, delay: 1000 }
    }
    const asked = await waitFor(() => model.requests.find(record => roleOf(record.body) === 'worker'), 'the worker asks the model again', 30000)
    check(asked !== undefined, 'the worker goes on by itself within 30 seconds of the restart', { loaded: kit.ctx.agents.get(worker) !== undefined, audit: auditLines(kit, chainId, 400).slice(-8) })
    if (asked !== undefined) log('the worker asked again after', `${Math.round((asked.at - t0) / 1000)}s`)
    check(await waitFor(() => passed('F003'), 'F003 passes', 60000), 'the worker passes its feature')
    check(await waitFor(() => passed('F002'), 'F002 passes', 60000), 'the head passes the feature left')
    const revived = auditLines(kit, chainId, 400).filter(line => line.startsWith('session.revived'))
    check(revived.some(line => line.includes(worker)) && revived.some(line => line.includes(head)), 'the audit says the plugin loaded the worker and the head', revived)
    check(chainOf(kit, chainId).blocker == null && chainOf(kit, chainId).sessions.every(item => item.blocker == null), 'no blocker')
  },
]
