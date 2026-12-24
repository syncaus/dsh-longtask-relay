// V03 (review of 1.15.0): where verify commands run — a missing taskkill, services a command leaves, rare output
// encodings (L06, L08, L09), credentials and approvals (M27).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { findHost } from '../live/paths.mjs'
import { tmpdir } from '../tmp.mjs'

const verifyUrl = new URL('../../lib/verify.js', import.meta.url).href
const verify = await import(verifyUrl)
const win = process.platform === 'win32'
const nodePath = process.execPath.split('\\').join('/')
const alive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** The host's own subprocess service (dsh-subprocess-local), mounted in a bare cordis context, or why not. */
async function hostSubprocess() {
  const found = findHost()
  if (found.missing !== undefined) return { missing: found.missing }
  const scope = join(found.host, 'node_modules', '@deepseek-ai')
  const { Context } = await import(pathToFileURL(join(scope, 'cordis', 'lib', 'index.js')).href)
  const local = await import(pathToFileURL(join(scope, 'dsh-subprocess-local', 'lib', 'index.js')).href)
  const ctx = new Context()
  ctx.plugin(local.default ?? local.LocalSubprocessRuntime)
  for (let at = 0; at < 50 && ctx.get('subprocess') === undefined; at += 1) await new Promise(r => setTimeout(r, 20))
  return { subprocess: ctx.get('subprocess') }
}
const host = await hostSubprocess().catch(error => ({ missing: `cannot mount the host's subprocess service: ${error.message}` }))

/** A script that starts a detached service, prints its pid, and then waits when asked to. */
function daemonScript() {
  const dir = mkdtempSync(join(tmpdir(), 'v03-daemon-'))
  const file = join(dir, 'daemon.cjs')
  writeFileSync(file, [
    "const { spawn } = require('node:child_process')",
    "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })",
    'c.unref()',
    "console.log('daemon ' + c.pid)",
    "if (process.argv[2] === 'wait') setTimeout(() => {}, 60_000)",
  ].join('\n'))
  return { dir, file: file.split('\\').join('/') }
}

const skipHost = host.missing !== undefined && `no host subprocess service (${host.missing})`

/**
 * runVerifyCommand on the daemon script in the host's managed range: on POSIX through sh; on Windows
 * through a shell that stays in the host's Job (Windows PowerShell here; Git Bash breaks away from it, see verify.js).
 */
function runManaged(file, arg, options) {
  if (!win) return verify.runVerifyCommand(`"${nodePath}" "${file}" ${arg}`, { ...options, subprocess: host.subprocess })
  return verify.runVerifyCommand(`& '${nodePath}' '${file}' ${arg}`, { ...options, subprocess: host.subprocess, shellArgv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'] })
}

test('L09: a service the command started detached is stopped when the command ends', { skip: skipHost }, async () => {
  const { dir, file } = daemonScript()
  const run = await runManaged(file, '', { cwd: dir, timeoutMs: 60_000 })
  const pid = Number(/daemon (\d+)/.exec(run.outputTail)?.[1])
  assert.equal(run.exitCode, 0, run.outputTail)
  assert.ok(pid > 0, run.outputTail)
  try {
    assert.equal(alive(pid), false, 'the detached service is gone after the run')
    assert.match(run.outputTail, /left processes running/, 'the result says the command left a process')
  } finally {
    try { process.kill(pid) } catch { /* gone */ }
  }
})

test('L09: a service the command started detached is stopped with it at the time limit', { skip: skipHost }, async () => {
  const { dir, file } = daemonScript()
  const run = await runManaged(file, 'wait', { cwd: dir, timeoutMs: 3000 })
  const pid = Number(/daemon (\d+)/.exec(run.outputTail)?.[1])
  assert.equal(run.timedOut, true, run.outputTail)
  assert.equal(run.exitCode, null)
  assert.ok(pid > 0, run.outputTail)
  try {
    assert.equal(alive(pid), false, 'the detached service is gone after the time limit')
  } finally {
    try { process.kill(pid) } catch { /* gone */ }
  }
})

test('L08: with taskkill missing from PATH a timed-out command does not take the host down; the log warns', { skip: !win && 'taskkill is Windows only' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'v03-taskkill-'))
  const probe = join(dir, 'probe.mjs')
  // Outside a host's subprocess service (the fake host, Windows without Git Bash): Node's spawn and our taskkill.
  writeFileSync(probe, [
    `const { runVerifyCommand, findGitBash } = await import(${JSON.stringify(verifyUrl)})`,
    'findGitBash()',
    `process.env.PATH = ${JSON.stringify(dirname(process.execPath))}`,
    'const warnings = []',
    `const run = await runVerifyCommand('node -e "setTimeout(() => {}, 4000)"', { cwd: ${JSON.stringify(dir)}, timeoutMs: 1000, warn: m => warnings.push(m) })`,
    'await new Promise(r => setTimeout(r, 500))',
    "console.log(JSON.stringify({ timedOut: run.timedOut, warnings }))",
  ].join('\n'))
  let out
  try {
    out = execFileSync(process.execPath, [probe], { encoding: 'utf8', timeout: 30_000 })
  } catch (error) {
    assert.fail(`the process died (exit ${error.status}): ${error.stderr}`)
  }
  const result = JSON.parse(out.trim().split('\n').pop())
  assert.equal(result.timedOut, true)
  assert.ok(result.warnings.some(m => /taskkill could not start/.test(m)), JSON.stringify(result.warnings))
})

test('L06: output cut from the front inside a UTF-8 character still decodes as UTF-8', () => {
  const whole = Buffer.from(`${'汉'.repeat(20)}\n`, 'utf8')
  for (const skip of [1, 2]) {
    const text = verify.decodeVerifyOutput(whole.subarray(skip), { truncated: true, codePage: 936 })
    assert.equal(text, `${'汉'.repeat(19)}\n`, `cut ${skip} byte(s) into a character`)
  }
})

test('L06: a progress line ended by \\r is decoded apart from the GBK that follows it', { skip: !win && 'per-line fallback decoding is Windows only' }, () => {
  const gbk = Buffer.from([0xcd, 0xea, 0xb3, 0xc9, 0x0a]) // 完成\n in GBK
  const text = verify.decodeVerifyOutput(Buffer.concat([Buffer.from('进度 50%\r进度 100%\r', 'utf8'), gbk]), { codePage: 936 })
  assert.equal(text, '进度 50%\r进度 100%\r完成\n')
})

test('L06: a code page outside the table is read as lenient UTF-8, not GBK', { skip: !win && 'per-line fallback decoding is Windows only' }, () => {
  assert.equal(verify.codePageLabel?.(850), 'utf-8')
  assert.equal(verify.codePageLabel?.(437), 'utf-8')
  assert.equal(verify.codePageLabel?.(1254), 'windows-1254')
  assert.equal(verify.codePageLabel?.(936), 'gbk')
  // A UTF-8 line with one broken byte under code page 850: the Chinese stays readable.
  const line = Buffer.concat([Buffer.from('测试通过 ', 'utf8'), Buffer.from([0xff]), Buffer.from('\n')])
  assert.match(verify.decodeVerifyOutput(line, { codePage: 850 }), /^测试通过 /)
})
