// H11 on the real host, the opening: the head does what the opening prompt says — it writes features.json with the write
// tool, the three project commands at its root — and nothing refuses it; the freeze takes the commands as written. A
// relay_checkpoint naming a field it does not change (dependsOn) is refused with where to change it, before the freeze
// and after it, instead of answering ok. After the freeze the write is refused. (1.15.0: the guard refused the write
// from the first step; the commands could only come in as proposals; the checkpoint answered ok and changed nothing.)
import { readFileSync } from 'node:fs'
import { chainOf, featuresOf, mark } from '../lib.mjs'

export const sources = ['H11']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 150

const COMMANDS = { statusCheck: 'node check.js', verifyFast: 'node check.js', verifyFull: 'node check.js' }
const item = (id, more = {}) => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node check.js', coverage: 'full', acceptedBy: null, notes: '', acceptance: [`running node check.js for ${id} exits 0`], ...more })

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const agent = await kit.open()
  const isHead = mark('OPENING-HEAD')
  const done = { text: 'done for this turn' }
  model.fallback = () => done
  model.delay = 100
  const results = {}
  // Everything after the model's last step: a tool list change can append its own notices after the tool result.
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const keep = name => (body) => { results[name] = sinceStep(body); log(name, results[name].replace(/\s+/g, ' ').slice(0, 300)) }
  let path
  let prompt = ''
  // The list as the opening prompt describes it, read off the prompt the head was given.
  const listStep = (body) => {
    prompt = body.messages.map(message => kit.textOf(message.content)).join('\n')
    path = /Write (\S+features\.json) as \{"version":1/.exec(prompt)?.[1]
    // The opening prompt comes as a follow-up: until it is in the request, end the step and wait for it.
    if (path === undefined) { head.steps.unshift(listStep); return { text: 'chain started' } }
    keep('start')(body)
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    return { tool: 'write', input: { file_path: path, content: JSON.stringify({ ...doc, ...COMMANDS, features: [item('F001'), item('F002')] }, null, 2) } }
  }
  const head = model.play(isHead, [
    { tool: 'relay_start', input: { objective: 'demo objective' } },
    listStep,
    body => (keep('write-before')(body), { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', dependsOn: ['F001'] }], note: 'F002 needs F001' } }),
    body => (keep('patch-before')(body), { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }),
    body => (keep('freeze')(body), { tool: 'write', input: { file_path: path, content: '{"rewritten":"after the freeze"}' } }),
    body => (keep('write-after')(body), { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', dependsOn: ['F001'] }] } }),
    body => (keep('patch-after')(body), done),
  ])
  await kit.say(agent.id, 'OPENING-HEAD: please start a chain and write its list')
  await waitFor(() => head.steps.length === 0 && agent.status === 'idle', 'the opening turn', 90000)
  const chainId = kit.engine.locate(agent.session)?.chain?.chainId
  check(chainId !== undefined && path !== undefined, 'the chain started and its prompt names features.json with the three commands', { chainId, path, prompt: prompt.slice(0, 400) })
  if (chainId === undefined || path === undefined) return

  check(!/truth_source_protected/.test(results['write-before'] ?? ''), 'before the freeze the write of features.json is not refused', results['write-before'])
  check(/field_not_patchable/.test(results['patch-before'] ?? '') && (results['patch-before'] ?? '').includes('features.json') && /write or edit tool/.test(results['patch-before'] ?? ''), 'before the freeze relay_checkpoint refuses dependsOn and says to change it in features.json', results['patch-before'])
  check(/"ok":\s*true/.test(results.freeze ?? ''), 'the next checkpoint froze the list', results.freeze)
  const doc = featuresOf(kit, chainId)
  check(chainOf(kit, chainId)?.status === 'active' && (kit.engine.fingerprints.get(chainId) !== undefined || kit.engine.guard.armed(chainId)), 'the list is frozen', chainOf(kit, chainId)?.status)
  check(Object.entries(COMMANDS).every(([slot, command]) => doc?.[slot] === command), 'the three project commands are the ones the head wrote, not proposals', { statusCheck: doc?.statusCheck, verifyFast: doc?.verifyFast, verifyFull: doc?.verifyFull })
  check(JSON.stringify(doc?.features.map(entry => entry.id)) === '["F001","F002"]' && (doc?.features[1].dependsOn ?? []).length === 0, 'the list is the one written; the refused patch changed nothing', doc?.features.map(entry => ({ id: entry.id, dependsOn: entry.dependsOn })))
  check(/truth_source_protected/.test(results['write-after'] ?? ''), 'after the freeze the write of features.json is refused', results['write-after'])
  check(!readFileSync(path, 'utf8').includes('after the freeze'), 'the refused write did not reach the disk')
  check(/field_not_patchable/.test(results['patch-after'] ?? '') && /the list is frozen/.test(results['patch-after'] ?? '') && /addFeatures/.test(results['patch-after'] ?? ''), 'after the freeze relay_checkpoint refuses dependsOn and says how work is added', results['patch-after'])
  check(kit.engine.guard.tamperOf(chainId) === null, 'the chain is not stopped as tampered', kit.engine.guard.tamperOf(chainId))
}
