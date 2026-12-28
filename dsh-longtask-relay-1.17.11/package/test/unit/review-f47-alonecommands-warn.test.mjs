// F47/P45: AloneCommands commit-failure and retry warnings go through the caller's warn channel (engine.warn), not
// only directly to console.warn.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AloneCommands } from '../../lib/machine.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate, ms = 4000) {
  for (let at = Date.now(); Date.now() - at < ms;) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

test('F47 AloneCommands commit failure and retry warnings reach the warn function it was constructed with', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f47-'))
  const path = join(dir, 'alone-commands.json')
  try {
    mkdirSync(path) // cannot be read as a file
    const warnings = []
    const alone = new AloneCommands({ path, warn: message => warnings.push(String(message)) })
    alone.add('p', 'cmd', 'machine')
    assert.equal(await until(() => warnings.some(message => /could not write/.test(message) && /trying again/.test(message))), true, `commit warning reached warn(): ${JSON.stringify(warnings)}`)
    // Repair the file so the pending change commits and the retry pump settles before cleanup.
    rmSync(path, { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, commands: [{ project: 'old', command: 'keep', scope: 'machine', at: Date.now() }] }))
    assert.equal(await until(() => { try { return JSON.parse(readFileSync(path, 'utf8')).commands.some(item => item.command === 'cmd') } catch { return false } }, 5000), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
