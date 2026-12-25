// Run test/smoke.mjs in shards side by side (RELAY_SMOKE_SHARDS, default 4) and add them up.
// It fails when a shard fails or dies, or when the shards do not run every declared check exactly once.
// Each shard's output is kept in a log directory, printed (and left in place) when something failed.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const count = Number(process.env.RELAY_SMOKE_SHARDS ?? 4)
if (!Number.isInteger(count) || count < 1) throw new Error(`RELAY_SMOKE_SHARDS=${process.env.RELAY_SMOKE_SHARDS} is not a positive integer`)
// RELAY_SMOKE_SCRIPT stands in another script, for test/unit/run-smoke.test.mjs.
const smoke = process.env.RELAY_SMOKE_SCRIPT ?? join(dirname(fileURLToPath(import.meta.url)), 'smoke.mjs')
const logs = mkdtempSync(join(tmpdir(), 'relay-smoke-logs-'))
const started = Date.now()

const runShard = index => new Promise((resolve) => {
  const begun = Date.now()
  const child = spawn(process.execPath, [smoke], { env: { ...process.env, RELAY_SMOKE_SHARD: `${index}/${count}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  child.on('close', (code, signal) => {
    writeFileSync(join(logs, `shard-${index}.log`), output)
    const summary = /smoke shard \d+\/\d+: declared=(\d+) ran=(\d+) failed=(\d+)/.exec(output)
    resolve({
      index,
      seconds: Math.round((Date.now() - begun) / 1000),
      code,
      signal,
      output,
      declared: summary === null ? undefined : Number(summary[1]),
      ran: summary === null ? undefined : Number(summary[2]),
      failed: summary === null ? undefined : Number(summary[3]),
    })
  })
})

const shards = await Promise.all(Array.from({ length: count }, (_, at) => runShard(at + 1)))
const problems = []
for (const shard of shards) {
  for (const line of shard.output.split(/\r?\n/)) if (line.startsWith('FAIL ')) console.log(`[shard ${shard.index}] ${line}`)
  if (shard.declared === undefined) problems.push(`shard ${shard.index} ended before its summary (exit ${shard.code ?? shard.signal})`)
  else if (shard.code !== 0) problems.push(`shard ${shard.index}: ${shard.failed} failed, exit ${shard.code}`)
}
const declared = new Set(shards.map(shard => shard.declared))
const ran = shards.reduce((sum, shard) => sum + (shard.ran ?? 0), 0)
const failed = shards.reduce((sum, shard) => sum + (shard.failed ?? 0), 0)
if (declared.size !== 1) problems.push(`the shards declared different numbers of checks: ${[...declared].join(', ')}`)
const total = [...declared][0]
if (declared.size === 1 && total !== undefined && ran !== total) problems.push(`the shards ran ${ran} checks of ${total} declared`)

console.log(`\n${shards.map(shard => `shard ${shard.index}: ${shard.ran ?? '?'} checks in ${shard.seconds}s`).join('; ')}`)
console.log(`smoke: ${ran - failed}/${ran} checks passed, ${total ?? '?'} declared, ${count} shards, ${Math.round((Date.now() - started) / 1000)}s`)
if (problems.length > 0) {
  for (const problem of problems) console.log(`smoke: ${problem}`)
  console.log(`smoke: shard logs kept in ${logs}`)
  process.exitCode = 1
} else {
  rmSync(logs, { recursive: true, force: true })
}
