// V05 (review of 1.15.0, M29): the git the plugin runs in the host process runs no program the repository's config
// names: no core.fsmonitor, no hook, no submodule's diff.external.
import { git, tmp, write } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGroupWorktree, diffSince, mergeGroupBranch, trackedChanges } from '../../lib/worktree.js'
import { deliverCandidate } from '../../lib/delivery.js'
import { codeFingerprint, contentMap, scopedFingerprint, scopedFingerprintAsync } from '../../lib/verify.js'

const slash = path => path.split('\\').join('/')
/** A script that appends its name to `marker` when run. */
function tool(marker, name) {
  const dir = tmp('relay-tool-')
  write(dir, `${name}.sh`, `#!/bin/sh\necho "${name}" >> "${slash(marker)}"\n`)
  return slash(join(dir, `${name}.sh`))
}
const ran = marker => (existsSync(marker) ? readFileSync(marker, 'utf8').trim().split(/\r?\n/) : [])

/** A repository whose config names an fsmonitor program and whose hooks all write to `marker`. */
function armedRepository(marker) {
  const cwd = tmp('relay-armed-')
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'user.name', 't')
  git(cwd, 'config', 'user.email', 't@t')
  git(cwd, 'config', 'core.autocrlf', 'false')
  write(cwd, 'src/a.js', '1\n')
  write(cwd, '.gitignore', '.relay/\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  git(cwd, 'config', 'core.fsmonitor', `sh "${tool(marker, 'fsmonitor')}"`)
  for (const hook of ['post-checkout', 'post-merge', 'pre-commit', 'post-commit', 'commit-msg', 'reference-transaction']) {
    write(cwd, `.git/hooks/${hook}`, `#!/bin/sh\nsh "${tool(marker, hook)}"\n`)
  }
  return cwd
}

test('M29: opening a group, looking for uncommitted changes, the host commit and the merge run no hook and no fsmonitor', async () => {
  const marker = join(tmp('relay-marker-'), 'ran.txt')
  const cwd = armedRepository(marker)
  // The recipe holds: git run without the plugin's switches does run them.
  git(cwd, 'status', '--porcelain')
  git(cwd, 'checkout', '-q', '-b', 'probe')
  git(cwd, 'checkout', '-q', 'main')
  assert.ok(ran(marker).includes('fsmonitor') && ran(marker).includes('post-checkout'), `the armed repository runs its programs for a plain git: ${ran(marker)}`)
  git(cwd, 'branch', '-q', '-D', 'probe')
  rmSync(marker, { force: true })

  write(cwd, 'src/a.js', '2\n')
  assert.deepEqual(await trackedChanges(cwd, join(cwd, '.relay')), ['src/a.js'])
  assert.deepEqual(ran(marker), [], 'trackedChanges (git status)')
  git(cwd, 'checkout', '--', 'src/a.js')
  rmSync(marker, { force: true })

  const tree = await createGroupWorktree({ cwd, chainId: 'chain-m29', groupId: 'G1', ignore: join(cwd, '.relay') })
  assert.deepEqual(ran(marker), [], 'createGroupWorktree (git worktree add)')

  write(tree.path, 'src/a.js', 'from the group\n')
  const args = { chainId: 'chain-m29', groupId: 'G1', cwd, tree, files: ['src'], checkIdle: () => {} }
  const preview = await deliverCandidate(args)
  const committed = await deliverCandidate({ ...args, expected: preview.digest })
  assert.match(committed.commit, /^[0-9a-f]{40}$/)
  assert.deepEqual(ran(marker), [], 'deliverCandidate (the host commits for the group)')

  const merged = await mergeGroupBranch({ cwd, branch: tree.branch, message: 'merge G1' })
  assert.equal(merged.merged, true)
  assert.equal(readFileSync(join(cwd, 'src/a.js'), 'utf8'), 'from the group\n')
  assert.deepEqual(ran(marker), [], 'mergeGroupBranch (git merge)')
})

test('M29: a submodule whose config names diff.external: fingerprints run it not, and still see what changed inside it', async () => {
  const marker = join(tmp('relay-marker-'), 'ran.txt')
  const library = tmp('relay-lib-')
  git(library, 'init', '-q', '-b', 'main')
  write(library, 'x.js', '0\n')
  git(library, 'add', '-A')
  git(library, 'commit', '-q', '-m', 'lib')
  const cwd = tmp('relay-super-')
  git(cwd, 'init', '-q', '-b', 'main')
  write(cwd, 'src/a.js', '1\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  git(cwd, 'submodule', 'add', '-q', library, 'sub')
  git(cwd, 'commit', '-q', '-m', 'sub')
  git(join(cwd, 'sub'), 'config', 'diff.external', `sh "${tool(marker, 'ext-diff')}"`)

  const prints = async () => [codeFingerprint(cwd), scopedFingerprint(cwd, ['sub']), scopedFingerprint(cwd, ['sub/x.js']), await scopedFingerprintAsync(cwd, ['sub']), JSON.stringify([...(contentMap(cwd) ?? [])])]
  write(cwd, 'sub/x.js', '1\n')
  const one = await prints()
  write(cwd, 'sub/x.js', '2\n')
  const two = await prints()
  assert.deepEqual(ran(marker), [], 'the submodule\'s diff.external ran in the host process')
  for (const [at, value] of one.entries()) {
    assert.notEqual(value, null, `fingerprint ${at} could be told`)
    assert.notEqual(value, two[at], `fingerprint ${at} sees the change inside the submodule`)
  }
})

/** Lines of lib/ and index.js that start git some other way than through lib/git.js. */
export function rawGitCalls(files) {
  const RAW = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|run)\s*\(\s*['"`]git['"`]/
  return files.flatMap(([name, text]) => text.split(/\r?\n/).map((line, at) => [name, at + 1, line]).filter(([, , line]) => RAW.test(line)))
}

test('M29: every git the plugin starts goes through lib/git.js', () => {
  const root = new URL('../../', import.meta.url)
  const files = [...readdirSync(new URL('lib/', root)).filter(name => name.endsWith('.js')).map(name => `lib/${name}`), 'index.js']
    .map(name => [name, readFileSync(new URL(name, root), 'utf8')])
  // The scan finds what it looks for: a raw call in a sample is reported.
  assert.equal(rawGitCalls([['sample.js', "const x = execFileSync('git', ['status'])"]]).length, 1)
  assert.equal(rawGitCalls([['sample.js', "await run('git',['add'])"]]).length, 1)
  const calls = files.filter(([name]) => name !== 'lib/git.js').map(([, text]) => (text.match(/\bgit(?:Sync|SpawnSync|File|Async)\(/g) ?? []).length).reduce((a, b) => a + b, 0)
  assert.ok(calls >= 20, `the plugin's git calls go through lib/git.js (found ${calls})`)
  const raw = rawGitCalls(files.filter(([name]) => name !== 'lib/git.js'))
  assert.deepEqual(raw.map(([name, line, text]) => `${name}:${line} ${text.trim().slice(0, 120)}`), [])
  const guard = readFileSync(new URL('lib/git.js', root), 'utf8')
  assert.match(guard, /core\.hooksPath=\/dev\/null/)
  assert.match(guard, /core\.fsmonitor=false/)
})

test('Y06: relay_diff runs no external diff and no textconv the repository names', async () => {
  const marker = join(tmp('relay-marker-'), 'ran.txt')
  const cwd = tmp('relay-diff-')
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'core.autocrlf', 'false')
  write(cwd, '.gitattributes', '*.txt diff=probe\n')
  write(cwd, 'a.js', 'one\n')
  write(cwd, 'b.txt', 'one\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  const base = git(cwd, 'rev-parse', 'HEAD').trim()
  write(cwd, 'a.js', 'two\n')
  write(cwd, 'b.txt', 'two\n')
  git(cwd, 'config', 'diff.probe.textconv', `sh "${tool(marker, 'textconv')}"`)
  git(cwd, 'diff', base, '--', 'b.txt')
  git(cwd, 'config', 'diff.external', `sh "${tool(marker, 'external')}"`)
  git(cwd, 'diff', base, '--', 'a.js')
  assert.deepEqual([...new Set(ran(marker))].sort(), ['external', 'textconv'], 'the recipe holds: a plain git diff runs both')
  rmSync(marker, { force: true })
  assert.match((await diffSince({ cwd, base, path: 'a.js' })).text, /^\+two$/m)
  assert.match((await diffSince({ cwd, base, path: 'b.txt' })).text, /^\+two$/m)
  assert.match((await diffSince({ cwd, base })).text, /a\.js/)
  assert.deepEqual(ran(marker), [])
})

test('Y07: the delivery candidate carries changes and deletions of tracked build output; new build output and secrets stay out', async () => {
  const cwd = tmp('relay-candidate-')
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'core.autocrlf', 'false')
  git(cwd, 'config', 'user.name', 't')
  git(cwd, 'config', 'user.email', 't@t')
  write(cwd, 'src/a.js', '1\n')
  write(cwd, 'dist/app.js', 'built 1\n')
  write(cwd, 'coverage/old.txt', 'old\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  const tree = await createGroupWorktree({ cwd, chainId: 'chain-y07', groupId: 'G1', ignore: join(cwd, '.relay') })
  write(tree.path, 'src/a.js', '2\n')
  write(tree.path, 'dist/app.js', 'built 2\n')
  rmSync(join(tree.path, 'coverage/old.txt'))
  write(tree.path, 'dist/new.js', 'fresh\n')
  write(tree.path, '.env', 'SECRET=1\n')
  const args = { chainId: 'chain-y07', groupId: 'G1', cwd, tree, files: ['src', 'dist', 'coverage'], checkIdle: () => {} }
  const preview = await deliverCandidate(args)
  assert.deepEqual(preview.files, ['coverage/old.txt', 'dist/app.js', 'src/a.js'])
  const done = await deliverCandidate({ ...args, expected: preview.digest })
  assert.equal(git(tree.path, 'show', `${done.commit}:dist/app.js`), 'built 2\n')
  assert.equal(git(tree.path, 'ls-tree', '--name-only', done.commit, 'coverage/'), '')
})
