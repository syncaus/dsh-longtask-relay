// H10 on the real host: plan mode lives in the preset's isolate, not at the plugin root. A session the person switched
// into plan mode cannot start a chain; a cluster planning session is switched into plan mode and its launch proposal is
// refused until the plan is approved; no reviewer (mapping, feature, final) is put into plan mode, where it would
// present a plan instead of a verdict.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, featuresOf, firstText, lastText, mark, startChain } from '../lib.mjs'

export const sources = ['H10']
export const config = { requireCommandApproval: false, featureReview: true }
export const timeout = 240

const BASELINE = '- [S1] the first part\n  build F001\n  bar: node check.js exits 0\n- [S2] the second part\n  build F002\n  bar: node check.js exits 0\n'
// What the host's plan-mode section and notices put into a request while plan mode is on.
const IN_PLAN = /You are in plan mode|Plan mode is active/
const reviewKind = text => (/<relay_mapping_review>/.test(text) ? 'mapping' : /<relay_feature_review>/.test(text) ? 'feature' : /<relay_review>/.test(text) ? 'final' : undefined)

export default async (kit) => {
  const { ctx, model, log, waitFor, check } = kit
  const planModeOf = agent => ctx.get('agentPresets')?.serviceFor?.(agent, 'planMode')
  check(ctx.get('planMode') === undefined, 'the host keeps plan mode out of the plugin root (the case the plugin must handle)')
  const done = { text: 'done for this turn' }
  model.delay = 100

  // ---- 1. a session in plan mode cannot start a chain --------------------------------------------------------------
  const planner = await kit.open()
  check(planModeOf(planner) !== undefined, 'the session\'s preset offers plan mode')
  planModeOf(planner)?.set(planner, true)
  let startAnswer
  const start = model.play(mark('PLAN-START'), [{ tool: 'relay_start', input: { objective: 'start from plan mode' } }, (body) => { startAnswer = lastText(kit, body); return done }])
  await kit.say(planner.id, 'PLAN-START: please start the chain')
  await waitFor(() => start.steps.length === 0 && planner.status === 'idle', 'the plan-mode start turn', 30000)
  const plannerRequests = model.requests.filter(record => mark('PLAN-START')(record.body))
  check(plannerRequests.some(record => IN_PLAN.test(JSON.stringify(record.body))), 'the host put the session into plan mode (its requests carry the plan-mode section)')
  check(/plan mode is active/.test(startAnswer ?? ''), 'relay_start is refused in plan mode', startAnswer?.slice(0, 300))
  check(kit.engine.locate(planner.session) === undefined, 'no chain was started from plan mode')

  // ---- 2. no reviewer is put into plan mode ------------------------------------------------------------------------
  mkdirSync(join(kit.ws, '.relay', 'sets'), { recursive: true })
  writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), BASELINE)
  let chainId
  const reviewerRequests = []
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  model.fallback = (body) => {
    const first = firstText(kit, body)
    const kind = reviewKind(first)
    if (kind !== undefined) {
      reviewerRequests.push({ kind, inPlan: IN_PLAN.test(JSON.stringify(body)), tools: (body.tools ?? []).map(tool => tool.name) })
      if (answered(body)) return done
      if (kind === 'mapping') return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match' })), summary: 'every acceptance item reaches its source' } }
      if (kind === 'feature') {
        const id = /\b(F\d{3})\b/.exec(first)?.[1]
        return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
      }
      return { tool: 'relay_review', input: { verdicts: ['F001', 'F002'].map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: F001 and F002 each map to their line of the plan', summary: 'the delivery matches the plan' } }
    }
    if (!/HEAD-SESSION/.test(first)) return done
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return done
    if (/"ok":\s*false/.test(lastText(kit, body))) log('refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 300))
    if (chain.status === 'initializing') return chain.mappingReview?.status === 'running' || answered(body) ? done : { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain.status === 'active' && open.length > 0) {
      const next = open[0].id
      return { tool: 'relay_checkpoint', input: { features: [{ id: next, passes: true, evidence: `ran node check.js for ${next}: exit 0`, coverage: 'full' }], note: `${next} done` } }
    }
    const reviewed = auditLines(kit, chainId, 400).filter(line => /^feature-review\.(passed|no-verdict) /.test(line))
    if (!['F001', 'F002'].every(id => reviewed.some(line => line.includes(`"${id}"`)))) return done
    if (chain.status === 'active' && chain.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return done
  }
  const started = await startChain(kit, [feature('F001', { sources: ['S1'] }), feature('F002', { sources: ['S2'] })], { start: { sources: '.relay/sets/demo.md' } })
  chainId = started.chainId
  await kit.say(started.agent.id, 'HEAD-SESSION: freeze the list')
  const delivered = await waitFor(() => ['awaiting_acceptance', 'paused', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 150000)
  check(delivered?.status === 'awaiting_acceptance', 'the chain with all three reviews reaches the acceptance', { status: chainOf(kit, chainId)?.status, pausedBy: chainOf(kit, chainId)?.pausedBy })
  const kinds = [...new Set(reviewerRequests.map(item => item.kind))].sort()
  check(JSON.stringify(kinds) === JSON.stringify(['feature', 'final', 'mapping']), 'mapping, feature and final reviewers all ran', kinds)
  const planned = reviewerRequests.filter(item => item.inPlan)
  check(planned.length === 0, 'no reviewer request carries plan mode', planned.map(item => item.kind))
  check(!reviewerRequests.some(item => item.tools.includes('exit_plan_mode')), 'no reviewer is offered exit_plan_mode')
  for (const session of chainOf(kit, chainId)?.sessions ?? []) {
    const agent = ctx.agents.get(session.sessionId)
    if (session.role === 'reviewer' && agent !== undefined) check(kit.engine.planActive(agent) === false, `reviewer ${session.sessionId.slice(0, 12)} is not in plan mode`)
  }

  // ---- 3. a cluster planning session is in plan mode until the plan is approved ------------------------------------
  model.fallback = () => done
  const clusterHead = await kit.open()
  const isCluster = mark('PLAN-CLUSTER')
  const proposal = { groups: [{ title: 'one', features: ['F001'], isolation: 'shared', reason: 'a single feature' }] }
  let refusedAnswer
  const startCluster = model.play(isCluster, [{ tool: 'relay_start', input: { objective: 'plan a cluster', mode: 'cluster' } }, { text: 'chain started' }])
  await kit.say(clusterHead.id, 'PLAN-CLUSTER: please start a cluster chain')
  const cluster = await waitFor(() => kit.engine.locate(clusterHead.session)?.chain, 'the cluster chain', 30000)
  await waitFor(() => startCluster.steps.length === 0 && clusterHead.status === 'idle', 'the cluster start turns', 30000)
  check(cluster?.status === 'planning', 'the cluster chain is planning', cluster?.status)
  check(kit.engine.planActive(clusterHead), 'the planning session was switched into plan mode')
  check(kit.engine.detail(cluster.chainId).head.planMode === true, 'the panel shows the planning head in plan mode')
  const dir = join(kit.ws, '.relay', cluster.chainId)
  const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
  writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [feature('F001')] }, null, 2))
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nOne feature.\n')
  writeFileSync(join(dir, 'SPEC.md'), '# Spec\n\nF001 runs.\n')
  const proposeEarly = model.play(isCluster, [{ tool: 'relay_propose', input: proposal }, (body) => { refusedAnswer = lastText(kit, body); return done }])
  await kit.say(clusterHead.id, 'PLAN-CLUSTER: propose the launch')
  await waitFor(() => proposeEarly.steps.length === 0 && clusterHead.status === 'idle', 'the early proposal', 30000)
  check(/plan is not approved yet/.test(refusedAnswer ?? ''), 'relay_propose is refused while the plan is not approved', refusedAnswer?.slice(0, 300))
  const planning = chainOf(kit, cluster.chainId)
  check(planning?.status === 'planning' && !(planning?.sessions ?? []).some(session => session.role === 'worker'), 'nothing launched: no worker session opened', { status: planning?.status, roles: planning?.sessions?.map(session => session.role) })
  // The person approves the plan: plan mode ends. The proposal is no longer held for plan mode.
  planModeOf(clusterHead)?.set(clusterHead, false)
  check(!kit.engine.planActive(clusterHead), 'after approval the planning session is out of plan mode')
  let laterAnswer
  const proposeLater = model.play(isCluster, [{ tool: 'relay_propose', input: proposal }, (body) => { laterAnswer = lastText(kit, body); return done }])
  await kit.say(clusterHead.id, 'PLAN-CLUSTER: propose the launch again')
  await waitFor(() => proposeLater.steps.length === 0 && clusterHead.status === 'idle', 'the later proposal', 30000)
  check(laterAnswer !== undefined && !/plan is not approved yet/.test(laterAnswer), 'after approval relay_propose is not held for plan mode', laterAnswer?.slice(0, 300))
  log('audit', auditLines(kit, chainId, 400).map(line => line.split(' ')[0]).join(' '))
}
