// F12: notification command injection coverage (cmd substring/replacement syntax) and process-tree cleanup on timeout.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createNotifier, noticeCommandWarning } from '../../lib/notify.js'

const notice = { key: 'k', kind: 'blocker', chainId: 'chain-x', title: 't', text: 'x & echo hi> injected.txt' }

/** A child process stand-in: records kill signals and lets the test emit events (including late ones). */
function fakeChild(pid) {
  const handlers = new Map()
  const kills = []
  const child = {
    pid,
    kills,
    on(name, fn) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn])
      return child
    },
    emit(name, ...args) {
      for (const fn of [...(handlers.get(name) ?? [])]) fn(...args)
    },
    kill(signal) {
      kills.push(signal)
      return true
    },
  }
  return child
}

test('F12 noticeCommandWarning 覆盖 cmd 子串/替换写法，正常脚本调用仍被允许', () => {
  for (const command of [
    'msg * "%RELAY_NOTICE_TEXT:~0,120%"',
    'msg * "%RELAY_NOTICE_TEXT:a=b%"',
    'powershell -Command "Write-Output %RELAY_NOTICE_JSON:~0,50%"',
    'msg * %RELAY_NOTICE_TEXT%',
    'msg * %relay_notice_text:~0,5%',
  ]) {
    const warning = noticeCommandWarning(command)
    assert.ok(warning, `no warning for ${command}`)
    assert.match(warning, /脚本里读/)
  }
  assert.match(noticeCommandWarning('msg * "%RELAY_NOTICE_TEXT:~0,120%"'), /%RELAY_NOTICE_TEXT:~0,120%/)
  assert.match(noticeCommandWarning('msg * "%RELAY_NOTICE_TEXT:a=b%"'), /%RELAY_NOTICE_TEXT:a=b%/)
  for (const command of ['pwsh -File D:\\notify.ps1', 'node notify.mjs', 'pwsh -File scripts\\send.ps1 -Verbose', '']) {
    assert.equal(noticeCommandWarning(command), null, `false alarm for ${command}`)
  }
})

test('F12 Windows deliver 对子串/替换写法不执行并告警，正常脚本照常执行且正文只走环境变量', async () => {
  const spawned = []
  const warnings = []
  let command = 'msg * "%RELAY_NOTICE_TEXT:~0,120%"'
  const spawnImpl = (line, options) => {
    const child = fakeChild(123)
    spawned.push({ line, options })
    setImmediate(() => child.emit('exit', 0))
    return child
  }
  const notifier = createNotifier({ config: () => ({ notifyCommand: command }), warn: text => warnings.push(text), spawnImpl, platform: 'win32' })
  assert.equal(await notifier.deliver({ ...notice, key: 'unsafe-1' }), 'failed')
  command = 'msg * "%RELAY_NOTICE_TEXT:a=b%"'
  assert.equal(await notifier.deliver({ ...notice, key: 'unsafe-2' }), 'failed')
  assert.equal(spawned.length, 0, 'unsafe command lines are never spawned')
  assert.ok(warnings.some(line => /not run/.test(line) && /%RELAY_NOTICE_TEXT:~0,120%/.test(line)), warnings.join('\n'))
  assert.ok(warnings.some(line => /not run/.test(line) && /%RELAY_NOTICE_TEXT:a=b%/.test(line)), warnings.join('\n'))

  command = 'pwsh -File D:\\notify.ps1'
  assert.equal(await notifier.deliver({ ...notice, key: 'ok-1' }), 'sent')
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].options.shell, true)
  assert.equal(spawned[0].options.detached, false)
  assert.equal(spawned[0].options.env.RELAY_NOTICE_TEXT, notice.text)

  command = 'node notify.mjs'
  assert.equal(await notifier.notify({ ...notice, key: 'ok-2' }), true)
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].line, 'node notify.mjs')
})

test('F12 非 Windows 超时先 SIGTERM 整个进程组再 SIGKILL：领队先退出也不取消 SIGKILL，也不记为送达', async () => {
  const signals = []
  const warnings = []
  const spawned = []
  const spawnImpl = (command, options) => {
    const child = fakeChild(4242)
    spawned.push({ command, options, child })
    return child
  }
  const notifier = createNotifier({
    config: () => ({ notifyCommand: 'sleep 60' }),
    warn: text => warnings.push(text),
    spawnImpl,
    platform: 'linux',
    commandTimeoutMs: 30,
    killGraceMs: 25,
    killImpl: (pid, signal) => {
      signals.push([pid, signal])
      // The shell leader goes at once on SIGTERM (even with exit code 0) while a descendant that ignores SIGTERM lives on.
      if (signal === 'SIGTERM') setImmediate(() => spawned[0].child.emit('exit', 0))
    },
  })
  const started = Date.now()
  const outcome = await notifier.deliver({ ...notice, key: 'hang' })
  const elapsed = Date.now() - started
  assert.equal(outcome, 'failed')
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].options.detached, true, 'the shell must lead its own process group')
  assert.equal(spawned[0].options.shell, true)
  assert.deepEqual(signals, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']], 'the leader exiting does not cancel the SIGKILL to the group')
  assert.ok(elapsed >= 50, `resolved before SIGKILL: ${elapsed} ms`)
  assert.ok(elapsed < 1500, `resolved too late: ${elapsed} ms`)
  assert.ok(warnings.some(line => /stopped after/.test(line)), warnings.join('\n'))
  // A late exit after the timeout cleanup must not change the outcome or warn again.
  const warned = warnings.length
  spawned[0].child.emit('exit', 0)
  assert.equal(warnings.length, warned)
  spawned[0].child.emit('exit', null, 'SIGKILL')
  assert.equal(warnings.length, warned)
})

test('F12 进程组信号失败时退回结束命令自身，仍按 SIGTERM→SIGKILL 并在兜底释放', async () => {
  const warnings = []
  let child
  const notifier = createNotifier({
    config: () => ({ notifyCommand: 'sleep 60' }),
    warn: text => warnings.push(text),
    spawnImpl: () => (child = fakeChild(88)),
    platform: 'darwin',
    commandTimeoutMs: 20,
    killGraceMs: 20,
    killImpl: () => { throw new Error('ESRCH') },
  })
  const started = Date.now()
  assert.equal(await notifier.deliver({ ...notice, key: 'fallback-child' }), 'failed')
  assert.ok(Date.now() - started < 1500)
  assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL'])
  assert.ok(warnings.some(line => /stopped after/.test(line)))
})

test('F12 Windows endTrees 失败或 exit 永不到达时也有兜底计时器释放投递', async () => {
  const ended = []
  const warnings = []
  let child
  const notifier = createNotifier({
    config: () => ({ notifyCommand: 'node notify.mjs' }),
    warn: text => warnings.push(text),
    spawnImpl: () => (child = fakeChild(777)),
    platform: 'win32',
    commandTimeoutMs: 25,
    killGraceMs: 30,
    endTreesImpl: (pids) => {
      ended.push(pids)
      throw new Error('taskkill ENOENT')
    },
  })
  const started = Date.now()
  assert.equal(await notifier.deliver({ ...notice, key: 'win-fail' }), 'failed')
  assert.ok(Date.now() - started < 1500, 'a failing taskkill must not hold the delivery')
  assert.deepEqual(ended, [[777]])
  assert.ok(child.kills.includes('SIGKILL'))
  assert.ok(warnings.some(line => /tree could not be ended/.test(line)), warnings.join('\n'))
  assert.ok(warnings.some(line => /stopped after/.test(line)), warnings.join('\n'))

  const warnings2 = []
  const notifier2 = createNotifier({
    config: () => ({ notifyCommand: 'node notify.mjs' }),
    warn: text => warnings2.push(text),
    spawnImpl: () => fakeChild(778),
    platform: 'win32',
    commandTimeoutMs: 25,
    killGraceMs: 30,
    endTreesImpl: (pids) => { ended.push(pids) },
  })
  assert.equal(await notifier2.deliver({ ...notice, key: 'win-no-exit' }), 'failed')
  assert.deepEqual(ended.at(-1), [778])
  assert.ok(warnings2.some(line => /stopped after/.test(line)), warnings2.join('\n'))
})

test('F12 Windows endTrees 的异步失败（failed 回调或 Promise 拒绝）也告警并强杀 shell 兜底', async () => {
  for (const mode of ['callback', 'reject']) {
    const warnings = []
    let child
    const notifier = createNotifier({
      config: () => ({ notifyCommand: 'node notify.mjs' }),
      warn: text => warnings.push(text),
      spawnImpl: () => (child = fakeChild(mode === 'callback' ? 779 : 780)),
      platform: 'win32',
      commandTimeoutMs: 20,
      killGraceMs: 250,
      endTreesImpl: (pids, { failed } = {}) => {
        if (mode === 'callback') return new Promise(resolve => setTimeout(() => { failed?.(new Error('taskkill access denied')); resolve() }, 10))
        return Promise.reject(new Error('taskkill async rejected'))
      },
    })
    assert.equal(await notifier.deliver({ ...notice, key: `win-async-${mode}` }), 'failed')
    assert.ok(child.kills.includes('SIGKILL'), `${mode}: the shell is force-killed when the tree cleanup fails asynchronously`)
    assert.ok(warnings.some(line => /tree could not be ended/.test(line) && /taskkill/.test(line)), `${mode}: ${warnings.join('\n')}`)
    assert.ok(warnings.some(line => /stopped after/.test(line)), `${mode}: delivery is released`)
  }
})

test('F12 notify() 只在真正送达时为 true，失败/超时为 false', async () => {
  let exitCode = 1
  let pid = 10
  const notifier = createNotifier({
    config: () => ({ notifyCommand: 'node notify.mjs' }),
    warn: () => {},
    platform: 'linux',
    spawnImpl: () => {
      const child = fakeChild(pid++)
      setImmediate(() => child.emit('exit', exitCode))
      return child
    },
  })
  assert.equal(await notifier.notify({ ...notice, key: 'failed' }), false)
  exitCode = 0
  assert.equal(await notifier.notify({ ...notice, key: 'sent' }), true)
})

// The real process-group test only applies where the non-Windows branch runs; on Windows the branch is covered above
// with an injected process stand-in and kill seam.
if (process.platform !== 'win32') {
  test('F12 非 Windows 真进程：领队 shell 先退、子孙忽略 SIGTERM 时仍被 SIGKILL，deliver 不挂起也不遗留进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-f12-'))
    const script = join(dir, 'ignore-term.mjs')
    const pidFile = join(dir, 'child.pid')
    writeFileSync(script, [
      "import { writeFileSync } from 'node:fs'",
      'writeFileSync(process.argv[2], String(process.pid))',
      "process.on('SIGTERM', () => {})",
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const warnings = []
    const notifier = createNotifier({
      // The shell backgrounds node and waits: on SIGTERM the shell (the group leader) exits while node lives on.
      config: () => ({ notifyCommand: `node "${script}" "${pidFile}" & wait` }),
      warn: text => warnings.push(text),
      platform: process.platform,
      commandTimeoutMs: 800,
      killGraceMs: 300,
    })
    const started = Date.now()
    let pid
    try {
      const outcome = await notifier.deliver({ ...notice, key: 'real-leader-exits' })
      const elapsed = Date.now() - started
      assert.equal(outcome, 'failed')
      assert.ok(existsSync(pidFile), 'the descendant did not start')
      pid = Number(readFileSync(pidFile, 'utf8'))
      assert.ok(Number.isInteger(pid) && pid > 0)
      assert.ok(elapsed >= 1000, `resolved before the SIGKILL grace: ${elapsed} ms`)
      assert.ok(elapsed < 6000, `deliver hung: ${elapsed} ms`)
      assert.ok(warnings.some(line => /stopped after/.test(line)), warnings.join('\n'))
      let alive = true
      for (let i = 0; i < 100 && alive; i += 1) {
        try {
          process.kill(pid, 0)
          await new Promise(resolve => setTimeout(resolve, 20))
        } catch {
          alive = false
        }
      }
      assert.equal(alive, false, 'the descendant that ignored SIGTERM is still running after the timeout')
      pid = undefined
    } finally {
      if (pid !== undefined) try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  })
}
