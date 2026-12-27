// F15: contract fixes around push-state (unknown, never cached as a fact) and the Feishu connection / receipts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { askPush, createPushStates, pushLine } from '../../lib/push-state.js'

const UNKNOWN = { branch: null, upstream: null, ahead: null, behind: null, unknown: true }

function raw(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)) }
async function waitFor(predicate, what = 'condition') {
  for (let i = 0; i < 400; i += 1) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function repositoryWithUpstream(base) {
  const remote = join(base, 'remote.git').replaceAll('\\', '/')
  raw(base, 'init', '--bare', '-q', remote)
  const work = join(base, 'work')
  raw(base, 'init', '-q', '-b', 'main', work)
  raw(work, 'config', 'user.name', 't')
  raw(work, 'config', 'user.email', 't@t')
  raw(work, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(work, 'a.txt'), 'one\n')
  raw(work, 'add', 'a.txt')
  raw(work, 'commit', '-q', '-m', 'one')
  raw(work, 'remote', 'add', 'origin', remote)
  raw(work, 'push', '-q', '-u', 'origin', 'main')
  return { remote, work }
}

test('F15 push-state 有 upstream 时 ahead/behind 正确；无 upstream、detached 与仓库外仍是确定状态', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-push-'))
  const { remote, work } = repositoryWithUpstream(base)

  const clean = await askPush(work)
  assert.deepEqual(clean, { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 })
  assert.equal(clean.unknown, undefined)
  assert.match(pushLine(clean), /^branch main: nothing left to push to origin\/main \(as of the last fetch\)$/)

  writeFileSync(join(work, 'a.txt'), 'two\n')
  raw(work, 'add', 'a.txt')
  raw(work, 'commit', '-q', '-m', 'two')
  const ahead = await askPush(work)
  assert.deepEqual(ahead, { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0 })
  assert.match(pushLine(ahead), /^branch main: 1 commit\(s\) not pushed to origin\/main \(as of the last fetch\)$/)

  // Another clone pushes a commit; after a fetch the workspace is one ahead and one behind.
  const other = join(base, 'other')
  raw(base, 'clone', '-q', '-b', 'main', remote, other)
  raw(other, 'config', 'user.name', 't')
  raw(other, 'config', 'user.email', 't@t')
  raw(other, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(other, 'b.txt'), 'remote\n')
  raw(other, 'add', 'b.txt')
  raw(other, 'commit', '-q', '-m', 'remote work')
  raw(other, 'push', '-q', 'origin', 'main')
  raw(work, 'fetch', '-q', 'origin')
  const both = await askPush(work)
  assert.deepEqual(both, { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 1 })
  assert.match(pushLine(both), /^branch main: 1 commit\(s\) not pushed to origin\/main, 1 behind \(as of the last fetch\)$/)

  // A branch that genuinely has no upstream still reports that fact.
  raw(work, 'checkout', '-q', '-b', 'solo')
  const solo = await askPush(work)
  assert.deepEqual(solo, { branch: 'solo', upstream: null, ahead: 0, behind: 0 })
  assert.equal(pushLine(solo), 'branch solo has no upstream: none of its commits are pushed')

  raw(work, 'checkout', '-q', '--detach', 'HEAD')
  const detached = await askPush(work)
  assert.deepEqual(detached, { branch: null, upstream: null, ahead: 0, behind: 0 })
  assert.equal(pushLine(detached), 'detached HEAD: these commits are on no branch and cannot be pushed as they are')

  const outside = mkdtempSync(join(tmpdir(), 'relay-f15-outside-'))
  assert.equal(await askPush(outside), null, 'outside a repository there is nothing to report')
  assert.equal(pushLine(null), null)
})

test('F15 push-state 查询失败/超时返回 unknown：不当成 0，不输出 nothing left/has no upstream，残留 stdout 也不误判', async () => {
  // A repository git cannot parse: the query fails for real, and it is not "outside a repository".
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-fail-'))
  const broken = join(base, 'broken')
  raw(base, 'init', '-q', '-b', 'main', broken)
  writeFileSync(join(broken, '.git', 'config'), '[broken\n')
  const failed = await askPush(broken)
  assert.deepEqual(failed, UNKNOWN)
  assert.equal(pushLine(failed), null)
  assert.doesNotMatch(String(pushLine(failed)), /nothing left to push|has no upstream/)

  // A missing / failing working directory is unknown, not "outside a repository".
  assert.deepEqual(await askPush(join(base, 'no-such-directory')), UNKNOWN)

  // Timeout: git never answers; the query is abandoned, the child is killed, and the state is unknown.
  const killed = []
  const timedOut = await askPush(broken, { timeoutMs: 40, start: () => ({ kill: () => killed.push(true) }) })
  assert.deepEqual(timedOut, UNKNOWN)
  assert.deepEqual(killed, [true], 'the timed out git process is killed')
  assert.equal(pushLine(timedOut), null)

  // Per-query failures: the upstream lookup fails with an unrelated error, or rev-list fails / prints garbage.
  const call = (steps) => {
    let index = 0
    return (_args, _options, callback) => {
      const step = steps[index]
      index += 1
      step(callback)
    }
  }
  const gitError = (code, stderr) => Object.assign(new Error(`git exited ${code}`), { code })
  const upstreamFails = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(gitError(128, 'fatal: unable to read something\n'), '', 'fatal: unable to read something\n'),
    ]),
  })
  assert.deepEqual(upstreamFails, UNKNOWN)
  const countsFail = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(null, 'origin/main\n', ''),
      cb => cb(gitError(1, 'fatal: bad object\n'), '', 'fatal: bad object\n'),
    ]),
  })
  assert.deepEqual(countsFail, UNKNOWN)
  const countsGarbage = await askPush(broken, {
    start: call([
      cb => cb(null, 'main\n', ''),
      cb => cb(null, 'origin/main\n', ''),
      cb => cb(null, 'not-a-count\n', ''),
    ]),
  })
  assert.deepEqual(countsGarbage, UNKNOWN)
  // A timed out query that still printed something before dying is unknown as well.
  const partial = await askPush(broken, {
    start: call([cb => cb(Object.assign(new Error('timed out'), { code: null, killed: true }), 'main', '')]),
  })
  assert.deepEqual(partial, UNKNOWN)
})

test('F15 push-state createPushStates 不缓存失败或 unknown：下次 of() 立即重试，成功后按 60 秒缓存', async () => {
  const answers = []
  const ask = () => new Promise((resolve, reject) => answers.push({ resolve, reject }))
  let clock = 10_000
  const states = createPushStates({ ask, now: () => clock })
  const cwd = '/virtual/workspace'

  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 1)
  // While the first query is pending a second look does not start another one.
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 1)
  // An explicit unknown answer is a failed query: not kept for a minute.
  answers[0].resolve({ ...UNKNOWN })
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 2, 'unknown must not be cached for KEEP_MS')
  // A rejected query is just as unknown and retried immediately too.
  answers[1].reject(new Error('git failed'))
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 3)

  // A real answer is kept: for 60 seconds the cached value is served without asking git again.
  const good = { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 }
  answers[2].resolve(good)
  await flush()
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 3)
  clock += 59_000
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 3)

  // After the minute it asks again, serving the old answer while the new query is pending.
  clock += 2_000
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 4)
  assert.deepEqual(states.of(cwd), good)
  assert.equal(answers.length, 4, 'one query in flight at a time')
  answers[3].resolve({ branch: 'main', upstream: 'origin/main', ahead: 3, behind: 1 })
  await flush()
  assert.equal(states.of(cwd).ahead, 3)
  assert.equal(answers.length, 4)

  // A failed refresh drops the stale answer instead of presenting it as current, and the next look retries.
  clock += 61_000
  states.of(cwd)
  assert.equal(answers.length, 5)
  answers[4].resolve({ ...UNKNOWN })
  await flush()
  assert.equal(states.of(cwd), null)
  assert.equal(answers.length, 6)
  answers[5].resolve(good)
  await flush()
  assert.deepEqual(states.of(cwd), good)
})

test('F15 push-state createPushStates 接真实 git：损坏仓库查询失败不留缓存，修好后下次 of() 立即重试成功', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-f15-live-'))
  const { work } = repositoryWithUpstream(base)
  const configFile = join(work, '.git', 'config')
  const goodConfig = readFileSync(configFile, 'utf8')
  writeFileSync(configFile, `${goodConfig}\n[broken\n`)
  let calls = 0
  let settled = 0
  const states = createPushStates({
    ask: (cwd) => {
      calls += 1
      return askPush(cwd).finally(() => { settled += 1 })
    },
  })
  assert.equal(states.of(work), null)
  await waitFor(() => settled === 1, 'the first (failing) query')
  assert.equal(calls, 1)
  writeFileSync(configFile, goodConfig)
  assert.equal(states.of(work), null, 'the failed query has no state to return yet; it starts a retry')
  assert.equal(calls, 2, 'the failed query was not cached for the minute')
  await waitFor(() => states.of(work) !== null, 'the retried query to answer')
  assert.equal(calls, 2)
  assert.equal(states.of(work).branch, 'main')
  assert.equal(states.of(work).upstream, 'origin/main')
  assert.equal(states.of(work).ahead, 0)
  assert.equal(states.of(work).behind, 0)
  assert.equal(calls, 2, 'the good answer is cached')
})
