// F21: AloneCommands never treats a read failure as an empty list it may overwrite; a queued add stays pending and is
// merged once the file is readable again. An unknown list is on the safe side (run alone). DSH #6 M8: a damaged one is
// kept aside and started again.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AloneCommands } from '../../lib/machine.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (what, ms = 5000) => {
  for (let i = 0; i < ms / 25; i += 1) { if (what()) return true; await sleep(25) }
  return what()
}

test('F21 / #6 M8 a damaged commands file is kept aside and started again; until then every command runs alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f21-'))
  const path = join(dir, 'alone-commands.json')
  const damaged = '{ not valid json'
  writeFileSync(path, damaged)
  const alone = new AloneCommands({ path, warn: () => {} })
  try {
    // Nothing is ever added while every command runs alone: asking is what mends it.
    assert.equal(alone.scopeOf('p', 'cmd'), 'machine', 'an unknown list is conservative: run alone')
    assert.ok(await until(() => alone.scopeOf('p', 'cmd') === null), 'the list is usable again')
    const kept = readdirSync(dir).filter(name => name.startsWith('alone-commands.json.corrupt-'))
    assert.equal(kept.length, 1)
    assert.equal(readFileSync(join(dir, kept[0]), 'utf8'), damaged, 'the damaged file is kept as it was')
    alone.add('p', 'cmd', 'project')
    assert.ok(await until(() => { try { return JSON.parse(readFileSync(path, 'utf8')).commands.some(item => item.command === 'cmd') } catch { return false } }))
    assert.equal(alone.scopeOf('p', 'cmd'), 'project')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F21 a commands file that cannot be read is not replaced; the change waits and merges once it can', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f21c-'))
  const path = join(dir, 'alone-commands.json')
  mkdirSync(path) // stands for EBUSY / EPERM
  const alone = new AloneCommands({ path, warn: () => {} })
  try {
    assert.equal(alone.scopeOf('p', 'cmd'), 'machine')
    alone.add('p', 'cmd', 'machine')
    await sleep(350)
    assert.equal(statSync(path).isDirectory(), true)
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.corrupt-')), [])
    rmSync(path, { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, commands: [{ project: 'p', command: 'old', scope: 'machine', at: Date.now() }] }))
    assert.ok(await until(() => { try { return JSON.parse(readFileSync(path, 'utf8')).commands.length === 2 } catch { return false } }, 6000), 'the pending add is merged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F21 a readable list is still merged under the shared queue (existing command kept, new command added)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f21b-'))
  const path = join(dir, 'alone-commands.json')
  writeFileSync(path, JSON.stringify({ version: 1, commands: [{ project: 'p', command: 'a', scope: 'project', at: Date.now() }] }))
  const alone = new AloneCommands({ path, warn: () => {} })
  try {
    assert.equal(alone.scopeOf('p', 'a'), 'project')
    alone.add('p', 'b', 'machine')
    const done = await until(() => {
      try { return JSON.parse(readFileSync(path, 'utf8')).commands.some(item => item.command === 'b') } catch { return false }
    }, 5000)
    assert.ok(done)
    const commands = JSON.parse(readFileSync(path, 'utf8')).commands
    assert.deepEqual(commands.map(item => item.command).sort(), ['a', 'b'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
