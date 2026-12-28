// E01 (H01): background work that fails must not take the host down. DSH exits on any uncaught exception or unhandled
// rejection (dsh-app-boot installFailLoud); `uncaught` below catches what would have reached it.
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chainWorld, uncaught } from './relay-world.mjs'

/** One turn of s1 that grows its token usage, ended the host's way. */
async function oneTurn(world, text = 'go on') {
  const { host, drive, meter } = world
  host.say('s1', text)
  while (drive.agent.status !== 'idle') {
    meter.add('s1', 500)
    drive.step({ text: 'working' })
    await drive.endTurn()
  }
}

test('H01: a hand-edited PLAN.md, then two turns of the head: no uncaught error, the chain shows the tamper', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  appendFileSync(join(world.dir, 'PLAN.md'), '\nOne more line, typed by hand.\n')
  const seen = await uncaught(async () => {
    await oneTurn(world, 'I added a line to the plan')
    await oneTurn(world, 'and one more thing')
  })
  assert.deepEqual(seen.map(error => error.message), [])
  assert.deepEqual(world.engine.guard.tamperOf(world.chainId)?.files, ['PLAN.md'])
  const summary = world.engine.status().find(item => item.chainId === world.chainId)
  assert.ok(summary.tamper != null, 'the panel shows the tamper')
})

test('H01: relay.json busy past every retry when a turn ends: no uncaught error, a warning', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  const update = world.store.update.bind(world.store)
  world.store.update = () => { throw Object.assign(new Error('EBUSY: resource busy or locked, rename relay.json'), { code: 'EBUSY' }) }
  const seen = await uncaught(() => oneTurn(world))
  world.store.update = update
  assert.deepEqual(seen.map(error => error.message), [])
  assert.ok(world.engine.warnings?.some?.(line => /EBUSY/.test(line)) ?? world.host.warnings.some(line => /EBUSY/.test(line)), 'a warning names the failure')
})

test('H01: a write that fails (disk full) when a turn ends: no uncaught error, a warning', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  const warned = []
  const warn = world.engine.warn.bind(world.engine)
  world.engine.warn = (message) => { warned.push(message); warn(message) }
  const update = world.store.update.bind(world.store)
  world.store.update = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) }
  const seen = await uncaught(() => oneTurn(world))
  world.store.update = update
  assert.deepEqual(seen.map(error => error.message), [])
  assert.ok(warned.some(line => /ENOSPC/.test(line)), JSON.stringify(warned))
})

test('H01: on a chain locked by a tamper, noteUsage writes nothing', async (t) => {
  const world = await chainWorld()
  t.after(() => world.host.dispose())
  appendFileSync(join(world.dir, 'PLAN.md'), '\nedited\n')
  world.store.readChain(world.chainId)
  assert.ok(world.engine.guard.tamperOf(world.chainId) !== null, 'the chain is locked')
  const before = readFileSync(join(world.dir, 'relay.json'), 'utf8')
  let writes = 0
  const update = world.store.update.bind(world.store)
  world.store.update = (...args) => { writes += 1; return update(...args) }
  world.meter.add('s1', 9000)
  const seen = await uncaught(async () => { world.engine.noteUsage('s1', { breakdown: world.meter.usage.get('s1') }) })
  assert.deepEqual(seen.map(error => error.message), [])
  assert.equal(writes, 0, 'no write was tried')
  assert.equal(readFileSync(join(world.dir, 'relay.json'), 'utf8'), before)
})

test('H01: maybeAutoLaunch whose first write fails resolves, leaves the launch card, and launches on the next try', async (t) => {
  const world = await chainWorld({ cluster: true })
  t.after(() => world.host.dispose())
  const { engine, store, chainId } = world
  store.update(chainId, (record) => {
    record.status = 'planning'
    record.launchPlan = { groups: [{ id: 'G1', title: 'one', features: ['F001'], isolation: 'shared', reason: 'own file' }], proposedAt: new Date().toISOString() }
  })
  engine.launchIssues = () => []
  let launched = 0
  engine.launchCluster = async () => { launched += 1; store.update(chainId, (record) => { record.launchPlan.launchedAt = new Date().toISOString(); record.status = 'active' }) }
  const update = store.update.bind(store)
  let failOnce = true
  store.update = (id, fn) => update(id, (record) => {
    const probe = structuredClone(record)
    fn(probe)
    if (failOnce && probe.launchPlan?.auto?.status === 'running') { failOnce = false; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
    fn(record)
  })
  let result
  const seen = await uncaught(async () => { result = await engine.maybeAutoLaunch(chainId) })
  assert.deepEqual(seen.map(error => error.message), [])
  assert.equal(result, false)
  assert.equal(launched, 0)
  const summary = engine.status().find(item => item.chainId === chainId)
  assert.equal(summary.launchPending, true, 'the launch card is there for the human')
  assert.equal(await engine.maybeAutoLaunch(chainId), true, 'the next try launches')
  assert.equal(launched, 1)
})

test('P60: maybeAutoLaunch whose first claim of the chain fails to write (disk full) resolves with a warning and launches on the next try', async (t) => {
  const world = await chainWorld({ cluster: true })
  t.after(() => world.host.dispose())
  const { engine, store, chainId } = world
  store.update(chainId, (record) => {
    record.status = 'planning'
    record.launchPlan = { groups: [{ id: 'G1', title: 'one', features: ['F001'], isolation: 'shared', reason: 'own file' }], proposedAt: new Date().toISOString() }
  })
  engine.launchIssues = () => []
  let launched = 0
  engine.launchCluster = async () => { launched += 1; store.update(chainId, (record) => { record.launchPlan.launchedAt = new Date().toISOString(); record.status = 'active' }) }
  const claim = engine.claims.claim.bind(engine.claims)
  let failOnce = true
  engine.claims.claim = (id) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
    return claim(id)
  }
  let result
  const seen = await uncaught(async () => { void engine.maybeAutoLaunch(chainId).then(value => { result = value }) ; await new Promise(resolve => setTimeout(resolve, 50)) })
  assert.deepEqual(seen.map(error => error.message), [], 'no unhandled rejection reaches the Host')
  assert.equal(result, false)
  assert.equal(launched, 0)
  assert.equal(world.host.warnings.some(line => /ENOSPC/.test(line)), true, 'the failed claim is warned about')
  assert.equal(await engine.maybeAutoLaunch(chainId), true, 'the next try launches')
  assert.equal(launched, 1)
})

test('P60: a mapping review whose claim of the chain cannot be written returns nothing and warns instead of throwing', async (t) => {
  const world = await chainWorld({ cluster: true })
  t.after(() => world.host.dispose())
  const { engine, chainId } = world
  engine.claims.claim = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
  assert.equal(engine.maybeStartMappingReview(chainId), null)
  assert.equal(world.host.warnings.some(line => /mapping review: ENOSPC/.test(line)), true)
})
