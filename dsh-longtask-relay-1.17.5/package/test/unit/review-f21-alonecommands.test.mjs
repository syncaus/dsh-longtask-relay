// F21: AloneCommands never treats a read failure or a damaged file as an empty list it may overwrite; a queued add
// stays pending and is merged once the file is readable again. An unknown list is on the safe side (run alone).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AloneCommands } from '../../lib/machine.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (what, ms = 5000) => {
  for (let i = 0; i < ms / 25; i += 1) { if (what()) return true; await sleep(25) }
  return what()
}

test('F21 a damaged commands file is not overwritten by add; the change waits and merges after the file is repaired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f21-'))
  const path = join(dir, 'alone-commands.json')
  const damaged = '{ not valid json'
  writeFileSync(path, damaged)
  const warnings = []
  const alone = new AloneCommands({ path, warn: text => warnings.push(text) })
  try {
    assert.equal(alone.scopeOf('p', 'cmd'), 'machine', 'an unknown list is conservative: run alone')
    alone.add('p', 'cmd', 'machine')
    await sleep(350)
    assert.equal(readFileSync(path, 'utf8'), damaged, 'the damaged file was not replaced with an empty-list-plus-new-entry document')
    assert.ok(warnings.some(text => text.includes('could not read')), 'the read problem is warned about')
    assert.equal(alone.scopeOf('p', 'cmd'), 'machine', 'while unreadable it still runs alone')

    const old = { project: 'p', command: 'old', scope: 'machine', at: Date.now() }
    writeFileSync(path, JSON.stringify({ version: 1, commands: [old] }))
    const merged = await until(() => {
      try { return JSON.parse(readFileSync(path, 'utf8')).commands.some(item => item.command === 'cmd') } catch { return false }
    }, 6000)
    assert.ok(merged, 'the pending add is retried and committed after the file is valid again')
    const commands = JSON.parse(readFileSync(path, 'utf8')).commands
    assert.ok(commands.some(item => item.command === 'old' && item.project === 'p'), 'the other recorded command survived')
    assert.ok(commands.some(item => item.command === 'cmd' && item.project === 'p' && item.scope === 'machine'))
    assert.equal(alone.scopeOf('p', 'cmd'), 'machine')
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
