// Helpers the scenarios share. They run inside the host process, next to the driver (kit is the driver's).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const feature = (id, more = {}) => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node check.js', coverage: 'full', acceptance: [`running node check.js for ${id} exits 0`], files: [`src/${id}.js`], dependsOn: [], notes: '', ...more })
/** Requests whose session's first messages contain `text`. */
export const mark = text => body => JSON.stringify(body.messages.slice(0, 3)).includes(text)
export const firstText = (kit, body) => body.messages.slice(0, 4).map(message => kit.textOf(message.content)).join('\n')
export const lastText = (kit, body) => kit.textOf(body.messages.at(-1)?.content)

/**
 * Open a session and have its model start a chain, as a person asking for one would; then write the feature list the
 * initializer writes before its first checkpoint.
 */
export async function startChain(kit, features, { objective = 'demo objective', tag = 'HEAD-SESSION', cluster = false, root = {}, cwd = kit.ws, start = {}, preset } = {}) {
  const { model, open, say, waitFor, engine } = kit
  const agent = await open(cwd, preset)
  const isHead = mark(tag)
  const input = { objective, ...(cluster ? { mode: 'cluster' } : {}), ...start }
  // A head on the ptc preset has only run_code: it calls relay_start from a program.
  model.play(isHead, [preset === 'ptc' ? ptcCall('relay_start', input) : { tool: 'relay_start', input }, { text: 'chain started' }])
  await say(agent.id, `${tag}: please start the chain`)
  const chain = await waitFor(() => engine.locate(agent.session)?.chain, 'the chain', 30000)
  if (chain === undefined) throw new Error('the chain did not start')
  const dir = join(cwd, '.relay', chain.chainId)
  // By its events: the plugin's goal starts the next round at once, and polling for an idle head can miss every gap between
  // rounds until the goal has used them all up (#3). With no next round, the head has to be idle.
  const turns = type => kit.events.filter(event => event.session === agent.id && event.type === type).length
  await waitFor(() => turns('turn/end') > 0 && (agent.status === 'idle' || turns('turn/start') > 1), 'the first turn', 20000)
  const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
  writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', ...root, features }, null, 2))
  writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nDo the demo features one by one.\n')
  return { agent, chainId: chain.chainId, dir, isHead }
}

/** A model step on the ptc preset: one run_code program calling `tool`. */
export const ptcCall = (tool, input) => ({ tool: 'run_code', input: { code: `inspect(JSON.stringify(await tools.${tool}(${JSON.stringify(input)})))`, description: `call ${tool}` } })

export const briefText = text => `<!-- relay:state -->\ndone: the first part\nnext action: ${text}\nverification commands: node check.js\ntraps: none known\n<!-- /relay:state -->\n\n# Handoff\n\n${text}\n`
export const brief = (dir, text) => { writeFileSync(join(dir, 'HANDOFF.md'), briefText(text)) }
export const storeOf = (kit, chainId) => kit.engine.chainIndex.entries().map(entry => kit.engine.storeFor(entry.truthDir)).find((store) => { try { return store.readChain(chainId) !== undefined } catch { return false } })
export const chainOf = (kit, chainId) => storeOf(kit, chainId)?.readChain(chainId)
export const featuresOf = (kit, chainId) => storeOf(kit, chainId)?.readFeatures(chainId)
export const auditLines = (kit, chainId, limit = 200) => {
  const got = kit.engine.audit(chainId, limit)
  return (Array.isArray(got) ? got : got.records ?? []).map(record => `${record.kind}${record.detail ? ` ${JSON.stringify(record.detail).slice(0, 260)}` : ''}`)
}
export const sessionLine = session => `${session.role}#${session.index} ${session.sessionId.slice(0, 16)} retired=${session.retiredAt ?? '-'} why=${session.retireReason ?? '-'}`

/**
 * A model that plays every role of a plain chain from the chain record: the head passes the open features one by one
 * and finishes; feature and final reviewers answer match.
 */
export function playChain(kit, getChain) {
  const done = { text: 'done for this turn' }
  const isFeatureReview = body => /<relay_feature_review>/.test(firstText(kit, body))
  const isFinalReview = body => /<relay_review>/.test(firstText(kit, body)) && !isFeatureReview(body)
  const answered = body => /"ok":\s*true/.test(lastText(kit, body)) && /tool_result/.test(lastText(kit, body))
  kit.model.fallback = (body) => {
    const { chainId } = getChain()
    if (isFeatureReview(body)) {
      if (answered(body)) return done
      const id = /\b(F\d{3})\b/.exec(firstText(kit, body))?.[1]
      return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (isFinalReview(body)) {
      if (answered(body)) return done
      const ids = featuresOf(kit, chainId).features.map(item => item.id)
      return { tool: 'relay_review', input: { verdicts: ids.map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: the demo features map to the feature list', summary: 'the delivery matches the plan' } }
    }
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return done
    if (/"ok":\s*false/.test(lastText(kit, body))) kit.log('refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 400))
    if (chain.status === 'initializing') return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain.status === 'active' && open.length > 0) {
      const next = open[0].id
      return { tool: 'relay_checkpoint', input: { features: [{ id: next, passes: true, evidence: `ran node check.js for ${next}: exit 0`, coverage: 'full' }], note: `${next} done` } }
    }
    if (chain.sessions.some(session => typeof session.featureReview === 'string' && session.retiredAt == null)) return done
    if (chain.status === 'active' && chain.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return done
  }
}

// Cluster chains (C01): who a request comes from, and a launch through relay_propose.
const openingText = body => JSON.stringify(body.messages.slice(0, 6))
export const isWorkerBody = body => /<relay_delegation>/.test(openingText(body))
export const isReviewBody = body => /<relay_feature_review>|<relay_review>/.test(openingText(body))
/** The working directory the host told a session it runs in. */
export const sessionCwd = body => /Current working directory: \\*"(.+?)\\*"/.exec(openingText(body))?.[1]?.replace(/\\+/g, '\\')
export const workersOf = (kit, chainId) => (chainOf(kit, chainId)?.sessions ?? []).filter(session => session.role === 'worker')

/** A reviewer that answers match for the feature (or, at the final review, every feature). */
export function reviewAnswer(kit, body, ids) {
  if (/"ok":\s*true/.test(lastText(kit, body))) return { text: 'reviewed' }
  const head = openingText(body)
  const final = !/<relay_feature_review>/.test(head)
  const id = /\b(F\d{3})\b/.exec(head)?.[1]
  return { tool: 'relay_review', input: { verdicts: (final ? ids : [id]).map(item => ({ id: item, verdict: 'match', evidence: `src/${item}.js:1 read in this session`, ...(final ? {} : { setup: { data: 'real', peer: 'real' } }) })), ...(final ? { requirementsCheck: 'SPEC.md and PLAN.md: each demo file maps to its own feature of the list' } : {}), summary: 'matches' } }
}

/**
 * Start a cluster chain, propose `groups` and wait for the plugin to launch them. `answer(role, body)` (role: head,
 * worker or reviewer) scripts every later model step; undefined falls back to a short text (a reviewer: match).
 * `before(chainId)` runs once the feature list is written, before the proposal (approve commands there).
 */
export async function launchCluster(kit, { features, groups, answer, before }) {
  const { model, waitFor, log } = kit
  const started = await startChain(kit, features, { cluster: true, tag: 'CLUSTER-HEAD' })
  writeFileSync(join(started.dir, 'SPEC.md'), '# Spec\n\nDemo files, one feature each.\n')
  model.fallback = (body) => {
    if (isReviewBody(body)) return answer('reviewer', body) ?? reviewAnswer(kit, body, features.map(item => item.id))
    if (isWorkerBody(body)) return answer('worker', body) ?? { text: 'worker: nothing more' }
    return answer('head', body) ?? { text: 'waiting for the workers' }
  }
  await before?.(started.chainId)
  // The person approved the plan: plan mode ends (G3 R02a reads it per session), so relay_propose is taken.
  kit.ctx.get('agentPresets')?.serviceFor?.(started.agent, 'planMode')?.set(started.agent, false)
  model.play(started.isHead, [{ tool: 'relay_propose', input: { groups, workerMcp: 'relay' } }, { text: 'proposed' }])
  await kit.say(started.agent.id, 'the plan is fine, propose the groups')
  await waitFor(() => chainOf(kit, started.chainId)?.status === 'active' && chainOf(kit, started.chainId)?.launchPlan?.results?.length === groups.length, 'the automatic launch', 40000)
  log('launched', chainOf(kit, started.chainId)?.launchPlan?.results?.map(item => `${item.id}:${item.launched === true ? 'open' : item.waiting === true ? 'waiting' : 'failed'}`))
  return started
}
