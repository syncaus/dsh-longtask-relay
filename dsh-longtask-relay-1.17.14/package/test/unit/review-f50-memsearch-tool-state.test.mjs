// DSH's MemSearch memory plugin writes its index state and notes under the workspace's `.memsearch/` while sessions
// run. That is per-machine tool state, not delivered code: a write into it during a review must not read as the code
// changing (code_changed), and an untracked `.memsearch/` must not hold a worktree merge back.
import { git, gitWorld, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const {
  changedFiles, changedFilesAsync, codeFingerprintAsync, completeContentFingerprint, completeContentFingerprintAsync, completeContentMap,
  completeContentMapAsync, contentFingerprint, contentMap, contentMapAsync, filesChangedSince,
  filesChangedSinceAsync, isDeliveredCode, uncommittedFiles, uncommittedFilesAsync,
} = await lib('verify.js')
const { trackedChanges, worktreeIsDirty } = await lib('worktree.js')

test('F50: .memsearch tool state is not delivered code and does not move any content fingerprint', async () => {
  const world = gitWorld({ files: { 'src/a.js': 'a\n' } })
  const truth = world.local.truthDir
  const head = git(world.root, 'rev-parse', 'HEAD').trim()
  assert.equal(isDeliveredCode('.memsearch/.index-state.json'), false)
  assert.equal(isDeliveredCode('.memsearch/memory/2026-12-29.md'), false)
  assert.equal(isDeliveredCode('src/a.js'), true, 'ordinary code is still delivered code')
  assert.equal(isDeliveredCode('apps/mobile/src/index.vue'), true)
  // Untracked and not ignored: what a fresh DSH workspace looks like before the memory folder is ignored.
  write(world.root, '.memsearch/.index-state.json', '{"updated_at":"1"}\n')
  write(world.root, '.memsearch/memory/2026-12-29.md', 'note one\n')
  const base = contentFingerprint(world.cwd, truth)
  assert.equal(typeof base, 'string')
  assert.equal(await codeFingerprintAsync(world.cwd, truth), base, 'sync and async agree')
  assert.deepEqual([...contentMap(world.cwd, truth).keys()].sort(), ['.gitignore', 'src/a.js'])
  assert.deepEqual([...(await contentMapAsync(world.cwd, truth)).keys()].sort(), ['.gitignore', 'src/a.js'])
  for (const listed of [changedFiles(world.cwd, head, truth), await changedFilesAsync(world.cwd, head, truth), uncommittedFiles(world.cwd, truth), await uncommittedFilesAsync(world.cwd, truth), filesChangedSince(world.cwd, head, truth), await filesChangedSinceAsync(world.cwd, head, truth)]) {
    assert.equal(listed.some(file => file.includes('.memsearch')), false, `no .memsearch entry in ${JSON.stringify(listed)}`)
    assert.deepEqual(listed, [], 'nothing in the work tree changed as far as the delivery is concerned')
  }
  assert.equal(await worktreeIsDirty(world.root), false, 'an untracked .memsearch folder does not make a worktree dirty')
  assert.deepEqual(await trackedChanges(world.cwd, truth), [], 'it does not hold a worktree launch or merge back either')
  // The memory plugin rewrites its index state while a review runs: the code is the same.
  writeFileSync(join(world.root, '.memsearch/.index-state.json'), '{"updated_at":"2"}\n')
  assert.equal(contentFingerprint(world.cwd, truth), base, 'content fingerprint ignores .memsearch')
  assert.equal(await completeContentFingerprintAsync(world.cwd, truth), completeContentFingerprint(world.cwd, truth))
  assert.equal(await completeContentFingerprintAsync(world.cwd, truth), base, 'complete fingerprint ignores .memsearch too')
  assert.deepEqual(await trackedChanges(world.cwd, truth), [])
  assert.equal(await worktreeIsDirty(world.root), false)
  // Real code still counts everywhere: a new source file is dirty, changed, and moves the fingerprints.
  write(world.root, 'src/new.js', 'new\n')
  assert.equal(await worktreeIsDirty(world.root), true)
  assert.deepEqual(await trackedChanges(world.cwd, truth), ['src/new.js'])
  assert.notEqual(contentFingerprint(world.cwd, truth), base)
  assert.ok((await uncommittedFilesAsync(world.cwd, truth)).includes('src/new.js'))
  assert.ok((await changedFilesAsync(world.cwd, head, truth)).includes('src/new.js'))
  assert.ok((await filesChangedSinceAsync(world.cwd, head, truth)).includes('src/new.js'))
})

test('F50: an ignored .memsearch folder does not move the complete fingerprint, while other ignored inputs still do', async () => {
  const world = gitWorld({ files: { 'src/a.js': 'a\n', '.gitignore': '.relay/\n.memsearch/\n.env\n' } })
  const truth = world.local.truthDir
  write(world.root, '.env', 'A=1\n')
  write(world.root, '.memsearch/.index-state.json', '{"updated_at":"1"}\n')
  write(world.root, '.memsearch/memory/2026-12-29.md', 'note one\n')
  const both = async () => {
    const map = completeContentMap(world.cwd, truth)
    assert.equal(await completeContentFingerprintAsync(world.cwd, truth), completeContentFingerprint(world.cwd, truth), 'sync and async agree')
    assert.deepEqual([...(await completeContentMapAsync(world.cwd, truth)).keys()], [...map.keys()], 'sync and async maps agree')
    assert.equal([...map.keys()].some(file => file.includes('.memsearch')), false, 'no .memsearch entry in the complete map')
    return completeContentFingerprint(world.cwd, truth)
  }
  const first = await both()
  // The memory plugin keeps rewriting its files; the complete fingerprint (ignored files by metadata mark) stays put.
  writeFileSync(join(world.root, '.memsearch/.index-state.json'), '{"updated_at":"2"}\n')
  write(world.root, '.memsearch/memory/2026-12-29.md', 'note two, longer\n')
  assert.equal(await both(), first, 'ignored .memsearch writes do not move the fingerprint')
  // Sanity: a real ignored input still counts.
  writeFileSync(join(world.root, '.env'), 'A=2\n')
  assert.notEqual(await both(), first, 'an ignored .env input still moves the fingerprint')
})
