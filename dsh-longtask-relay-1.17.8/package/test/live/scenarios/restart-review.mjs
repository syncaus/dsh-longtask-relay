// H05 (gate-4, native-03, native-04): DSH restarts while a review is open: the mapping review before the freeze, a
// feature review, then the final review, one restart each. A native reviewer does not come back after a restart; the
// plugin opens the review again and its verdict moves the chain on. (1.15.0: the chain stood "in review" for good.)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { headText } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf, lastText, mark } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: true, independentReview: true, requireHumanFinish: true, goalRoundsPerHandoff: 200 }
export const timeout = 180

const TAG = 'RESTART-REVIEW'
const HANG = { text: 'reviewer: still reading', delay: 600000 }
const kindOf = (body) => {
  const head = headText(body)
  if (/You are the independent reviewer of the feature list/.test(head)) return 'mapping'
  if (/<relay_feature_review>/.test(head)) return 'feature'
  if (/<relay_review>/.test(head)) return 'final'
  return head.includes(TAG) ? 'head' : 'other'
}
const answered = (kit, body) => /tool_result/.test(lastText(kit, body)) && /"ok":\s*true/.test(lastText(kit, body))

/**
 * The model for every role. `hang` names the review kind whose reviewer never answers in this phase; `heads` says which
 * features the head may pass in this phase.
 */
function play(kit, chainId, { hang, heads }) {
  kit.model.fallback = (body) => {
    const kind = kindOf(body)
    const ids = featuresOf(kit, chainId()).features.map(item => item.id)
    if (kind === hang) return HANG
    if (kind === 'mapping' || kind === 'final' || kind === 'feature') {
      if (answered(kit, body)) return { text: 'done' }
      if (kind === 'mapping') return { tool: 'relay_review', input: { verdicts: ids.map(id => ({ id, verdict: 'match' })), summary: 'each feature carries its item' } }
      if (kind === 'feature') {
        const id = /\b(F\d{3})\b/.exec(headText(body))?.[1]
        return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
      }
      return { tool: 'relay_review', input: { verdicts: ids.map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: the demo features map to the feature list, each read in check.js', summary: 'the delivery matches the plan' } }
    }
    if (kind !== 'head') return { text: 'ok' }
    const chain = chainOf(kit, chainId())
    if (chain.status === 'initializing') {
      // Only when asked to (the person, or the plugin after a restart): the list is written before that.
      if (/freeze the list|interrupted by a restart/.test(lastText(kit, body)) && (chain.mappingReview?.status !== 'running' || /interrupted by a restart/.test(lastText(kit, body)))) return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
      return { text: 'head: waiting for the mapping review', delay: 1000 }
    }
    const open = featuresOf(kit, chainId()).features.filter(item => item.passes !== true && heads.includes(item.id))
    if (chain.status === 'active' && open.length > 0) return { tool: 'relay_checkpoint', input: { features: [{ id: open[0].id, passes: true, evidence: `ran node check.js for ${open[0].id}: exit 0`, coverage: 'full' }], note: `${open[0].id} done` } }
    if (chain.status === 'active' && heads.length === ids.length && featuresOf(kit, chainId()).features.every(item => item.passes === true) && (chain.reviewsOwed ?? []).length === 0) {
      return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    }
    return { text: 'head: waiting', delay: 1000 }
  }
}

const requestsOf = (kit, kind, since) => kit.model.requests.filter(record => record.at >= since && kindOf(record.body) === kind)

export const phases = [
  async (kit) => {
    const { model, open, say, waitFor, engine, check } = kit
    mkdirSync(join(kit.ws, '.relay', 'sets'), { recursive: true })
    writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), '- [S1] first thing\n  do the first thing\n  bar: it is done\n- [S2] second thing\n  do the second thing\n  bar: it is done\n')
    const agent = await open()
    model.play(mark(TAG), [{ tool: 'relay_start', input: { objective: 'demo objective', sources: '.relay/sets/demo.md' } }, { text: 'chain started' }])
    let id
    play(kit, () => id, { hang: 'mapping', heads: [] })
    await say(agent.id, `${TAG}: please start the chain`)
    const chain = await waitFor(() => engine.locate(agent.session)?.chain, 'the chain', 30000)
    id = chain.chainId
    const dir = join(kit.ws, '.relay', id)
    await waitFor(() => agent.status === 'idle', 'the first turn', 20000)
    const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
    writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'] })] }, null, 2))
    writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nDo the demo features one by one.\n')
    await say(agent.id, `${TAG}: freeze the list`)
    const t0 = Date.now()
    check(await waitFor(() => requestsOf(kit, 'mapping', t0).length > 0, 'the mapping reviewer at work', 60000), 'the mapping review is open when the host stops', auditLines(kit, id, 400).slice(-8))
    kit.save({ chainId: id, head: agent.id, mapping: chainOf(kit, id).mappingReview?.sessionId })
  },
  async (kit) => {
    const { check, waitFor } = kit
    const saved = kit.load()
    play(kit, () => saved.chainId, { hang: 'feature', heads: ['F001'] })
    const t0 = Date.now()
    const frozen = await waitFor(() => chainOf(kit, saved.chainId)?.status === 'active', 'the list frozen after the mapping review', 60000)
    check(frozen && chainOf(kit, saved.chainId).mappingReview?.status === 'passed', 'the mapping review is opened again and its verdict freezes the list', { mapping: chainOf(kit, saved.chainId)?.mappingReview, audit: auditLines(kit, saved.chainId, 400).slice(-10) })
    check(requestsOf(kit, 'mapping', t0).length > 0, 'a mapping reviewer answered after the restart')
    check(await waitFor(() => requestsOf(kit, 'feature', t0).length > 0, 'the feature reviewer at work', 60000), 'F001 passes and its feature review is open when the host stops', auditLines(kit, saved.chainId, 400).slice(-8))
    kit.save({ ...saved, feature: chainOf(kit, saved.chainId).sessions.find(item => item.featureReview === 'F001' && item.retiredAt == null)?.sessionId })
  },
  async (kit) => {
    const { check, waitFor } = kit
    const saved = kit.load()
    play(kit, () => saved.chainId, { hang: 'final', heads: ['F001', 'F002'] })
    const t0 = Date.now()
    const reviewed = await waitFor(() => auditLines(kit, saved.chainId, 600).some(line => /^feature-review\.(verdict|passed|match|done)/.test(line)) && (chainOf(kit, saved.chainId).reviewsOwed ?? []).length === 0, 'the feature review settles', 60000)
    check(reviewed, 'the feature review is opened again and takes its verdict', { owed: chainOf(kit, saved.chainId)?.reviewsOwed, audit: auditLines(kit, saved.chainId, 600).filter(line => line.startsWith('feature-review')).slice(-6) })
    check(requestsOf(kit, 'feature', t0).length > 0, 'a feature reviewer answered after the restart')
    check(await waitFor(() => requestsOf(kit, 'final', t0).length > 0, 'the final reviewer at work', 90000), 'the head finishes and the final review is open when the host stops', { status: chainOf(kit, saved.chainId)?.status, audit: auditLines(kit, saved.chainId, 600).slice(-8) })
  },
  async (kit) => {
    const { check, waitFor, log } = kit
    const saved = kit.load()
    play(kit, () => saved.chainId, { hang: undefined, heads: ['F001', 'F002'] })
    const t0 = Date.now()
    const settled = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, saved.chainId)?.status), 'the final review settles', 90000)
    const chain = chainOf(kit, saved.chainId)
    check(settled && chain.review?.outcome === 'passed', 'the final review is opened again and its verdict settles the chain', { status: chain?.status, pausedBy: chain?.pausedBy, review: chain?.review, audit: auditLines(kit, saved.chainId, 600).slice(-10) })
    check(requestsOf(kit, 'final', t0).length > 0, 'a final reviewer answered after the restart')
    log('audit', auditLines(kit, saved.chainId, 600).slice(-14).map(line => line.split(' ')[0]).join(' '))
  },
]
