// U10: P44 a person pausing or resuming a chain (the pane, a Feishu card, /relay pause|resume) is audited as human;
// P45 the worker approval code knows DSH's question tool by its own name (ask_user_question), one list with
// lib/head-approval.js; P46 the README says where a question of a chain session goes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { handleRelayCommand } from '../../lib/command.js'
import { ASK_TOOL } from '../../lib/dsh-tool-policy.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

/** A host with the plugin, a chain headed by s1 and a worker w1. */
async function chainHost(t, config = {}) {
  const host = createHost({ plugin, config: { ...BASE, ...config } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u10-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  await drive.endTurn()
  const { store } = host.engine.findChain(chainId)
  const change = (fn) => { store.update(chainId, fn); host.engine.statusCache = null }
  change((record) => {
    record.status = 'active'
    record.sessions.push({ sessionId: 'w1', role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: 's1' })
  })
  host.open({ id: 'w1', cwd })
  return { host, chainId, store, change }
}

const actorsOf = (store, chainId, kind) => store.readAudit(chainId, 1000).filter(record => record.kind === kind).map(record => record.actor)

test('P44: pausing and resuming from the pane, and a review the pause cancels, are audited as human', async (t) => {
  const { host, chainId, store, change } = await chainHost(t)
  host.remote.setPaused(chainId, true)
  host.remote.setPaused(chainId, false)
  assert.deepEqual(actorsOf(store, chainId, 'chain.paused'), ['human'])
  assert.deepEqual(actorsOf(store, chainId, 'chain.resumed'), ['human'])
  change((record) => { record.status = 'reviewing'; record.review = { round: 1 } })
  host.remote.setPaused(chainId, true)
  assert.deepEqual(actorsOf(store, chainId, 'review.cancelled'), ['human'], 'the review the person\'s pause cancelled')
})

test('P44: /relay pause and /relay resume are audited as human; a session\'s own pause keeps its id', async (t) => {
  const { host, chainId, store } = await chainHost(t)
  const agent = host.drive('s1').agent
  const invocation = rawInput => ({ agent, rawInput, attachments: [], signal: new AbortController().signal })
  assert.equal((await handleRelayCommand(host.engine, invocation('pause'))).kind, 'success')
  assert.equal((await handleRelayCommand(host.engine, invocation('resume'))).kind, 'success')
  assert.deepEqual(actorsOf(store, chainId, 'chain.paused'), ['human'])
  assert.deepEqual(actorsOf(store, chainId, 'chain.resumed'), ['human'])
  const own = await host.callTool('s1', 'relay_control', { action: 'pause', reason: 'waits for the deploy; resume after it' })
  assert.notEqual(own.ok, false, JSON.stringify(own))
  assert.deepEqual(actorsOf(store, chainId, 'chain.paused'), ['human', 's1'])
})

test('P45: with headApprovesWorkers a worker\'s ask_user_question is not offered to the head; the approval list is DSH\'s', async (t) => {
  const { host } = await chainHost(t, { headApprovesWorkers: true })
  assert.equal(ASK_TOOL, 'ask_user_question')
  const told = host.engine.tellHeadOfApproval({ id: 'ap-q', relayId: 'w1', purpose: 'worker', tool: ASK_TOOL, input: '' })
  assert.equal(told, false, 'a question goes to the human only')
  assert.equal(host.engine.tellHeadOfApproval({ id: 'ap-b', relayId: 'w1', purpose: 'worker', tool: 'bash', input: '' }), true, 'another tool is offered to the head')
  const cluster = readFileSync(new URL('../../lib/engine-cluster.js', import.meta.url), 'utf8')
  assert.doesNotMatch(cluster, /AskUserQuestion|CodexQuestion|CodexLaunch|CodexPlan/, 'no tool names of other products')
})

test('P46: the README says a head\'s questions wait as relay to-dos and workers and reviewers have no question tool', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.doesNotMatch(readme, /普通问答 `user-questions\/request` 仍留在 DSH 原生界面/)
  const line = readme.split(/\r?\n/).find(text => text.includes('飞书侧挂需要配置自建飞书应用'))
  assert.ok(line, 'the Feishu limitation paragraph is there')
  assert.match(line, /链头会话的会进接力待办（面板、飞书/)
  assert.match(line, /工作会话和评审员没有提问工具/)
})

test('P54: a background job that ends wakes an idle head past a notice DSH parked in its next step, not past words of a person', async () => {
  const { viewMethods } = await import('../../lib/engine-views.js')
  const run = nextStep => {
    const told = []
    const agent = { status: 'idle', inbox: { nextTurn: [], nextStep } }
    const self = {
      membershipForSession: () => ({ chain: { status: 'active', sessions: [{ sessionId: 's1', role: 'head', retiredAt: null }] } }),
      ctx: { get: () => new Map([['s1', agent]]) },
      notifyAgent: (_agent, text) => told.push(text),
      warn: () => {},
    }
    viewMethods.noteJobSettled.call(self, { id: 'bash-1', owner: 's1', label: 'build', status: 'completed' })
    return told
  }
  assert.equal(run([{ source: { kind: 'approval-policy' } }]).length, 1, 'a parked notice does not hold the wake-up')
  assert.equal(run([{ source: { kind: 'user' } }]).length, 0, 'words of a person go first')
  assert.equal(run([]).length, 1)
})
