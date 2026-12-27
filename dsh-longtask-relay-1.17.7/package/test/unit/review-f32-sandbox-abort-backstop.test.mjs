// F32: aborting a sandboxed verify command while the host's shell.execute is still starting, then having the backstop
// finish the run first, records stopped:true (no verdict) instead of a plain failure.
import assert from 'node:assert/strict'
import test from 'node:test'
import { runVerifyCommand } from '../../lib/verify.js'

const until = async (what, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!what() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  return what()
}

test('F32 sandbox startup abort + backstop before execute resolves returns stopped:true exitCode:null', async () => {
  let resolveStarted
  const started = new Promise(resolve => { resolveStarted = resolve })
  let resolved = 0
  const never = new Promise(resolve => { resolved = resolve })
  let killed = 0
  const sandbox = {
    policy: { additionalWritableRoots: [] },
    shell: {
      program: { dialect: 'bash' },
      resolve: request => request,
      execute: async () => {
        resolveStarted()
        await never
        return { kill() { killed += 1 }, result: async () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) }
      },
    },
  }
  const controller = new AbortController()
  const originalSetTimeout = globalThis.setTimeout
  let backstop = null
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 10_050 && backstop === null) { backstop = fn; return { unref() {} } }
    return originalSetTimeout(fn, ms, ...args)
  }
  try {
    const pending = runVerifyCommand('echo hi', { cwd: process.cwd(), timeoutMs: 50, sandbox, signal: controller.signal })
    assert.equal(await until(() => backstop !== null), true, 'the backstop is armed')
    await started
    assert.ok(backstop !== null)
    controller.abort()
    backstop()
    const run = await pending
    assert.equal(run.stopped, true, 'the aborted run is marked stopped')
    assert.equal(run.exitCode, null, 'no exit code is reported for a stopped run')
    assert.equal(run.timedOut, false, 'it is not reported as a timeout')
    assert.match(run.outputTail, /stopped before it finished/)
    resolved(undefined)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(killed, 1, 'the execution that resolved after the run was stopped is killed at once')
  } finally {
    globalThis.setTimeout = originalSetTimeout
    resolved(undefined)
  }
})
