// H05 (drive-7): DSH restarts while the head of a chain is driving its goal rounds; after the restart nobody opens that
// session. The plugin loads the head itself (sessionController.resolveAgent): it asks the model again within 30 seconds
// and passes the features left. (1.15.0: the head was not loaded, 0 plugin timers, the chain sat active with no to-do.)
import { isReviewBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, firstText, playChain, startChain } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 150

const TAG = 'RESTART-HEAD'
const isHeadBody = (kit, body) => !isReviewBody(body) && firstText(kit, body).includes(TAG)

export const phases = [
  async (kit) => {
    const { model, check, waitFor } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002'), feature('F003')], { tag: TAG })
    model.play(isHead, [
      { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
      { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }], note: 'F001 done' } },
      { text: 'F001 done; F002 next' },
    ])
    // Its goal rounds go on, slowly, without passing anything more before the restart.
    model.fallback = () => ({ text: 'head: working on F002', delay: 1500 })
    await kit.say(agent.id, `${TAG}: freeze the list and do the features`)
    check(await waitFor(() => featuresOf(kit, chainId).features.find(item => item.id === 'F001')?.passes === true, 'F001 passes', 60000), 'F001 passed before the restart')
    const passedAt = Date.now()
    check(await waitFor(() => model.requests.some(record => record.at > passedAt + 500 && isHeadBody(kit, record.body)), 'a goal round after F001', 30000), 'the head is in its goal rounds when the host stops')
    kit.save({ chainId, head: agent.id })
  },
  async (kit) => {
    const { model, check, waitFor, log } = kit
    const { chainId, head } = kit.load()
    const t0 = Date.now()
    playChain(kit, () => ({ chainId }))
    const asked = await waitFor(() => model.requests.find(record => isHeadBody(kit, record.body)), 'the head asks the model again', 30000)
    check(asked !== undefined, 'the head goes on by itself within 30 seconds of the restart', { loaded: kit.ctx.agents.get(head) !== undefined, audit: auditLines(kit, chainId, 400).slice(-8) })
    if (asked !== undefined) log('the head asked again after', `${Math.round((asked.at - t0) / 1000)}s`)
    const done = await waitFor(() => featuresOf(kit, chainId).features.every(item => item.passes === true), 'every feature passes', 60000)
    check(done, 'the head passes the features left', featuresOf(kit, chainId).features.map(item => `${item.id}:${item.passes}`))
    check(auditLines(kit, chainId, 400).some(line => line.startsWith('session.revived') && line.includes(head)), 'the audit says the plugin loaded the head')
    check(chainOf(kit, chainId).blocker == null, 'no blocker', chainOf(kit, chainId).blocker)
  },
]
