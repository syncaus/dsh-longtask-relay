// M49 and M48 on the real host. A session in no chain carries only relay_start and relay_status (1.15.0: all 12 relay
// tools, about 8,000 tokens, on every request of every session); it can still start a chain, and from then on the head
// carries every relay tool but relay_review, the worker it delegates to the worker's set, and the feature reviewer the
// reviewer's set. A misspelt field in relay_checkpoint is refused and named (1.15.0: ok:true, the pass dropped).
import { chainOf, feature, featuresOf, firstText, lastText, startChain } from '../lib.mjs'

export const sources = ['M48', 'M49']
export const config = { requireCommandApproval: false, featureReview: true }
export const timeout = 200

const OUTSIDE = ['relay_start', 'relay_status']
const WORKER = ['relay_audit', 'relay_checkpoint', 'relay_diff', 'relay_lock', 'relay_recall', 'relay_status']
const REVIEWER = ['relay_audit', 'relay_diff', 'relay_recall', 'relay_review', 'relay_status']
const HEAD = ['relay_audit', 'relay_checkpoint', 'relay_control', 'relay_diff', 'relay_finish', 'relay_lock', 'relay_propose', 'relay_recall', 'relay_spawn', 'relay_start', 'relay_status']

const relayTools = body => (body.tools ?? []).filter(tool => String(tool.name ?? tool.function?.name).startsWith('relay_'))
const relayNames = body => relayTools(body).map(tool => tool.name ?? tool.function?.name).sort()

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const done = { text: 'done for this turn' }
  model.fallback = () => done

  // A session that is in no chain.
  const plain = await kit.open()
  await kit.say(plain.id, 'PLAIN-SESSION: hello')
  await waitFor(() => plain.status === 'idle', 'the plain turn', 30000)
  const plainRequest = model.requests.find(record => /PLAIN-SESSION/.test(firstText(kit, record.body)))
  const plainNames = relayNames(plainRequest?.body ?? {})
  check(JSON.stringify(plainNames) === JSON.stringify(OUTSIDE), 'a session in no chain carries relay_start and relay_status only', plainNames)
  const chars = JSON.stringify(relayTools(plainRequest?.body ?? {})).length
  log('plain session relay tool characters', chars)
  check(chars / 4 <= 600, 'their definitions are within 600 tokens', `${chars} characters`)

  // It can still start a chain; the head then carries its tools.
  const { agent, chainId } = await startChain(kit, [feature('F001'), feature('F002')])
  const headRequests = () => model.requests.filter(record => /HEAD-SESSION/.test(firstText(kit, record.body)))
  check(chainOf(kit, chainId) !== undefined, 'relay_start from the two-tool set started the chain')
  check(JSON.stringify(relayNames(headRequests()[0]?.body ?? {})) === JSON.stringify(OUTSIDE), 'before relay_start the head too had two', relayNames(headRequests()[0]?.body ?? {}))
  const afterStart = relayNames(headRequests().at(-1)?.body ?? {})
  check(JSON.stringify(afterStart) === JSON.stringify(HEAD), 'after relay_start the head carries every relay tool but relay_review', afterStart)

  // M48: a misspelt field.
  const answered = body => /tool_result/.test(lastText(kit, body))
  let typoAnswer
  const kindOf = (body) => {
    const first = firstText(kit, body)
    if (/<relay_feature_review>/.test(first)) return 'reviewer'
    if (/<relay_delegation>/.test(first)) return 'worker'
    if (/HEAD-SESSION/.test(first)) return 'head'
    return undefined
  }
  const firstTools = {}
  let phase = 'typo'
  model.fallback = (body) => {
    const kind = kindOf(body)
    if (kind !== undefined && firstTools[kind] === undefined) firstTools[kind] = relayNames(body)
    const chain = chainOf(kit, chainId)
    if (kind === 'reviewer') {
      if (answered(body) && /"ok":\s*true/.test(lastText(kit, body))) return done
      return { tool: 'relay_review', input: { verdicts: [{ id: 'F002', verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (kind === 'worker') {
      if (answered(body)) return done
      return { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', passes: true, evidence: 'ran node check.js for F002: exit 0', coverage: 'full' }], note: 'F002 done' } }
    }
    if (kind === 'head') {
      if (phase === 'typo') {
        if (answered(body) && typoAnswer === undefined) { typoAnswer = lastText(kit, body); phase = 'delegate'; return done }
        return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', pass: true, evidence: 'ran node check.js for F001: exit 0' }] } }
      }
      if (chain.status === 'initializing') return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
      if (!chain.sessions.some(session => session.role === 'worker')) return { tool: 'relay_spawn', input: { features: ['F002'] } }
    }
    return done
  }
  await kit.say(agent.id, 'HEAD-SESSION: record F001')
  await waitFor(() => typoAnswer !== undefined, 'the answer to the misspelt checkpoint', 30000)
  log('typo answer', String(typoAnswer).slice(0, 300))
  check(/invalid_arguments/.test(typoAnswer ?? '') && /"pass"/.test(typoAnswer ?? '') || /unknown field \\?"pass\\?"/.test(typoAnswer ?? ''), 'the misspelt field is refused and named', String(typoAnswer).slice(0, 300))
  check(featuresOf(kit, chainId).features.find(item => item.id === 'F001')?.passes !== true, 'F001 did not pass')
  await waitFor(() => agent.status === 'idle', 'the head idle', 30000)

  await kit.say(agent.id, 'HEAD-SESSION: freeze the list and delegate F002')
  check(await waitFor(() => featuresOf(kit, chainId).features.find(item => item.id === 'F002')?.passes === true, 'the worker passes F002', 60000), 'the worker passed F002')
  await waitFor(() => firstTools.reviewer !== undefined, 'the feature reviewer', 60000)
  check(JSON.stringify(firstTools.worker) === JSON.stringify(WORKER), 'the worker carries its set', firstTools.worker)
  check(JSON.stringify(firstTools.reviewer) === JSON.stringify(REVIEWER), 'the feature reviewer carries its set', firstTools.reviewer)
}
