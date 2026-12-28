// claude-longtask-relay #127, items 3, 5 and 6: a long hold does not read as a stuck one, one failed command does not cost the others of
// its report their pass, and what a first try failed on is kept when the command is run again whole.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { commit, feature, repository, world } from './group-world.mjs'
const { registerTools } = await import('../../lib/tools.js')

/** c.cjs <name>: notes the run in runs.log; `needs` fails unless `up` ran since the last `down`; another fails while fail-<name> is there. */
const SCRIPT = `const fs = require('node:fs')
const name = process.argv[2]
let ran = []
try { ran = fs.readFileSync('runs.log', 'utf8').trim().split('\\n') } catch {}
fs.appendFileSync('runs.log', name + '\\n')
if (name === 'needs' && ran.lastIndexOf('up') <= ran.lastIndexOf('down')) { console.log('the service is not up'); process.exit(3) }
if (fs.existsSync('.relay/fail-' + name)) { console.log('broken: ' + name); process.exit(1) }
`
function setUp(features, options = {}) {
  const cwd = repository()
  commit(cwd, 'c.cjs', SCRIPT)
  const w = world({ cwd, features, ...options })
  const tools = new Map()
  registerTools({ tools: { include: registry => { for (const definition of registry.getAll()) tools.set(definition.name, definition); return () => {} } } }, w.engine)
  return { ...w, report: args => tools.get('relay_checkpoint').execute(args, { agent: w.agent }), fail: name => writeFileSync(join(cwd, '.relay', `fail-${name}`), '') }
}
const pass = (...ids) => ids.map(id => ({ id, passes: true, evidence: `ran ${id}` }))
const three = () => ['one', 'two', 'three'].map((name, at) => feature(`F${at + 1}`, { verify: `node c.cjs ${name}` }))

test('5: one failed command does not cost the features that passed: they are recorded, the failed one is named', async () => {
  const w = setUp(three())
  w.fail('two')
  const result = await w.report({ features: pass('F1', 'F2', 'F3'), note: 'three at once' })
  assert.deepEqual(['F1', 'F2', 'F3'].map(id => w.feature(id).passes), [true, false, true], JSON.stringify(result))
  assert.equal(result.ok, true)
  assert.deepEqual([result.failedPasses, result.verified.map(item => item.id)], [['F2'], ['F1', 'F3']])
  assert.match(result.failedNote, /F2 .*not passing.*F1, F3 .*recorded/)
  assert.match(result.failedItems[0].outputTail, /broken: two/)
  assert.equal(w.feature('F2').evidence ?? null, null, 'nothing of the failed report is written')
  assert.deepEqual([w.chain().attempts.F2.verifies, w.chain().attempts.F1?.verifies ?? 0], [1, 0])
  assert.match(readFileSync(w.store.paths(w.chainId).progress, 'utf8'), /three at once/)
  w.engine.dispose()
})

test('5: with every command failed the report is refused as before; ready does not go through beside a failed pass', async () => {
  const w = setUp(three())
  w.fail('two')
  assert.equal((await w.report({ features: pass('F2') })).code, 'verify_failed')
  // The wrap-up itself would go through: only the failed pass stands in its way.
  w.engine.readyRefusalOf = () => undefined
  const result = await w.report({ features: pass('F1', 'F2'), ready: true })
  assert.match(result.failedNote, /ready=true was not taken/)
  assert.equal(w.feature('F1').passes, true)
  assert.equal(w.audit('session.ready').length, 0)
  w.engine.dispose()
})

test('6: a failed command of a report leaves its whole output in a file the audit names', async () => {
  const w = setUp(three())
  w.fail('two')
  const result = await w.report({ features: pass('F2') })
  const [run] = w.audit('verify.ran').at(-1).detail.runs
  assert.match(readFileSync(run.outputFile, 'utf8'), /^command: node c\.cjs two[\s\S]*broken: two/)
  assert.equal(result.items[0].outputFile, run.outputFile)
  w.engine.dispose()
})

test('6: a command run again whole after its left-out parts made it fail keeps what the first try said, down to the acceptance', async () => {
  const commands = ['node c.cjs up && node c.cjs a && node c.cjs down', 'node c.cjs up && node c.cjs needs && node c.cjs down']
  const w = setUp(commands.map((verify, at) => feature(`F${at + 1}`, { verify, passes: true })))
  const result = await w.engine.finishVerified({ agent: w.agent, chainId: w.chainId, evidence: 'all' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const run = w.audit('verify.final').at(-1).detail.runs.find(item => item.command === commands[1])
  assert.deepEqual([run.exitCode, run.retriedWhole, run.firstTry.exitCode], [0, true, 3])
  assert.match(readFileSync(run.firstTry.outputFile, 'utf8'), /the service is not up/)
  const [shown] = w.chain().finishFlaky
  assert.deepEqual([shown.command, shown.exitCode, shown.whole, shown.outputFile], [commands[1], 3, true, run.firstTry.outputFile])
  assert.doesNotMatch(JSON.stringify(w.chain().finalPasses), /the service is not up/)
  w.engine.dispose()
})

test('3: a hold is said to be stuck only after 10 minutes, and a restart is left to a human', async () => {
  const w = setUp(three())
  const { busyChains } = w.engine
  busyChains.add(w.chainId, 'merging group G1')
  busyChains.since.set(w.chainId, Date.now() - 5 * 60_000)
  assert.equal(busyChains.heldNote(w.chainId), ' (merging group G1) (held for 5 minutes)')
  busyChains.since.set(w.chainId, Date.now() - 11 * 60_000)
  assert.match(busyChains.heldNote(w.chainId), /held for 11 minutes.*may be stuck.*a human.*cuts off/)
  assert.equal(w.engine.status().find(item => item.chainId === w.chainId).busyMinutes, 11)
  w.engine.dispose()
})
