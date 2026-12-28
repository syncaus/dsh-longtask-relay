// F04: ignored fingerprints are computed with fs/promises (a huge ignored tree no longer blocks the host event loop),
// the async fingerprints equal the sync ones, the finish/review paths use the async variants, and runs of a temporary
// final-run copy no longer take entries of the main verify result cache.
import { git, gitWorld as baseWorld, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const {
  codeFingerprint, codeFingerprintAsync, completeContentFingerprint, completeContentFingerprintAsync,
  completeContentMap, completeContentMapAsync, contentFingerprint, contentMark, contentMarkAsync, fingerprintOf, isIgnoredMark,
  movedSince, movedSinceAsync, reviewedAt, reviewedAtAsync, scopedFingerprint, scopedFingerprintAsync,
} = await lib('verify.js')
const { MachineGate } = await lib('machine.js')
const { gitCounts } = await lib('git.js')

const sorted = map => map == null ? null : [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
async function until(predicate, what, ms = 15000) {
  const at = Date.now()
  while (Date.now() - at < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${what}`)
}

// First in this file, before any engine world exists: the engine's background timers write metadata through sync fs and
// would mix unrelated calls into the spies. Here only the fingerprint functions run, over a plain git repository.
test('F04: the async ignored fingerprint path uses fs/promises only and never calls readdirSync/lstatSync/statSync', async () => {
  const root = tmp('relay-f04-spy-')
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'src/a.js', 'one\n')
  write(root, '.gitignore', '.relay/\ngenerated/\n.env\n')
  git(root, 'add', '.gitignore', 'src/a.js')
  git(root, 'commit', '-q', '-m', 'init')
  const cwd = root
  const truth = join(root, '.relay')
  const put = (path, text) => { const file = join(root, path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text) }
  put('.env', 'A=1\n')
  for (let d = 0; d < 6; d += 1) put(`generated/d${d}/f.js`, `${d}\n`)
  const syncPrint = completeContentFingerprint(cwd, truth)
  // The sync reference values are taken before the spies: gitSync's security guard reads repository config with
  // statSync too, so calling a sync reference after an async assertion would count the control's calls as async ones.
  const syncCode = codeFingerprint(cwd, truth)
  const syncScoped = scopedFingerprint(cwd, ['src'])
  // Spy on the synchronous fs functions verify.js imported (ESM named exports of a builtin reflect the CJS object after
  // syncBuiltinESMExports). The async fingerprint must not call any of them while it walks the ignored tree and stats it.
  const fs = (await import('node:fs')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const names = ['readdirSync', 'lstatSync', 'statSync']
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]))
  const counts = Object.fromEntries(names.map(name => [name, 0]))
  for (const name of names) fs[name] = function spied(...args) { counts[name] += 1; return originals[name].apply(this, args) }
  syncBuiltinESMExports()
  try {
    assert.equal(await completeContentFingerprintAsync(cwd, truth), syncPrint)
    assert.deepEqual(counts, { readdirSync: 0, lstatSync: 0, statSync: 0 }, 'completeContentFingerprintAsync uses fs/promises for the ignored walk and stats')
    assert.equal(await codeFingerprintAsync(cwd, truth), syncCode)
    assert.deepEqual(counts, { readdirSync: 0, lstatSync: 0, statSync: 0 }, 'codeFingerprintAsync uses fs/promises')
    assert.equal(await scopedFingerprintAsync(cwd, ['src']), syncScoped)
    assert.deepEqual(counts, { readdirSync: 0, lstatSync: 0, statSync: 0 }, 'scopedFingerprintAsync uses fs/promises')
    // Control: the spies work and the sync versions do call the synchronous functions.
    assert.equal(completeContentFingerprint(cwd, truth), syncPrint)
    assert.ok(counts.readdirSync > 0 && counts.lstatSync > 0 && counts.statSync > 0, `the sync path was observed through the spies: ${JSON.stringify(counts)}`)
  } finally {
    for (const name of names) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
})

test('F04: completeContentMapAsync, completeContentFingerprintAsync, codeFingerprintAsync and scopedFingerprintAsync equal their sync versions and keep the ignored-file semantics', async () => {
  const world = baseWorld({
    files: {
      '.gitignore': '.relay/\n.env\ngenerated/\n.venv/\ndist/\nbuild/\nnode_modules/\nvendor/\ntarget/\n.gradle/\n.yarn/\n',
      'src/a.js': 'export const a = 1\n',
      'lib/b.js': 'export const b = 2\n',
    },
    config: { requireHumanAcceptedCoverage: false },
  })
  const truth = world.local.truthDir
  const put = (path, text) => { const file = join(world.root, path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text) }
  put('.env', 'TOKEN=one\n')
  put('generated/a.js', 'generated one\n')
  put('generated/nested/café file.txt', 'deep\n')
  // Ignored dependency/tool-cache trees that are skipped.
  for (const dir of ['.venv/lib', 'node_modules/pkg', 'vendor/src', 'target/debug', '.gradle/caches', '.yarn/unplugged']) put(`${dir}/x.js`, `${dir}\n`)
  // Ignored build-output trees stay walked (generated code there can be an input).
  for (const dir of ['dist/assets', 'build/out']) put(`${dir}/x.js`, `${dir}\n`)
  const src = join(world.root, 'src', 'untracked.js')
  writeFileSync(src, 'export const fresh = true\n')

  const both = async (label) => {
    const mapSync = completeContentMap(world.cwd, truth)
    const mapAsync = await completeContentMapAsync(world.cwd, truth)
    assert.notEqual(mapSync, null, label)
    assert.deepEqual(sorted(mapAsync), sorted(mapSync), `${label}: completeContentMapAsync returns the same map as completeContentMap`)
    const print = completeContentFingerprint(world.cwd, truth)
    assert.equal(await completeContentFingerprintAsync(world.cwd, truth), print, `${label}: completeContentFingerprintAsync equals the sync fingerprint`)
    assert.equal(await codeFingerprintAsync(world.cwd, truth), codeFingerprint(world.cwd, truth), `${label}: codeFingerprintAsync equals codeFingerprint`)
    assert.equal(await scopedFingerprintAsync(world.cwd, ['src']), scopedFingerprint(world.cwd, ['src']), `${label}: scopedFingerprintAsync equals scopedFingerprint`)
    return { map: mapAsync, print }
  }
  const first = await both('initial')
  // Ignored inputs (files under a directory that is not skipped) are in the complete map by metadata, not in contentMap.
  assert.equal(isIgnoredMark(first.map.get('.env')), true)
  assert.equal(isIgnoredMark(first.map.get('generated/a.js')), true)
  assert.equal(isIgnoredMark(first.map.get('generated/nested/café file.txt')), true)
  assert.equal(first.map.has('src/untracked.js'), true, 'untracked non-ignored files are tracked by content')
  assert.equal(isIgnoredMark(first.map.get('src/untracked.js')), false)
  // Skipped dependency/tool-cache trees are not part of the complete map; ignored build outputs are (generated inputs).
  for (const skipped of ['.venv/lib/x.js', 'node_modules/pkg/x.js', 'vendor/src/x.js', 'target/debug/x.js', '.gradle/caches/x.js', '.yarn/unplugged/x.js']) {
    assert.equal(first.map.has(skipped), false, `${skipped} is skipped`)
  }
  assert.equal(isIgnoredMark(first.map.get('dist/assets/x.js')), true, 'ignored build outputs count as inputs')
  assert.equal(isIgnoredMark(first.map.get('build/out/x.js')), true, 'ignored build outputs count as inputs')
  // Changing an ignored input moves both fingerprints and the async map equally; changing a skipped tree or a run output does not.
  put('.env', 'TOKEN=two\n')
  const envChanged = await both('ignored .env changed')
  assert.notEqual(envChanged.print, first.print, 'an ignored input moves the fingerprint')
  put('generated/a.js', 'generated two\n')
  const generatedChanged = await both('ignored generated file changed')
  assert.notEqual(generatedChanged.print, envChanged.print, 'ignored generated code moves the fingerprint')
  put('.venv/lib/x.js', 'changed dependency\n')
  put('.gradle/caches/x.js', 'changed tool cache\n')
  const skippedChanged = await both('skipped trees changed')
  assert.equal(skippedChanged.print, generatedChanged.print, 'skipped dependency/tool-cache trees do not move the fingerprint')
  put('dist/assets/x.js', 'changed build output\n')
  const distChanged = await both('ignored dist output changed')
  assert.notEqual(distChanged.print, skippedChanged.print, 'ignored generated code under dist still counts')
  writeFileSync(src, 'export const fresh = 2\n')
  const untrackedChanged = await both('untracked file changed')
  assert.notEqual(untrackedChanged.print, distChanged.print, 'an untracked source file moves the fingerprint')
  // The sync content fingerprint still does not include ignored files.
  assert.notEqual(contentFingerprint(world.cwd, truth), null)
})

test('F04: a large ignored directory does not block the event loop while completeContentFingerprintAsync runs, with the same fingerprint as sync', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\ngenerated/\n.venv/\n' },
    config: { requireHumanAcceptedCoverage: false },
  })
  const truth = world.local.truthDir
  // A big ignored source-like tree (not in the skip table, so the async walker really walks it): 40 folders x 60 files.
  const base = join(world.root, 'generated')
  for (let d = 0; d < 40; d += 1) {
    const folder = join(base, `d${d}`)
    mkdirSync(folder, { recursive: true })
    for (let f = 0; f < 60; f += 1) writeFileSync(join(folder, `f${f}.txt`), '')
  }
  // A skipped huge dependency tree too: never walked.
  for (let d = 0; d < 5; d += 1) {
    const folder = join(world.root, '.venv', `p${d}`)
    mkdirSync(folder, { recursive: true })
    for (let f = 0; f < 20; f += 1) writeFileSync(join(folder, `v${f}.js`), 'x\n')
  }
  // Sync baseline (blocking by nature of the sync API).
  const atSync = performance.now()
  const syncPrint = completeContentFingerprint(world.cwd, truth)
  const syncMs = performance.now() - atSync
  assert.equal(typeof syncPrint, 'string')
  // While the async version runs, a setImmediate loop records every turn of the event loop: a synchronous walk or
  // stat loop over this tree would hold the loop for its whole duration (one long gap between two turns, close to
  // the synchronous baseline measured above). The async version keeps the host responsive by yielding between
  // fs/promises operations, so its longest gap stays far below the synchronous traversal.
  const measure = async () => {
    let last = performance.now()
    let maxGap = 0
    let turns = 0
    let spinning = true
    const spin = () => {
      if (!spinning) return
      const now = performance.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
      turns += 1
      setImmediate(spin)
    }
    setImmediate(spin)
    const atAsync = performance.now()
    try {
      assert.equal(await completeContentFingerprintAsync(world.cwd, truth), syncPrint, 'the async fingerprint equals the sync one')
    } finally {
      spinning = false
    }
    return { maxGap, turns, asyncMs: performance.now() - atAsync }
  }
  // The best of three: a synchronous walk holds the loop every time, a busy machine only now and then.
  let best = await measure()
  for (let tries = 1; tries < 3 && !(best.maxGap < 120 && best.maxGap < syncMs); tries += 1) {
    const again = await measure()
    if (again.maxGap < best.maxGap) best = again
  }
  const { maxGap, turns, asyncMs } = best
  assert.ok(turns >= 5, `the event loop kept turning while the async fingerprint ran (turns ${turns}, ${Math.round(asyncMs)} ms)`)
  // Allow scheduler noise and batched I/O callbacks, but not a synchronous traversal of the tree: the longest gap
  // must stay well below the time the synchronous version holds the loop (reported for diagnosis).
  assert.ok(maxGap < 120 && maxGap < syncMs, `event loop stayed responsive: max gap ${Math.round(maxGap)} ms, sync baseline ${Math.round(syncMs)} ms, async total ${Math.round(asyncMs)} ms, turns ${turns}`)
})

test('F04: the engine work-content and review fingerprints use the async versions and agree with the sync ones', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n.env\n', 'src/a.js': 'one\n', 'README.md': 'readme\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs' }], verifyFull: 'node full.js' },
    config: { requireHumanAcceptedCoverage: false },
  })
  const chain = world.local.readChain(world.chainId)
  const store = world.local
  // workContent is now a pure function of a content map the caller read; the engine owns no synchronous workContent/workFingerprint.
  const contentSync = world.engine.workContent(chain, store, completeContentMap(world.cwd, store.truthDir))
  const contentAsync = await world.engine.workContentAsync(chain, store)
  assert.deepEqual(sorted(contentAsync.map), sorted(contentSync.map))
  assert.equal(typeof world.engine.workFingerprint, 'undefined', 'no synchronous workFingerprint remains on the engine')
  assert.equal(typeof world.engine.fullFailureStands, 'undefined', 'no synchronous fullFailureStands remains on the engine')
  const printAtStart = fingerprintOf(contentSync.map)
  assert.equal(await world.engine.workFingerprintAsync(chain, store), printAtStart, 'workFingerprintAsync equals the fingerprint of the work content (no rewrites recorded)')
  // The fullFailure quick-refusal check reads the async fingerprint: it stands while the code is the same, not once it changed.
  // F26: finishVerified stores the complete fingerprint and the execution environment digest.
  const completePrint = fingerprintOf(await completeContentMapAsync(world.cwd, store.truthDir))
  const environment = world.engine.verifyEnvironmentDigest(chain, ['node full.js'])
  world.engine.fullFailures.set(world.chainId, { command: 'node full.js', fingerprint: completePrint, environment, timeoutSeconds: world.engine.timeoutOf(chain), timedOut: true, at: Date.now() })
  const chainNow = world.local.readChain(world.chainId)
  const before = gitCounts.sync
  assert.equal((await world.engine.fullFailureStandsAsync(chainNow, store))?.command, 'node full.js', 'the remembered failure stands on the same code')
  assert.equal(gitCounts.sync, before, 'fullFailureStandsAsync reads the work fingerprint with gitAsync and fs/promises only')
  // An untracked change moves the async work fingerprint and the failure no longer stands.
  writeFileSync(join(world.root, 'src', 'new.js'), 'two\n')
  const afterChange = await world.engine.workFingerprintAsync(chainNow, store)
  assert.notEqual(afterChange, printAtStart, 'an untracked source file moves the async work fingerprint')
  assert.equal(await world.engine.fullFailureStandsAsync(chainNow, store), null)
})

test('F04: runs of a temporary final-run copy leave no verifyResultCache entry, while the workspace run is still cached', async () => {
  const shared = tmp('relay-f04-copies-')
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'check.mjs': '' },
    document: { features: [{ id: 'hold', title: 'hold', verify: 'node check.mjs hold' }, { id: 'pass', title: 'pass', verify: 'node check.mjs pass' }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, finishMinFreeGiB: 0, worktreeReserveGiB: 0, finishCopies: 2 },
    before: (root) => {
      writeFileSync(join(root, 'check.mjs'), [
        "import { existsSync, realpathSync, writeFileSync } from 'node:fs'",
        `const shared = ${JSON.stringify(shared.replaceAll('\\', '/'))}`,
        `const root = ${JSON.stringify(root.replaceAll('\\', '/'))}`,
        "const copy = realpathSync('.') !== realpathSync(root)",
        'const name = process.argv[2]',
        "writeFileSync(`${shared}/${name}-${copy ? 'copy' : 'workspace'}`, '')",
        "if (name === 'hold' && !copy) { const until = Date.now() + 40000; while (Date.now() < until && !existsSync(`${shared}/pass-copy`)) await new Promise(resolve => setTimeout(resolve, 50)) }",
        'process.exit(0)',
      ].join('\n'))
    },
  })
  world.engine.gate = new MachineGate({ machine: { cores: 4, memoryGb: 16 }, freeGb: () => 16, times: () => ({ total: 100, idle: 100 }), everyMs: 2 ** 30 })
  world.engine.copiesPath = join(tmp('relay-f04-copies-note-'), 'check-copies.json')
  world.engine.verifyResultCache.clear()
  const names = ['hold', 'pass']
  world.engine.fingerprints.set(world.chainId, names.map(id => ({ id, title: id })))
  world.local.patchFeatures(world.chainId, names.map(id => ({ id, passes: true, evidence: 'ran', coverage: 'full' })))
  const result = await world.engine.finishVerified({ agent: world.head, chainId: world.chainId, evidence: 'all done' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const copies = world.audit('verify.copies').at(-1)?.detail
  assert.equal(copies?.directories, 2, 'the final run used a copy')
  assert.equal(existsSync(join(shared, 'pass-copy')), true, 'the copy ran a command')
  assert.equal(existsSync(join(shared, 'hold-workspace')), true, 'the workspace ran its command')
  const cache = world.engine.verifyResultCache
  assert.ok(cache.size > 0, 'the workspace passes are cached')
  const workspaceKey = `${process.platform === 'win32' ? resolve(world.cwd).toLowerCase() : resolve(world.cwd)}\u0000`
  for (const key of cache.keys()) {
    assert.ok(key.startsWith(workspaceKey), `no temporary copy path holds a cache entry: ${key.slice(0, 200)}`)
  }
  assert.ok([...cache.keys()].some(key => key.includes('node check.mjs hold')), 'the workspace command stayed in the cache')
})

// ---- F04 rework: the sync fallbacks the feature review found are gone from every production path ----

const reviewConfig = {
  requireHumanAcceptedCoverage: false, pluginVerify: false, independentReview: true, featureReview: false,
  requireCommandApproval: false, requireHumanFinish: false, requireAcceptance: false,
}
/** A chain whose only feature passes, with pluginVerify off and the final review on (a review opens on finish). */
function reviewWorld() {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n.env\n', 'src/a.js': 'one\n', 'README.md': 'readme\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src'] }], verifyFull: 'node full.mjs' },
    config: reviewConfig,
  })
  world.engine.fingerprints.set(world.chainId, [{ id: 'F1', title: 'a' }])
  world.local.patchFeatures(world.chainId, [{ id: 'F1', passes: true, evidence: 'node check.mjs -> exit 0, 3/3 passed', coverage: 'full' }])
  return world
}
const ready = world => world.calls.filter(call => /relay_finish_ready/.test(call.text ?? '')).length

test('F04 rework: requestReview without precomputed content reads the workspace with workContentAsync (a Promise), never with sync git/fs', async () => {
  const world = reviewWorld()
  const store = world.local
  const chain = store.readChain(world.chainId)
  const before = gitCounts.sync
  // finish({reviewFirst:true}) without reviewContent used to fall back to the synchronous workContent.
  const pending = world.engine.finish({ agent: world.head, chainId: world.chainId, evidence: 'done', reviewFirst: true })
  assert.equal(typeof pending?.then, 'function', 'without known content the review opens asynchronously')
  const result = await pending
  assert.equal(gitCounts.sync, before, 'opening the review ran no synchronous git (workContentAsync: gitAsync + fs/promises)')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'reviewing')
  const review = store.readChain(world.chainId).review
  // The fingerprints written are the ones the async work content gives.
  const expectedRaw = completeContentMap(world.cwd, store.truthDir)
  const expected = world.engine.workContent(chain, store, expectedRaw)
  assert.equal(review.codeAt, fingerprintOf(expected.map), 'codeAt is the fingerprint of the async work content')
  assert.equal(review.sourceAt, world.engine.sourcePrint(expected), 'sourceAt is the delivered-code fingerprint of the same content')
  assert.equal(typeof review.codeAt, 'string')
  assert.equal(store.readFeatures(world.chainId).verifyFull, 'node full.mjs')
})

test('F04 rework: resuming a paused chain reopens the cancelled review round synchronously and fills its code/source fingerprints asynchronously', async () => {
  const world = reviewWorld()
  const store = world.local
  const opened = await world.engine.finish({ agent: world.head, chainId: world.chainId, evidence: 'done', reviewFirst: true })
  assert.equal(opened.status, 'reviewing')
  const firstCodeAt = store.readChain(world.chainId).review.codeAt
  assert.equal(typeof firstCodeAt, 'string')
  const started = []
  world.engine.startReview = async (chainId) => { started.push(chainId); return { started: false, reason: 'stubbed in the test' } }
  // A person pauses the reviewing chain: the review is cancelled and reopens on resume (P52).
  world.engine.setPaused({ chainId: world.chainId, paused: true })
  assert.equal(store.readChain(world.chainId).review.outcome, 'cancelled')
  // The code changes while the chain is paused: the reopened round must record the code as it is on resume.
  writeFileSync(join(world.root, 'src', 'a.js'), 'two\n')
  writeFileSync(join(world.root, 'src', 'added.js'), 'export const added = 1\n')
  const before = gitCounts.sync
  const resumed = world.engine.setPaused({ chainId: world.chainId, paused: false })
  assert.equal(resumed.status, 'reviewing', 'the caller still sees the reopened round at once')
  const opened2 = store.readChain(world.chainId).review
  assert.equal(opened2.round, opened.round + 1)
  assert.equal(opened2.outcome, null, 'a new review round is open')
  assert.equal(opened2.failedRounds ?? 0, 0, 'the cancelled round does not count as failed')
  assert.equal(opened2.reopenOnResume, undefined, 'the reopened round is not marked for reopening again')
  assert.ok(world.audit('review.restarted').some(record => record.detail?.after === 'resume'), 'the restart is audited at once')
  assert.equal(started.length, 0, 'the reviewer does not start before its fingerprints are read')
  assert.equal(gitCounts.sync, before, 'the synchronous part of the resume ran no sync git')
  // The fingerprints are filled without holding the event loop, then the reviewer starts.
  await until(() => typeof store.readChain(world.chainId).review.codeAt === 'string', 'the reopened round gets its codeAt/sourceAt')
  await until(() => started.length === 1, 'the reviewer starts after the fingerprints')
  assert.equal(gitCounts.sync, before, 'filling the fingerprints ran no synchronous git')
  const review = store.readChain(world.chainId).review
  const raw = completeContentMap(world.cwd, store.truthDir)
  const expected = world.engine.workContent(store.readChain(world.chainId), store, raw)
  assert.equal(review.codeAt, fingerprintOf(expected.map))
  assert.equal(review.sourceAt, world.engine.sourcePrint(expected))
  assert.notEqual(review.codeAt, firstCodeAt, 'the reopened round records the code on resume, not the cancelled round\'s')
  assert.equal(typeof review.sourceAt, 'string')
})

test('F04 rework: nudgeFinish judges a remembered verifyFull failure on the async work fingerprint (no sync fallback)', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src'] }], verifyFull: 'node full.mjs' },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, featureReview: false, independentReview: false, requireAcceptance: false, requireHumanFinish: false },
  })
  const { engine, local, chainId } = world
  engine.fingerprints.set(chainId, [{ id: 'F1', title: 'a' }])
  local.patchFeatures(chainId, [{ id: 'F1', passes: true, evidence: 'ran', coverage: 'full' }])
  const chain = local.readChain(chainId)
  // F26: finishVerified remembers the complete fingerprint and execution environment digest.
  const fingerprint = fingerprintOf(await completeContentMapAsync(chain.cwd, local.truthDir))
  const environment = engine.verifyEnvironmentDigest(chain, ['node full.mjs'])
  engine.fullFailures.set(chainId, { command: 'node full.mjs', fingerprint, environment, timeoutSeconds: engine.timeoutOf(chain), timedOut: true, at: Date.now() })
  // Same code: the failure stands, the head is not told to finish, and the verdict is a Promise read without sync git.
  const before = gitCounts.sync
  const pending = engine.nudgeFinish(chainId, 'tested', 'the test')
  assert.equal(typeof pending?.then, 'function', 'with a remembered failure nudgeFinish returns the async verdict')
  assert.equal(await pending, false)
  assert.equal(gitCounts.sync, before, 'nudgeFinish read the work fingerprint with gitAsync/fs/promises only')
  assert.equal(ready(world), 0, 'the head is not sent to finish on the same code')
  assert.equal(world.audit('chain.finish-held').length, 1, 'the hold is audited')
  assert.equal(world.audit('chain.finish-held')[0].detail.verifyFull, 'node full.mjs')
  // Changed code: the remembered failure no longer stands and the head is told to finish.
  writeFileSync(join(world.root, 'src', 'a.js'), 'two\n')
  const beforeChanged = gitCounts.sync
  const pendingChanged = engine.nudgeFinish(chainId, 'tested', 'the test')
  assert.equal(typeof pendingChanged?.then, 'function')
  assert.equal(await pendingChanged, true)
  assert.equal(gitCounts.sync, beforeChanged, 'the changed-code verdict also used the async fingerprint')
  assert.equal(ready(world), 1, 'the head is told to finish once the code changed')
  assert.equal(world.audit('chain.finish-nudged').length, 1)
  // No remembered failure: the answer is immediate and still runs no sync git.
  engine.fullFailures.delete(chainId)
  const beforeFree = gitCounts.sync
  assert.equal(engine.nudgeFinish(chainId, 'again', 'the test'), true, 'without a remembered failure nudgeFinish answers synchronously')
  assert.equal(gitCounts.sync, beforeFree)
  assert.equal(ready(world), 2)
  engine.dispose?.()
})

test('F04 rework (P16): holdPasses and recheckHeldPasses fingerprint held files with scopedFingerprintAsync and run no sync git', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n', 'src/b.js': 'two\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src/a.js'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, featureReview: false, independentReview: false, requireAcceptance: false, requireHumanFinish: false },
  })
  const { engine, local, chainId, cwd } = world
  const chain = local.readChain(chainId)
  // holdPasses: a pass held on other sessions' uncommitted work records the blocked files' async fingerprint.
  const beforeHold = gitCounts.sync
  await engine.holdPasses(chain, local, world.head, 'session-old', ['F1'], [{ id: 'F1', blockedBy: ['src/a.js'] }], undefined, [{ id: 'F1', passes: true }])
  assert.equal(gitCounts.sync, beforeHold, 'holdPasses ran no synchronous git')
  const held = local.readChain(chainId).heldPasses.F1
  assert.equal(held.fingerprint, await scopedFingerprintAsync(cwd, ['src/a.js']), 'the held fingerprint is the scoped async one')
  assert.equal(held.files[0], 'src/a.js')
  // The blocking file changes and stays uncommitted: the recheck records the new fingerprint as "seen" and holds on.
  writeFileSync(join(cwd, 'src', 'a.js'), 'two\n')
  const beforeRecheck = gitCounts.sync
  await engine.recheckHeldPasses(chainId)
  assert.equal(gitCounts.sync, beforeRecheck, 'recheckHeldPasses ran no synchronous git (scopedFingerprintAsync + uncommittedFilesAsync)')
  const seen = local.readChain(chainId).heldPasses.F1
  assert.equal(seen.fingerprint, held.fingerprint, 'still held, not verified')
  assert.equal(seen.seen, await scopedFingerprintAsync(cwd, ['src/a.js']), 'the recheck fingerprinted the changed file with the async scoped fingerprint')
  assert.notEqual(seen.seen, seen.fingerprint)
  engine.dispose?.()
})

test('F04 rework (P17): reviewedAtAsync, contentMarkAsync and movedSinceAsync equal the sync review helpers and use no sync git/fs', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n', 'src/b.js': 'two\n', 'README.md': 'doc\n' },
    config: { requireHumanAcceptedCoverage: false, featureReview: false, independentReview: false, requireAcceptance: false },
  })
  const truth = world.local.truthDir
  // A review opening sees the tracked change and the untracked code file as loose, not the unchanged ones.
  writeFileSync(join(world.root, 'src', 'a.js'), 'changed\n')
  writeFileSync(join(world.root, 'src', 'new.js'), 'new\n')
  const before = gitCounts.sync
  const asyncAt = await reviewedAtAsync(world.cwd, truth)
  assert.equal(gitCounts.sync, before, 'reviewedAtAsync runs git (head, changed files) with gitAsync and hashes with fs/promises')
  const syncAt = reviewedAt(world.cwd, truth)
  assert.deepEqual(asyncAt, syncAt, 'reviewedAtAsync equals reviewedAt')
  assert.equal(typeof asyncAt.reviewHead, 'string')
  assert.deepEqual(Object.keys(asyncAt.reviewLoose).sort(), ['src/a.js', 'src/new.js'], 'loose delivered code files are marked')
  assert.equal(asyncAt.reviewLoose['src/a.js'], contentMark(join(world.root, 'src', 'a.js')))
  assert.equal(asyncAt.reviewLoose['src/new.js'], contentMark(join(world.root, 'src', 'new.js')))
  // contentMarkAsync equals contentMark for a present file and for a missing one.
  const beforeMark = gitCounts.sync
  assert.equal(await contentMarkAsync(join(world.root, 'src', 'a.js')), contentMark(join(world.root, 'src', 'a.js')))
  assert.equal(await contentMarkAsync(join(world.root, 'src', 'missing.js')), 'gone')
  assert.equal(await contentMarkAsync(join(world.root, 'src', 'missing.js')), contentMark(join(world.root, 'src', 'missing.js')))
  assert.equal(gitCounts.sync, beforeMark)
  // movedSinceAsync equals movedSince: loose files whose mark is unchanged (new.js) are not moved, changed ones (a.js) are,
  // and a file not loose at all (b.js) counts as moved.
  const loose = { 'src/a.js': 'mark-from-before', 'src/new.js': asyncAt.reviewLoose['src/new.js'] }
  const files = ['src/a.js', 'src/b.js', 'src/new.js']
  const syncMoved = movedSince(files, loose, file => contentMark(join(world.root, file)))
  const beforeMoved = gitCounts.sync
  const asyncMoved = await movedSinceAsync(files, loose, file => contentMarkAsync(join(world.root, file)))
  assert.equal(gitCounts.sync, beforeMoved, 'movedSinceAsync hashed with fs/promises only')
  assert.deepEqual(asyncMoved, syncMoved)
  assert.deepEqual(asyncMoved.sort(), ['src/a.js', 'src/b.js'])
  // A clean repository has only the review head in both versions.
  git(world.root, 'add', '-A')
  git(world.root, 'commit', '-q', '-m', 'more')
  const cleanAsync = await reviewedAtAsync(world.cwd, truth)
  assert.deepEqual(cleanAsync, reviewedAt(world.cwd, truth))
  assert.equal(cleanAsync.reviewLoose, undefined)
})

test('F04 rework (P17): feature review and final review opening record what they opened on with the async helpers and run no sync git', async () => {
  // A feature review: runFeatureReview registers the reviewer with the commit and loose files it opened on.
  const feature = baseWorld({
    files: { '.gitignore': '.relay/\n', 'src/a.js': 'one\n', 'src/b.js': 'two\n' },
    document: { features: [{ id: 'F1', title: 'a', verify: 'node check.mjs', files: ['src/a.js'] }] },
    config: { ...reviewConfig, featureReview: true },
  })
  feature.engine.fingerprints.set(feature.chainId, [{ id: 'F1', title: 'a' }])
  feature.local.patchFeatures(feature.chainId, [{ id: 'F1', passes: true, evidence: 'ran node check.mjs for F1: exit 0', coverage: 'full' }])
  writeFileSync(join(feature.root, 'src', 'a.js'), 'changed\n')
  writeFileSync(join(feature.root, 'src', 'new.js'), 'new\n')
  let opened = null
  feature.engine.startReviewerSession = async ({ register }) => {
    const sessionId = 'fr-1'
    await register(sessionId)
    opened = sessionId
    return { sessionId, native: false }
  }
  const beforeFeature = gitCounts.sync
  const lane = feature.engine.queueFeatureReview(feature.chainId, 'F1')
  await until(() => opened === 'fr-1', 'the feature reviewer is registered')
  assert.equal(gitCounts.sync, beforeFeature, 'opening the feature review (code, scope, reviewedAt, movedSince) ran no synchronous git')
  const entry = feature.local.readChain(feature.chainId).sessions.find(session => session.sessionId === 'fr-1')
  const expectedFeature = reviewedAt(feature.cwd, feature.local.truthDir)
  assert.equal(entry.reviewHead, expectedFeature.reviewHead, 'the reviewer session records the head it opened on')
  assert.deepEqual(entry.reviewLoose, expectedFeature.reviewLoose, 'the reviewer session records the loose files read with contentMarkAsync')
  assert.deepEqual(Object.keys(entry.reviewLoose).sort(), ['src/a.js', 'src/new.js'])
  assert.equal(entry.reviewCode, await codeFingerprintAsync(feature.cwd, feature.local.truthDir))
  assert.equal(entry.reviewScope, await scopedFingerprintAsync(feature.cwd, ['src/a.js']))
  // Let the waiting runFeatureReview finish without a verdict.
  feature.engine.featureReviewWaits.get('fr-1')?.()
  await lane
  feature.engine.dispose?.()

  // The final review: startReview registers its reviewer with the same commit/loose record read asynchronously.
  const final = reviewWorld()
  const finish = await final.engine.finish({ agent: final.head, chainId: final.chainId, evidence: 'done', reviewFirst: true })
  assert.equal(finish.status, 'reviewing')
  writeFileSync(join(final.root, 'src', 'a.js'), 'changed\n')
  writeFileSync(join(final.root, 'src', 'new.js'), 'new\n')
  let reviewer = null
  final.engine.startReviewerSession = async ({ register }) => {
    const sessionId = 'rev-final-1'
    await register(sessionId)
    reviewer = sessionId
    return { sessionId, native: false }
  }
  const beforeFinal = gitCounts.sync
  const started = await final.engine.startReview(final.chainId)
  assert.equal(started.started, true, JSON.stringify(started))
  assert.equal(reviewer, 'rev-final-1')
  assert.equal(gitCounts.sync, beforeFinal, 'opening the final review (reviewedAt, movedSince, carried reviews) ran no synchronous git')
  const finalEntry = final.local.readChain(final.chainId).sessions.find(session => session.sessionId === 'rev-final-1')
  const expectedFinal = reviewedAt(final.cwd, final.local.truthDir)
  assert.equal(finalEntry.reviewHead, expectedFinal.reviewHead, 'the final reviewer session records the head it opened on')
  assert.deepEqual(finalEntry.reviewLoose, expectedFinal.reviewLoose, 'the final reviewer session records the loose files read with contentMarkAsync')
  assert.deepEqual(Object.keys(finalEntry.reviewLoose).sort(), ['src/a.js', 'src/new.js'])
  final.engine.dispose?.()
})
