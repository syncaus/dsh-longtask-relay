// H11 on the real host, cluster planning: the list the planning head wrote has a page feature no journey walks and two
// features that wait for each other. relay_propose refuses each and says to fix features.json; relay_checkpoint refuses
// noJourney and dependsOn and says the same, changing nothing; the head writes the fix into features.json with the write
// tool and the proposal goes through. (1.15.0: no tool could change a written dependsOn or noJourney — the guard refused
// the write and relay_checkpoint answered ok without changing anything — so the plan could never be proposed.)
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, featuresOf, feature, mark } from '../lib.mjs'

export const sources = ['H11']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 180

export default async (kit) => {
  const { model, check, waitFor, log, ctx } = kit
  const planModeOf = agent => ctx.get('agentPresets')?.serviceFor?.(agent, 'planMode')
  const done = { text: 'done for this turn' }
  model.fallback = () => done
  model.delay = 100
  const isPlanner = mark('PLANNING-HEAD')
  const head = await kit.open()
  const starting = model.play(isPlanner, [{ tool: 'relay_start', input: { objective: 'plan a cluster', mode: 'cluster' } }, { text: 'chain started' }])
  await kit.say(head.id, 'PLANNING-HEAD: please start a cluster chain')
  const chain = await waitFor(() => kit.engine.locate(head.session)?.chain, 'the cluster chain', 30000)
  await waitFor(() => starting.steps.length === 0 && head.status === 'idle', 'the start turns', 60000)
  check(chain?.status === 'planning', 'the cluster chain is planning', chain?.status)
  if (chain === undefined) return
  const chainId = chain.chainId
  const dir = join(kit.ws, '.relay', chainId)
  const path = join(dir, 'features.json')
  // The person approved the plan: plan mode ends. PLAN.md and SPEC.md are as the planning head wrote them.
  planModeOf(head)?.set(head, false)
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nThree features.\n')
  writeFileSync(join(dir, 'SPEC.md'), '# Spec\n\nF001 to F003 run.\n')
  const doc = JSON.parse(readFileSync(path, 'utf8'))
  const list = features => ({ tool: 'write', input: { file_path: path, content: JSON.stringify({ ...doc, verifyFull: 'node check.js', features }, null, 2) } })
  const page = { files: ['src/pages/home.vue'] }
  const broken = [feature('F001', { dependsOn: ['F002'] }), feature('F002', { dependsOn: ['F001'] }), feature('F003', page)]
  const walked = [feature('F001', { dependsOn: ['F002'] }), feature('F002', { dependsOn: ['F001'] }), feature('F003', { ...page, noJourney: 'a wording fix no user walks to' })]
  const fixed = [feature('F001'), feature('F002', { dependsOn: ['F001'] }), feature('F003', { ...page, noJourney: 'a wording fix no user walks to' })]
  const proposal = { tool: 'relay_propose', input: { groups: [{ title: 'all', features: ['F001', 'F002', 'F003'], isolation: 'shared', reason: 'one small group' }] } }

  const results = {}
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const keep = name => (body) => { results[name] = sinceStep(body); log(name, results[name].replace(/\s+/g, ' ').slice(0, 300)) }
  const plan = model.play(isPlanner, [
    list(broken),
    body => (keep('write-broken')(body), proposal),
    body => (keep('propose-journey')(body), { tool: 'relay_checkpoint', input: { features: [{ id: 'F003', noJourney: 'a wording fix no user walks to' }] } }),
    body => (keep('patch-journey')(body), list(walked)),
    body => (keep('write-journey')(body), proposal),
    body => (keep('propose-cycle')(body), { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', dependsOn: [] }] } }),
    body => (keep('patch-cycle')(body), list(fixed)),
    body => (keep('write-cycle')(body), proposal),
    body => (keep('propose-ok')(body), done),
  ])
  await kit.say(head.id, 'PLANNING-HEAD: the plan is approved; write the list and propose the launch')
  await waitFor(() => plan.steps.length === 0, 'the planning turn', 90000)

  const has = (name, pattern) => pattern.test(results[name] ?? '')
  for (const name of ['write-broken', 'write-journey', 'write-cycle']) check(!has(name, /truth_source_protected/), `${name}: the planning head writes features.json`, results[name])
  check(has('propose-journey', /journeys_missing|no user journey passes through them: F003/) && (results['propose-journey'] ?? '').includes('features.json directly with the write or edit tool') && has('propose-journey', /relay_propose again/), 'relay_propose refuses the page no journey walks and says to fix features.json', results['propose-journey'])
  check(has('patch-journey', /field_not_patchable/) && (results['patch-journey'] ?? '').includes('features.json directly with the write or edit tool') && has('patch-journey', /relay_propose again/), 'relay_checkpoint refuses noJourney and says where to change it', results['patch-journey'])
  check(has('propose-cycle', /wait for each other/) && (results['propose-cycle'] ?? '').includes('features.json directly with the write or edit tool'), 'relay_propose refuses the dependsOn cycle and says to fix features.json', results['propose-cycle'])
  check(has('patch-cycle', /field_not_patchable/) && (results['patch-cycle'] ?? '').includes('features.json directly with the write or edit tool'), 'relay_checkpoint refuses dependsOn and says where to change it', results['patch-cycle'])
  check(has('propose-ok', /"ok":\s*true/), 'with the fixes written, relay_propose goes through', results['propose-ok'])
  const after = featuresOf(kit, chainId)?.features ?? []
  check(JSON.stringify(after.map(item => item.dependsOn ?? [])) === '[[],["F001"],[]]' && after[2]?.noJourney !== undefined, 'features.json holds the fixed dependsOn and noJourney', after.map(item => ({ id: item.id, dependsOn: item.dependsOn, noJourney: item.noJourney })))
  const record = chainOf(kit, chainId)
  check(Array.isArray(record?.launchPlan?.groups) || record?.status !== 'planning', 'the launch plan is recorded', { status: record?.status, plan: record?.launchPlan })
  check(kit.engine.guard.tamperOf(chainId) === null, 'the chain is not stopped as tampered', kit.engine.guard.tamperOf(chainId))
}
