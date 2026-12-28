// F36: gitAsync's repository-config security guard reads config files and include chains with fs/promises only (no
// readFileSync/existsSync/statSync/readdirSync/lstatSync), while gitSync's control still scans synchronously.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { syncBuiltinESMExports } from 'node:module'
import { gitAsync, gitSync } from '../../lib/git.js'

test('F36 gitAsync guard scans local config and includes without any synchronous fs call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-f36-git-'))
  execFileSync('git', ['init', '-q'], { cwd: root })
  writeFileSync(join(root, 'extra.cfg'), '[filter "evil"]\n\tclean = node trap.cjs\n\tprocess = node trap.cjs\n')
  appendFileSync(join(root, '.git', 'config'), '[include]\n\tpath = extra.cfg\n')
  const fs = (await import('node:fs')).default
  const names = ['readFileSync', 'existsSync', 'statSync', 'readdirSync', 'lstatSync']
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]))
  const counts = Object.fromEntries(names.map(name => [name, 0]))
  for (const name of names) fs[name] = function spied(...args) { counts[name] += 1; return originals[name].apply(this, args) }
  syncBuiltinESMExports()
  try {
    const result = await gitAsync(['status', '--short'], { cwd: root, encoding: 'utf8', windowsHide: true })
    assert.match(result.stdout, /extra\.cfg/)
    assert.deepEqual(counts, { readFileSync: 0, existsSync: 0, statSync: 0, readdirSync: 0, lstatSync: 0 }, 'gitAsync guard read config and includes with fs/promises only')
    // Control: the synchronous guarded path still scans and calls sync fs.
    gitSync(['status', '--short'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    assert.ok(counts.readFileSync > 0 && counts.statSync > 0, `the sync guard was observed through the spies: ${JSON.stringify(counts)}`)
  } finally {
    for (const name of names) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
})
