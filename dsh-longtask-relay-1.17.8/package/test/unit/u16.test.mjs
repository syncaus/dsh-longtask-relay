// claude-longtask-relay #127 15, 16: what a verify command run by the plugin leaves behind: a workspace turned bare, programs that never end.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, repository, until } from './group-world.mjs'
import { tmpdir } from '../tmp.mjs'

const { runVerifyCommand } = await import('../../lib/verify.js')
const { gitSync, withoutRepository } = await import('../../lib/git.js')
const { endTrees } = await import('../../lib/end-tree.js')

test('15: a verify command whose tests make repositories does not reach the one GIT_DIR named when the plugin started', async () => {
  const workspace = repository()
  const elsewhere = mkdtempSync(join(tmpdir(), 'gh127-bare-'))
  process.env.GIT_DIR = join(workspace, '.git')
  try {
    const run = await runVerifyCommand('git init -q --bare', { cwd: elsewhere, timeoutMs: 30_000 })
    assert.equal(run.exitCode, 0, run.outputTail)
    const through = { spawn: ({ argv, cwd }) => { const child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); return child } }
    if (process.platform !== 'win32') assert.equal((await runVerifyCommand('test -z "$GIT_DIR"', { cwd: elsewhere, timeoutMs: 30_000, subprocess: through })).exitCode, 0)
    assert.equal(gitSync(['rev-parse', '--is-bare-repository'], { cwd: elsewhere, encoding: 'utf8' }).trim(), 'true', 'nor does a git of the plugin')
    assert.deepEqual(withoutRepository({ Git_Dir: 'x', GIT_SSH: 'ssh' }), { GIT_SSH: 'ssh' })
  } finally { delete process.env.GIT_DIR }
  assert.equal(git(workspace, 'config', '--get', 'core.bare').trim(), 'false')
  assert.equal(git(elsewhere, 'config', '--get', 'core.bare').trim(), 'true')
})

test('16: a program an ended command had still started is ended too', { skip: process.platform !== 'win32' }, async () => {
  const started = Date.now() - 1000
  // Its parent is gone, as that of a program Git Bash was about to let go when it was ended.
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    console.log(child.pid); child.unref()`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  let out = ''
  parent.stdout.on('data', chunk => { out += chunk })
  await new Promise(resolve => parent.on('close', resolve))
  const left = Number(out)
  const alive = () => { try { process.kill(left, 0); return true } catch { return false } }
  assert.equal(alive(), true)
  try {
    endTrees([parent.pid], { since: started })
    assert.ok(await until(() => !alive(), 20_000), 'still there')
  } finally { if (alive()) process.kill(left) }
})

test('16: ending one command leaves the other children of this process alone, and what an earlier holder of its pid left', { skip: process.platform !== 'win32' }, async () => {
  const idle = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const [command, sibling] = [idle(), idle()]
  const gone = child => child.exitCode !== null || child.signalCode !== null
  await new Promise(resolve => setTimeout(resolve, 300))
  try {
    endTrees([command.pid], { since: Date.now() - 5000 })
    assert.ok(await until(() => gone(command)))
    await new Promise(resolve => setTimeout(resolve, 4000)) // the second look takes one to three seconds
    assert.equal(gone(sibling), false)
  } finally { sibling.kill(); command.kill() }
})
