// H05 (gate-7, panel-2): DSH restarts while a delivery waits for the person's acceptance; after the restart nobody opens
// the head, and the person rejects the delivery in the panel. The reason is kept as untold while the head is not there,
// the plugin loads the head, and the head hears the reason first and goes back to work on it. (1.15.0: the reason was
// lost, and the opened head was told to finish again, which sent the same code back to acceptance.)
import { isReviewBody } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, firstText, lastText, startChain } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanFinish: true, goalRoundsPerHandoff: 200 }
export const timeout = 150

const TAG = 'RESTART-REJECT'
const REASON = 'the export button writes an empty file'
const isHeadBody = (kit, body) => !isReviewBody(body) && firstText(kit, body).includes(TAG)

export const phases = [
  async (kit) => {
    const { model, check, waitFor } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')], { tag: TAG })
    model.play(isHead, [
      { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
      { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js for F001: exit 0', coverage: 'full' }, { id: 'F002', passes: true, evidence: 'ran node check.js for F002: exit 0', coverage: 'full' }], note: 'both done' } },
      { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } },
      { text: 'delivered; waiting for the acceptance' },
    ])
    model.fallback = () => ({ text: 'head: waiting', delay: 500 })
    await kit.say(agent.id, `${TAG}: freeze the list, do the features and finish`)
    const waiting = await waitFor(() => chainOf(kit, chainId)?.status === 'awaiting_acceptance', 'the delivery waits for acceptance', 90000)
    check(waiting, 'the delivery waits for the person\'s acceptance before the host stops', { status: chainOf(kit, chainId)?.status, audit: auditLines(kit, chainId, 400).slice(-8) })
    await waitFor(() => agent.status === 'idle', 'the head idle', 20000)
    kit.save({ chainId, head: agent.id })
  },
  async (kit) => {
    const { model, check, waitFor, log } = kit
    const { chainId, head } = kit.load()
    const heard = []
    model.fallback = (body) => {
      if (!isHeadBody(kit, body)) return { text: 'ok' }
      const text = lastText(kit, body)
      heard.push(text)
      if (text.includes(REASON)) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', notes: `rework: ${REASON}` }], note: `rework F002: ${REASON}` } }
      return { text: 'head: on it', delay: 500 }
    }
    // Wait for this host's plugin to be up before pressing in the panel.
    await waitFor(() => { try { return chainOf(kit, chainId)?.status === 'awaiting_acceptance' } catch { return false } }, 'the chain', 20000)
    check(kit.ctx.agents.get(head) === undefined, 'nobody opened the head after the restart')
    const rejected = await kit.panel('rejectChain', chainId, REASON)
    check(rejected?.status === 'active', 'the panel rejects the delivery', rejected)
    const kept = chainOf(kit, chainId).untold ?? []
    check(kept.some(item => item.to === 'head' && item.text.includes(REASON)) || kit.ctx.agents.get(head) !== undefined, 'the reason is kept as untold while the head is not loaded', kept)
    const asked = await waitFor(() => model.requests.find(record => isHeadBody(kit, record.body) && lastText(kit, record.body).includes(REASON)), 'the head hears the reason', 45000)
    check(asked !== undefined, 'the plugin loads the head and it hears the reason', { loaded: kit.ctx.agents.get(head) !== undefined, heard: heard.map(text => text.slice(0, 200)), audit: auditLines(kit, chainId, 400).slice(-10) })
    const before = heard.slice(0, heard.findIndex(text => text.includes(REASON)))
    check(!before.some(text => /relay_finish_ready|Call relay_finish now/.test(text)), 'the head is not told to finish the same code again first', before.map(text => text.slice(0, 200)))
    check(await waitFor(() => (chainOf(kit, chainId).untold ?? []).length === 0, 'nothing untold', 20000), 'nothing is left untold')
    check(await waitFor(() => /rework/.test(featuresOf(kit, chainId).features.find(item => item.id === 'F002')?.notes ?? ''), 'the head works on the reason', 30000), 'the head goes back to work on the reason')
    check(chainOf(kit, chainId).status === 'active', 'the chain is back at work', chainOf(kit, chainId).status)
    log('audit', auditLines(kit, chainId, 400).slice(-12).map(line => line.split(' ')[0]).join(' '))
  },
]
