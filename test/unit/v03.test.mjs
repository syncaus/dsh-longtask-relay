// V03 (review of 1.15.0): where verify commands run — a missing taskkill, services a command leaves, rare output
// encodings (L06, L08, L09), credentials and approvals (M27).
import { gitWorld, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

/** A script that prints which of the given environment names it sees (never their values). */
function envProbe(names) {
  const dir = mkdtempSync(join(tmpdir(), 'v03-env-'))
  writeFileSync(join(dir, 'probe.cjs'), `console.log('SEEN ' + JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(n => [n, process.env[n] !== undefined]))))\n`)
  return dir
}
const seenIn = run => JSON.parse(/SEEN (\{.*\})/.exec(run.outputTail)?.[1] ?? 'null')
const CREDENTIALS = { RELAY_TEST_API_KEY: 'k', relay_test_token: 't', RELAY_TEST_PASSWORD: 'p', RELAY_TEST_SECRET_X: 's', DSH_TEST_FACT: 'd' }

async function withEnv(values, fn) {
  const before = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  Object.assign(process.env, values)
  try { return await fn() } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('M27: a verify command does not see the host\'s credentials or DSH_* names; RELAY_BASE and PATH reach it', async () => {
  const names = [...Object.keys(CREDENTIALS), 'RELAY_BASE', 'PATH']
  const dir = envProbe(names)
  await withEnv(CREDENTIALS, async () => {
    const runs = [['Node spawn', await verify.runVerifyCommand(`node probe.cjs`, { cwd: dir, timeoutMs: 30_000, env: { RELAY_BASE: 'abc123' } })]]
    if (host.subprocess !== undefined) {
      runs.push(['host subprocess', await verify.runVerifyCommand(win ? '& node probe.cjs' : 'node probe.cjs', { cwd: dir, timeoutMs: 30_000, env: { RELAY_BASE: 'abc123' }, subprocess: host.subprocess, ...(win ? { shellArgv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'] } : {}) })])
    }
    for (const [how, run] of runs) {
      const seen = seenIn(run)
      assert.ok(seen !== null, `${how}: ${run.outputTail}`)
      for (const name of Object.keys(CREDENTIALS)) assert.equal(seen[name], false, `${how}: ${name} is not handed to the command`)
      assert.equal(seen.RELAY_BASE, true, `${how}: RELAY_BASE is passed explicitly`)
      assert.equal(seen.PATH, true, `${how}: PATH stays`)
    }
  })
})

test('M27: a name verifyPassEnv lists is handed on by the engine; the others stay out', async () => {
  const world = gitWorld({ config: { verifyPassEnv: ['RELAY_TEST_PASS_TOKEN'] } })
  const dir = envProbe(['RELAY_TEST_PASS_TOKEN', 'RELAY_TEST_API_KEY', 'RELAY_BASE'])
  await withEnv({ RELAY_TEST_PASS_TOKEN: 'x', RELAY_TEST_API_KEY: 'k' }, async () => {
    const run = await world.engine.runCommand('node probe.cjs', { cwd: dir, timeoutMs: 30_000, env: { RELAY_BASE: 'abc' }, chain: world.local.readChain(world.chainId) })
    assert.deepEqual(seenIn(run), { RELAY_TEST_PASS_TOKEN: true, RELAY_TEST_API_KEY: false, RELAY_BASE: true }, run.outputTail)
  })
  const { resolveConfig } = await import(new URL('../../lib/config.js', import.meta.url).href)
  assert.throws(() => resolveConfig({ verifyPassEnv: ['NOT A NAME'] }), /verifyPassEnv/)
})

test('M27: the approval card lists the files the approval seals; an imported file is not one of them; the sealed script changed asks again', async () => {
  const world = gitWorld({
    files: { 'scripts/check.mjs': "import './lib.mjs'\nprocess.exit(0)\n", 'scripts/lib.mjs': 'export const ok = 1\n', 'package.json': '{"scripts":{"test":"node scripts/check.mjs"}}\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: 'node scripts/check.mjs', files: ['src'] }, { id: 'F2', title: 'two', verify: 'npm test', files: ['src'] }] },
    config: { requireCommandApproval: true },
  })
  world.approveAll()
  await world.engine.verifyIdle(world.chainId)
  const entry = command => world.engine.commandsOf(world.chainId, world.local.readFeatures(world.chainId)).commands.find(item => item.command === command)
  assert.deepEqual(entry('node scripts/check.mjs').sealedFiles, ['scripts/check.mjs'])
  assert.deepEqual(entry('npm test').sealedFiles, ['package.json'])
  write(world.cwd, 'scripts/lib.mjs', 'export const ok = 2\n')
  assert.equal(entry('node scripts/check.mjs').approved, true, 'a change to a file the approval does not seal keeps it, as the card says')
  write(world.cwd, 'scripts/check.mjs', "import './lib.mjs'\nprocess.exit(1)\n")
  const changed = entry('node scripts/check.mjs')
  assert.equal(changed.approved, false, 'the script written on the command line changed: asked again')
  assert.deepEqual(changed.changedScripts, ['scripts/check.mjs'])
  assert.match(world.engine.unapprovedNow(world.local.readChain(world.chainId), 'node scripts/check.mjs') ?? '', /changed after it was approved/)
})

test('M27: with verifySandbox on, the command runs through the host\'s shell under the chain head\'s sandbox policy', async () => {
  const world = gitWorld({ config: { verifySandbox: true } })
  const seen = []
  world.services.sandboxPolicy = { resolve: ({ session } = {}) => ({ mode: 'workspace-write', workspaceRoot: session?.header.cwd ?? '/nowhere', ...(session ? { sessionId: session.id } : {}) }) }
  world.services.shell = {
    program: { dialect: 'pwsh' },
    resolve: request => ({ ...request }),
    async execute(spec) {
      seen.push(spec)
      return { kill() {}, result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: 'ran sandboxed', truncated: false }, stderr: { text: '', truncated: false } }) }
    },
  }
  const chain = world.local.readChain(world.chainId)
  const run = await world.engine.runCommand('node check.js', { cwd: world.cwd, timeoutMs: 30_000, env: { RELAY_BASE: 'abc' }, chain })
  assert.equal(seen.length, 1, 'the host shell ran it')
  assert.equal(seen[0].sandboxPolicy.sessionId, 'session-old', 'the head session\'s policy')
  assert.equal(seen[0].sandboxPolicy.mode, 'workspace-write')
  assert.ok(seen[0].sandboxPolicy.additionalWritableRoots.includes(world.cwd), 'the run\'s directory is writable')
  assert.equal(seen[0].env.RELAY_BASE, 'abc')
  assert.equal(seen[0].workdir, world.cwd)
  assert.equal(run.exitCode, 0)
  assert.match(run.outputTail, /ran sandboxed/)
  assert.equal(run.shell, 'host-pwsh')
  delete world.services.shell
  const refused = await world.engine.runCommand('node check.js', { cwd: world.cwd, timeoutMs: 30_000, env: {}, chain })
  assert.equal(refused.exitCode, null, 'no shell to sandbox it: not run outside the sandbox instead')
  assert.match(refused.outputTail, /not run: verifySandbox is on/)
})
