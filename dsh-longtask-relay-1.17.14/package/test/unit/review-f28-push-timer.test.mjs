// F28: push-state run() arms its timeout only while the query is still unsettled; a synchronous start callback (the
// test seam) leaves no pending timer to keep the process alive or to kill a child that already ended.
import assert from 'node:assert/strict'
import test from 'node:test'
import { askPush } from '../../lib/push-state.js'

test('F28 a synchronously answered git query schedules no timeout timer and returns the parsed state', async () => {
  const original = globalThis.setTimeout
  const armed = []
  globalThis.setTimeout = (fn, ms, ...args) => { const id = original(fn, ms, ...args); armed.push({ id, ms }); return id }
  try {
    let kills = 0
    const answers = { 'rev-parse --abbrev-ref HEAD': 'main\n', 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'origin/main\n', 'rev-list --left-right --count @{upstream}...HEAD': '0\t2\n' }
    const state = await askPush('D:/not-a-real-repo', {
      timeoutMs: 12345,
      start: (args, _opts, cb) => {
        cb(null, answers[args.join(' ')] ?? '', '')
        return { kill() { kills += 1 } }
      },
    })
    assert.deepEqual(state, { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0 })
    assert.deepEqual(armed.filter(item => item.ms === 12345), [], 'no timeout timer was armed for an already finished query')
    assert.equal(kills, 0)
  } finally {
    globalThis.setTimeout = original
  }
})

test('F28 an unanswered git query still arms the timeout, kills the child and answers unknown', async () => {
  let kills = 0
  const started = Date.now()
  const state = await askPush('D:/not-a-real-repo', {
    timeoutMs: 40,
    start: () => ({ kill() { kills += 1 } }),
  })
  assert.equal(state.unknown, true)
  assert.equal(kills, 1, 'the hung child was killed')
  assert.ok(Date.now() - started < 2000, 'the timeout answered promptly')
})
