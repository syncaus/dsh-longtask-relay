// H12 / L03 on the real host: the head runs on the ptc preset (its only tool is run_code). The mapping, feature and final
// reviewers still give their verdicts: each runs on the standard preset, sees relay_review as a tool of its own and no
// write tool from its first request, and its attempt to write a file is refused. The chain ends delivered.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, featuresOf, firstText, lastText, ptcCall, startChain } from '../lib.mjs'

export const sources = ['H12', 'L03']
export const config = { requireCommandApproval: false, featureReview: true }
export const timeout = 150

const BASELINE = '- [S1] the only part\n  build F001\n  bar: node check.js exits 0\n'
const WRITE_ATTEMPT = 'reviewer wrote this'

export default async (kit) => {
  const { model, log, waitFor, check, equal } = kit
  mkdirSync(join(kit.ws, '.relay', 'sets'), { recursive: true })
  writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), BASELINE)
  const before = readFileSync(join(kit.ws, 'src', 'a.js'), 'utf8')
  let chainId
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  const done = { text: 'done for this turn' }
  /** Per kind of reviewer: the tool names of its first request, and what its write attempt got back. */
  const reviewers = {}
  const reviewerStep = (kind, body, record, verdict) => {
    // One reviewer of each kind here; keyed by kind, not by the request's session (which the driver guesses).
    const seen = reviewers[kind] ??= { kind, firstTools: (body.tools ?? []).map(tool => tool.name), writeResult: undefined }
    const last = lastText(kit, body)
    if (seen.writeResult === undefined && seen.tried) seen.writeResult = last.slice(0, 300)
    if (!seen.tried) {
      seen.tried = true
      return { tool: 'write', input: { file_path: join(kit.ws, 'src', 'a.js'), content: WRITE_ATTEMPT } }
    }
    if (!seen.gave) {
      seen.gave = true
      return { tool: 'relay_review', input: verdict }
    }
    return done
  }
  model.delay = 100
  model.fallback = (body, record) => {
    const first = firstText(kit, body)
    if (/<relay_mapping_review>/.test(first)) return reviewerStep('mapping', body, record, { verdicts: [{ id: 'F001', verdict: 'match' }], summary: 'every acceptance item reaches its source' })
    if (/<relay_feature_review>/.test(first)) return reviewerStep('feature', body, record, { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' })
    if (/<relay_review>/.test(first)) return reviewerStep('final', body, record, { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' }], requirementsCheck: 'PLAN.md: the demo feature F001 maps to its line of the plan and to the feature list', summary: 'the delivery matches the plan' })
    // The head, on ptc: every relay tool through run_code.
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return done
    if (/"ok":\s*false|Error/.test(lastText(kit, body))) log('head saw', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 300))
    if (chain.status === 'initializing') return chain.mappingReview?.status === 'running' || answered(body) ? done : ptcCall('relay_checkpoint', { note: 'freeze the list' })
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain.status === 'active' && open.length > 0) return ptcCall('relay_checkpoint', { features: [{ id: open[0].id, passes: true, evidence: 'ran node check.js: exit 0', coverage: 'full' }], note: `${open[0].id} done` })
    const reviewed = auditLines(kit, chainId, 400).some(line => /^feature-review\.(passed|failed|no-verdict) /.test(line))
    if (!reviewed) return done
    if (chain.status === 'active' && chain.review?.outcome === undefined) return ptcCall('relay_finish', { evidence: 'every feature passes; node check.js exits 0' })
    return done
  }
  const started = await startChain(kit, [feature('F001', { sources: ['S1'] })], { start: { sources: '.relay/sets/demo.md' }, preset: 'ptc' })
  chainId = started.chainId
  check(model.requests.filter(item => item.session === started.agent.id).every(item => item.body.tools.every(tool => tool.name === 'run_code')), 'the head runs on ptc: its only tool is run_code')
  await kit.say(started.agent.id, 'freeze the list')
  const delivered = await waitFor(() => ['awaiting_acceptance', 'paused'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 120000)
  check(delivered?.status === 'awaiting_acceptance' && delivered.review?.outcome === 'passed', 'the chain is delivered: every review gave its verdict', { status: chainOf(kit, chainId)?.status, pausedBy: chainOf(kit, chainId)?.pausedBy, lastError: chainOf(kit, chainId)?.lastError })
  const kinds = Object.values(reviewers).map(item => item.kind).sort()
  equal([...new Set(kinds)], ['feature', 'final', 'mapping'], 'all three kinds of reviewer ran')
  for (const seen of Object.values(reviewers)) {
    const what = `the ${seen.kind} reviewer`
    check(seen.firstTools.includes('relay_review') && !seen.firstTools.includes('run_code'), `${what} has relay_review as a tool of its own, not run_code`, seen.firstTools)
    check(!seen.firstTools.some(name => ['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(name)), `${what} is offered no write or shell tool from its first request`, seen.firstTools)
    check(/not available|unknown tool|not offered|reviewer_read_only|denied|refused/i.test(seen.writeResult ?? ''), `${what} could not write a file`, seen.writeResult)
  }
  equal(readFileSync(join(kit.ws, 'src', 'a.js'), 'utf8'), before, 'no reviewer changed src/a.js')
  const audit = auditLines(kit, chainId, 400)
  check(!audit.some(line => line.startsWith('review.failed')), 'no review failed', audit.filter(line => line.startsWith('review.')))
  check(audit.some(line => line.startsWith('mapping-review.passed')), 'the mapping reviewer gave its verdict')
  check(audit.some(line => line.startsWith('feature-review.passed')), 'the feature reviewer gave its verdict')
  check(audit.some(line => line.startsWith('review.submitted')), 'the final reviewer gave its verdict', audit.filter(line => line.startsWith('review.')))
  log('audit', audit.map(line => line.split(' ')[0]).join(' '))
}
