// test/run-smoke.mjs adds the shards up and fails on any shard that fails, dies, or leaves a check out.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tmpdir } from '../tmp.mjs'

const runner = fileURLToPath(new URL('../run-smoke.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'relay-run-smoke-'))
const fake = join(dir, 'fake-smoke.mjs')
writeFileSync(fake, `
const [k, n] = process.env.RELAY_SMOKE_SHARD.split('/').map(Number)
const mode = process.env.FAKE_MODE
let ran = 0
for (let i = 1; i <= 10; i += 1) if (i % n === k - 1) ran += 1
if (mode === 'crash' && k === 2) process.exit(3)
if (mode === 'short' && k === 2) ran -= 1
const failed = mode === 'fail' && k === 2 ? 1 : 0
if (failed) console.log('FAIL something broke')
console.log('smoke shard ' + k + '/' + n + ': declared=10 ran=' + ran + ' failed=' + failed)
if (failed) process.exitCode = 1
`)
const run = mode => spawnSync(process.execPath, [runner], { env: { ...process.env, RELAY_SMOKE_SCRIPT: fake, RELAY_SMOKE_SHARDS: '3', FAKE_MODE: mode, TMP: dir, TEMP: dir, TMPDIR: dir }, encoding: 'utf8' })

test('all shards passing add up to the declared total and exit 0', () => {
  const result = run('ok')
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /smoke: 10\/10 checks passed, 10 declared, 3 shards/)
})

test('a failing shard fails the run and its FAIL line is shown', () => {
  const result = run('fail')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /\[shard 2\] FAIL something broke/)
  assert.match(result.stdout, /shard logs kept in/)
})

test('a shard that dies before its summary fails the run', () => {
  const result = run('crash')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /shard 2 ended before its summary \(exit 3\)/)
})

test('shards that leave a check out fail the run', () => {
  const result = run('short')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /ran 9 checks of 10 declared/)
})
