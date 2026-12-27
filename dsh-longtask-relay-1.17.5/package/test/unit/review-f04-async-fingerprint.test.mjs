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
  completeContentMap, completeContentMapAsync, contentFingerprint, isIgnoredMark, scopedFingerprint, scopedFingerprintAsync,
} = await lib('verify.js')
const { MachineGate } = await lib('machine.js')

const sorted = map => map == null ? null : [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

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
    assert.equal(await codeFingerprintAsync(cwd, truth), codeFingerprint(cwd, truth))
    assert.deepEqual(counts, { readdirSync: 0, lstatSync: 0, statSync: 0 }, 'codeFingerprintAsync uses fs/promises')
    assert.equal(await scopedFingerprintAsync(cwd, ['src']), scopedFingerprint(cwd, ['src']))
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
  let asyncPrint
  try {
    asyncPrint = await completeContentFingerprintAsync(world.cwd, truth)
  } finally {
    spinning = false
  }
  const asyncMs = performance.now() - atAsync
  assert.equal(asyncPrint, syncPrint, 'the async fingerprint equals the sync one')
  assert.ok(turns >= 5, `the event loop kept turning while the async fingerprint ran (turns ${turns}, ${Math.round(asyncMs)} ms)`)
  // Allow scheduler noise and batched I/O callbacks, but not a synchronous traversal of the tree: the longest gap
  // must stay well below the time the synchronous version holds the loop (reported for diagnosis).
  assert.ok(maxGap < 120 && maxGap < syncMs, `event loop stayed responsive: max gap ${Math.round(maxGap)} ms, sync baseline ${Math.round(syncMs)} ms, async total ${Math.round(asyncMs)} ms, turns ${turns}`)
})

test('F04: the engine work-content and review fingerprints use the async versions and agree with the sync ones', async () => {
  const world = baseWorld({
    files: { '.gitignore': '.relay/\n.env\n', 'src/a.js': 'one\n', 'README.md': 'readme\n' },
    config: { requireHumanAcceptedCoverage: false },
  })
  const chain = world.local.readChain(world.chainId)
  const store = world.local
  const contentSync = world.engine.workContent(chain, store)
  const contentAsync = await world.engine.workContentAsync(chain, store)
  assert.deepEqual(sorted(contentAsync.map), sorted(contentSync.map))
  assert.equal(await world.engine.workFingerprintAsync(chain, store), world.engine.workFingerprint(chain, store))
  // The fullFailure quick-refusal check has its async twin with the same verdict.
  world.engine.fullFailures.set(world.chainId, { command: 'node full.js', fingerprint: world.engine.workFingerprint(chain, store), timeoutSeconds: 60, timedOut: true, at: Date.now() })
  const chainNow = world.local.readChain(world.chainId)
  const syncStood = world.engine.fullFailureStands(chainNow, store)
  const asyncStood = await world.engine.fullFailureStandsAsync(chainNow, store)
  assert.equal(asyncStood?.command ?? null, syncStood?.command ?? null, 'fullFailureStandsAsync matches fullFailureStands')
  // An untracked change moves both work fingerprints the same way; the async pair still agrees with each other.
  writeFileSync(join(world.root, 'src', 'new.js'), 'two\n')
  assert.equal(await world.engine.workFingerprintAsync(chainNow, store), world.engine.workFingerprint(chainNow, store))
  assert.equal(await world.engine.fullFailureStandsAsync(chainNow, store), null)
  // The review fingerprints the engine reads (carriedReviews compares its recorded reviewScope to scopedFingerprintAsync).
  assert.equal(await codeFingerprintAsync(world.cwd, store.truthDir), codeFingerprint(world.cwd, store.truthDir))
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
