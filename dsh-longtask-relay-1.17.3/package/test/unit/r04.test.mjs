// R04: the relay tools check their arguments, reach only the sessions of a chain, show what blocks a review, and keep
// their answers within the host's inline limit. Cases are named by the review item they cover.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'
import * as tools from '../../lib/tools.js'
import { DIFF_LIMIT } from '../../lib/worktree.js'
import { tmpdir } from '../tmp.mjs'

// The sets as written here, so a case still runs (and fails) against a lib/tools.js without them.
const { registerTools } = tools
const OUTSIDE_TOOLS = ['relay_start', 'relay_status']
const WORKER_TOOLS = ['relay_checkpoint', 'relay_status', 'relay_recall', 'relay_audit', 'relay_diff', 'relay_lock']
const REVIEWER_TOOLS = ['relay_review', 'relay_status', 'relay_recall', 'relay_audit', 'relay_diff']
const RESULT_LIMIT = 40_000

const ALL = ['relay_start', 'relay_status', 'relay_checkpoint', 'relay_finish', 'relay_review', 'relay_spawn', 'relay_propose', 'relay_audit', 'relay_recall', 'relay_diff', 'relay_lock', 'relay_control']

/** A host with one chain started by s1 in a git workspace with one commit; F001 is on its list. */
async function startedChain(t, config = {}) {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, ...config } })
  t.after(() => host.dispose())
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r04-'))
  execFileSync('git', ['init', '-q'], { cwd })
  writeFileSync(join(cwd, 'README.md'), 'start\n')
  execFileSync('git', ['add', 'README.md'], { cwd })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'start'], { cwd })
  host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  writeFileSync(store.paths(chainId).features, JSON.stringify({ features: [{ id: 'F001', title: 'the thing', priority: 1, passes: false, verify: 'node -e "process.exit(0)"', evidence: null }] }, null, 2))
  return { host, store, chainId, cwd }
}

const featureOnDisk = (store, chainId) => JSON.parse(readFileSync(store.paths(chainId).features, 'utf8')).features[0]

// ---- M48: relay_checkpoint refuses what its schema does not take ------------------------------------------------------

test('M48 a misspelt field is refused and named, and nothing is recorded', async (t) => {
  const { host, store, chainId } = await startedChain(t)
  for (const [args, field] of [
    [{ features: [{ id: 'F001', pass: true, evidence: 'ran it' }] }, '"pass"'],
    [{ feature: [{ id: 'F001', passes: true }] }, '"feature"'],
    [{ blockers: { kind: 'external', action: 'log in' } }, '"blockers"'],
  ]) {
    const result = await host.callTool('s1', 'relay_checkpoint', args)
    assert.equal(result.code, 'invalid_arguments', JSON.stringify(result))
    assert.ok(result.message.includes(field), result.message)
  }
  assert.equal(featureOnDisk(store, chainId).passes, false)
  assert.equal(store.readChain(chainId).blocker ?? null, null)
})

test('M48 a boolean written as a string is refused, naming the field', async (t) => {
  const { host, store, chainId } = await startedChain(t)
  const passes = await host.callTool('s1', 'relay_checkpoint', { features: [{ id: 'F001', passes: 'true' }] })
  assert.equal(passes.code, 'invalid_arguments')
  assert.match(passes.message, /features\[0\]\.passes: must be boolean, not string/)
  const ready = await host.callTool('s1', 'relay_checkpoint', { ready: 'true', note: 'done' })
  assert.equal(ready.code, 'invalid_arguments')
  assert.match(ready.message, /ready: must be boolean/)
  assert.equal(store.readChain(chainId).readyAt ?? null, null, 'the wrap-up is not recorded')
})

test('M48 malformed JSON is refused, not taken as an empty call that freezes the list', async (t) => {
  const { host, store, chainId } = await startedChain(t)
  const result = await host.callTool('s1', 'relay_checkpoint', '{"features":[{"id":"F001","passes":true}')
  assert.equal(result.code, 'invalid_arguments', JSON.stringify(result))
  assert.match(result.message, /not valid JSON/)
  assert.equal(host.engine.fingerprints.get(chainId), undefined, 'the list is not frozen by the broken call')
  assert.equal(featureOnDisk(store, chainId).passes, false)
})

test('M48 a blocker of the wrong shape is refused; null still clears one', async (t) => {
  const { host } = await startedChain(t)
  const wrong = await host.callTool('s1', 'relay_checkpoint', { blocker: { kind: 'external', action: 'log in', reason: 'x' } })
  assert.equal(wrong.code, 'invalid_arguments')
  assert.match(wrong.message, /blocker: unknown field "reason"/)
  const cleared = await host.callTool('s1', 'relay_checkpoint', { blocker: null, note: 'nothing blocks' })
  assert.notEqual(cleared.code, 'invalid_arguments', JSON.stringify(cleared))
})

// ---- M49: a session outside every chain carries two relay tools -------------------------------------------------------

test('M49 a session in no chain sees relay_start and relay_status only, under 600 tokens; the rest are unknown to it', async (t) => {
  const { host, cwd } = await startedChain(t)
  host.open({ id: 'plain', cwd: mkdtempSync(join(tmpdir(), 'relay-r04-plain-')) })
  assert.deepEqual(host.toolsOf('plain').sort(), [...OUTSIDE_TOOLS].sort())
  const refused = await host.callTool('plain', 'relay_checkpoint', { note: 'x' })
  assert.match(refused.error ?? '', /unknown tool/)
  // Measured as the request carries them: name, description and parameters.
  let source
  registerTools({ tools: { include: registry => { source = registry; return () => {} } } }, { locate: () => undefined, isWorker: () => false })
  const offered = source.getAll({ session: { id: 'plain', header: { cwd } } })
  assert.deepEqual(offered.map(tool => tool.name).sort(), [...OUTSIDE_TOOLS].sort())
  const chars = JSON.stringify(offered.map(({ name, description, parameters }) => ({ name, description, parameters }))).length
  assert.ok(chars / 4 <= 600, `${chars} characters is about ${Math.round(chars / 4)} tokens`)
  assert.deepEqual(source.getAll().map(tool => tool.name).sort(), [...ALL].sort(), 'the unscoped view lists them all')
})

test('M49 the exported sets are the ones these cases check', () => {
  assert.deepEqual([tools.OUTSIDE_TOOLS, tools.WORKER_TOOLS, tools.REVIEWER_TOOLS, tools.RESULT_LIMIT], [OUTSIDE_TOOLS, WORKER_TOOLS, REVIEWER_TOOLS, RESULT_LIMIT])
})

test('M49 the head gets every tool but relay_review; a worker and a reviewer get theirs', async (t) => {
  const { host, store, chainId, cwd } = await startedChain(t)
  assert.deepEqual(host.toolsOf('s1').sort(), ALL.filter(name => name !== 'relay_review').sort())
  store.update(chainId, (record) => {
    const at = new Date().toISOString()
    record.sessions.push({ sessionId: 'w1', role: 'worker', index: record.sessions.length, joinedAt: at, parentSessionId: 's1' })
    record.sessions.push({ sessionId: 'r1', role: 'reviewer', index: record.sessions.length, joinedAt: at, parentSessionId: null })
  })
  host.engine.misses.clear()
  host.open({ id: 'w1', cwd })
  host.open({ id: 'r1', cwd })
  assert.deepEqual(host.toolsOf('w1').sort(), [...WORKER_TOOLS].sort())
  assert.deepEqual(host.toolsOf('r1').sort(), [...REVIEWER_TOOLS].sort())
  assert.match((await host.callTool('w1', 'relay_spawn', { features: ['F001'] })).error ?? '', /unknown tool/)
})

// ---- X03: relay_status says why a review does not run -----------------------------------------------------------------

test('X03 relay_status shows a review that did not run, a failed write, and a review waiting for a place', async (t) => {
  const { host, store, chainId } = await startedChain(t, { independentReview: true })
  const at = new Date(Date.now() + 1000).toISOString()
  store.update(chainId, (record) => {
    record.reviewFault = { what: 'the final review', reason: 'cannot load the reviewer preset', install: false, at, count: 2 }
    record.review = { round: 1, waitingForPlace: { since: at, reason: 'every background session place is taken' } }
  })
  host.engine.noteWriteFault(chainId, 'audit', new Error('ENOSPC: no space left on device'))
  host.engine.statusCache = null
  const status = await host.callTool('s1', 'relay_status', { chainId })
  const [chain] = status.chains
  assert.equal(chain.reviewFault?.reason, 'cannot load the reviewer preset')
  assert.equal(chain.reviewFault?.count, 2)
  assert.deepEqual(chain.writeFault?.whats, ['audit'])
  assert.match(chain.writeFault?.reason ?? '', /ENOSPC/)
  assert.match(chain.review?.waitingForPlace?.reason ?? '', /place is taken/)
})

// ---- L27: answers stay within the host's inline limit and say how to get the rest -------------------------------------

test('L27 relay_audit with limit 200 and full stays within the limit and says how to read the rest', async (t) => {
  const { host, store, chainId } = await startedChain(t)
  for (let index = 0; index < 200; index += 1) host.engine.record(store, chainId, { kind: 'test.big', actor: 's1', detail: { index, text: 'x'.repeat(5000) } })
  for (const args of [{ limit: 200, full: true }, { limit: 200 }]) {
    const result = await host.callTool('s1', 'relay_audit', args)
    assert.equal(result.ok, true)
    assert.ok(JSON.stringify(result).length <= RESULT_LIMIT, `${JSON.stringify(result).length} characters`)
    if (args.full) {
      assert.ok(result.omitted > 0)
      assert.match(result.omittedNote, /relay_recall/)
      assert.equal(result.records.at(-1).detail.index, 199, 'the newest records are kept')
    }
  }
  assert.ok(RESULT_LIMIT < 50_000, 'below the host\'s 12,500-token inline limit')
})

test('L27 relay_diff of one long file stays within the limit and says how to narrow it', async (t) => {
  const { host, cwd } = await startedChain(t)
  writeFileSync(join(cwd, 'big.txt'), `${'line of text that keeps going\n'.repeat(4000)}`)
  execFileSync('git', ['add', 'big.txt'], { cwd })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'big'], { cwd })
  const result = await host.callTool('s1', 'relay_diff', { path: 'big.txt' })
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300))
  assert.equal(result.truncated, true)
  assert.ok(DIFF_LIMIT <= 40_000)
  assert.ok(JSON.stringify(result).length < 50_000, `${JSON.stringify(result).length} characters`)
  assert.match(result.hint, /path/)
})
