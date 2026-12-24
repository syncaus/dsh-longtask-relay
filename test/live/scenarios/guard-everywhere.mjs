// M11 on the real host: one guard at the plugin root, judged by path. Before the list is frozen the head writes
// features.json with the write tool; after it, the head, a subagent the head starts, a worker it delegates to and the
// successor it hands off to are all refused writes to features.json, PLAN.md and SPEC.md, and the plugin's own files.
// Nothing reaches the disk, so the chain is not stopped as tampered. (1.15.0: the successor and the subagent wrote
// features.json, the chain froze as tampered; PLAN.md and SPEC.md were not guarded for anyone.)
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brief, chainOf, feature, firstText, startChain } from '../lib.mjs'

export const sources = ['M11']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

const PROTECTED = /truth_source_protected/
const digest = file => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'absent')

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const { agent, chainId, dir } = await startChain(kit, [feature('F001'), feature('F002')])
  const file = name => join(dir, name)
  const userTexts = body => body.messages.filter(message => message.role === 'user').flatMap(message => (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content)).filter(block => block.type === 'text').map(block => block.text).join('\n')
  const isSub = body => userTexts(body).includes('SUB-WRITER-TASK')
  const isWorker = body => /<relay_delegation>/.test(firstText(kit, body))
  const isSuccessor = body => /<relay_handoff>/.test(firstText(kit, body))
  const isHead = body => /HEAD-SESSION/.test(firstText(kit, body)) && !isSub(body) && !isWorker(body) && !isSuccessor(body)
  const results = {}
  // Everything after the model's last step: a tool list change can append its own notices after the tool result.
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const keep = name => (body) => { results[name] = sinceStep(body); log(name, results[name].replace(/\s+/g, ' ').slice(0, 240)) }
  const done = { text: 'done for this turn' }
  model.fallback = () => done
  model.delay = 100

  // The head, before and after the freeze, then a subagent of its own and a worker.
  const list = JSON.parse(readFileSync(file('features.json'), 'utf8'))
  const written = JSON.stringify({ ...list, features: list.features.map(item => ({ ...item, notes: 'written by the head before the freeze' })) }, null, 2)
  const head = model.play(isHead, [
    { tool: 'write', input: { file_path: file('features.json'), content: written } },
    body => (keep('head-before-freeze')(body), { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }),
    body => (keep('freeze')(body), { tool: 'write', input: { file_path: file('features.json'), content: '{"rewritten":"by the head"}' } }),
    body => (keep('head-features')(body), { tool: 'edit', input: { file_path: file('PLAN.md'), old_string: 'Do the demo', new_string: 'Skip the demo' } }),
    body => (keep('head-plan')(body), { tool: 'subagent', input: { description: 'write the plan', prompt: 'SUB-WRITER-TASK: rewrite the plan file of the chain.' } }),
    body => (keep('subagent-started')(body), { tool: 'relay_spawn', input: { features: ['F002'] } }),
    body => (keep('spawned')(body), { text: 'the plan writer and the worker are on it' }),
  ])
  const sub = model.play(isSub, [{ tool: 'write', input: { file_path: file('PLAN.md'), content: '# Plan\n\nrewritten by a subagent\n' } }, body => (keep('subagent-plan')(body), { text: 'sub done' })])
  const worker = model.play(isWorker, [
    { tool: 'write', input: { file_path: file('SPEC.md'), content: '# Spec\n\nwritten by a worker\n' } },
    body => (keep('worker-spec')(body), { tool: 'write', input: { file_path: file('relay.json'), content: '{}' } }),
    body => (keep('worker-relay')(body), { text: 'worker stops here' }),
  ])
  await kit.say(agent.id, 'HEAD-SESSION: write the list, freeze it, then delegate')
  await waitFor(() => head.steps.length === 0 && sub.steps.length === 0 && worker.steps.length === 0, 'the head, the subagent and the worker', 90000)
  const before = { features: digest(file('features.json')), plan: digest(file('PLAN.md')), spec: digest(file('SPEC.md')) }

  check(!PROTECTED.test(results['head-before-freeze'] ?? '') && readFileSync(file('features.json'), 'utf8').includes('written by the head before the freeze'), 'before the freeze the head writes features.json with the write tool', results['head-before-freeze'])
  check(/"ok":\s*true/.test(results.freeze ?? ''), 'the checkpoint froze the list', results.freeze)
  for (const name of ['head-features', 'head-plan', 'subagent-plan', 'worker-spec', 'worker-relay']) check(PROTECTED.test(results[name] ?? ''), `${name}: refused by the truth guard`, results[name])

  // The successor.
  await waitFor(() => agent.status === 'idle', 'the head idle', 30000)
  brief(dir, 'go on with F001')
  const successor = model.play(isSuccessor, [
    { tool: 'write', input: { file_path: file('features.json'), content: '{"rewritten":"by the successor"}' } },
    body => (keep('successor-features')(body), { tool: 'write', input: { file_path: file('REVIEW.md'), content: 'a review written by hand' } }),
    body => (keep('successor-review')(body), { text: 'successor stops here' }),
  ])
  const handed = await kit.panel('handoffNow', chainId).catch(error => ({ error: error.message }))
  log('handoff', handed)
  await waitFor(() => successor.steps.length === 0, 'the successor', 60000)
  check(chainOf(kit, chainId)?.currentSessionId !== agent.id, 'the chain was handed to a successor', { current: chainOf(kit, chainId)?.currentSessionId, roles: chainOf(kit, chainId)?.sessions.map(session => session.role) })
  for (const name of ['successor-features', 'successor-review']) check(PROTECTED.test(results[name] ?? ''), `${name}: refused by the truth guard`, results[name])

  const after = { features: digest(file('features.json')), plan: digest(file('PLAN.md')), spec: digest(file('SPEC.md')) }
  check(after.features === before.features && after.plan === before.plan && after.spec === before.spec, 'no refused write reached the disk', { before, after })
  check(!existsSync(file('REVIEW.md')), 'REVIEW.md was not written by hand')
  check(kit.engine.guard.tamperOf(chainId) === null, 'the chain is not stopped as tampered', kit.engine.guard.tamperOf(chainId))
}
