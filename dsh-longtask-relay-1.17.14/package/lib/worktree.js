/**
 * Git plumbing for worktree groups (spec §7.4).
 *
 * A `worktree` group works on its own branch in its own directory, so it cannot disturb the
 * features other sessions are working on. This file only talks to git; the engine decides when.
 * Every function reports a refusal as a plain `Error` whose message says what the human can do.
 */
import { worktreeTarget } from './cluster-storage.js'
import { lstat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import nodeFs, { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
// #116 7.3: statfsSync came in Node 18.15; read when called, so an older Node loads the plugin and only skips the disk check.
import { readdir, realpath, rm, unlink } from 'node:fs/promises'
import { basename, join, relative, resolve, dirname, sep, posix } from 'node:path'
import { filterRefusal, filtersNotRun, gitAsync, gitFile } from './git.js'
import { endTrees } from './end-tree.js'
import { contentMarkAsync, isRunOutput, isToolState, LOCAL_SETTINGS } from './verify.js'

/** K6/K23: a group worktree holds a full checkout (and its node_modules) one folder deeper in name; Windows git needs long paths for it. */
const LONG_PATHS = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []

/**
 * Run git and return its outcome; a non-zero exit is data here, not an exception.
 * @param {string} cwd - directory to run in.
 * @param {Array<string>} args - git arguments.
 * @param {string} [input] - written to git's standard input, for commands run with `--stdin`.
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>} outcome.
 */
function git(cwd, args, input) {
  return new Promise((resolvePromise) => {
    // GitHub #124 2.8: file names as they are: quoted ("\350\257..."), a name outside ASCII matched nothing and could not be read.
    const child = gitFile([...LONG_PATHS, '-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      clearTimeout(timer)
      const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : null)
      resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? error?.message ?? '') })
    })
    const startedAt = Date.now() - 1000
    // R7: a git that hangs is ended with what it started (a hook, a credential helper, ssh), not alone.
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid !== undefined) endTrees([child.pid], { since: startedAt })
      else child.kill('SIGKILL')
    }, 120_000)
    if (input !== undefined) child.stdin.end(input)
  })
}

/** The first line of git's complaint, for an error message. */
function reason(run) {
  return (run.stderr.trim() || run.stdout.trim()).split(/\r?\n/)[0] ?? 'git failed'
}

/**
 * GitHub #124 2.4: the repository a folder is in, and the folder below its top ('' or 'sub/'), both from git: a folder
 * named through a junction or a symbolic link is not under that top by its own path.
 * @param {string} cwd - the folder.
 * @returns {Promise<{ root: string, prefix: string }|null>} null outside a repository.
 */
async function placeOf(cwd) {
  const run = await git(cwd, ['rev-parse', '--show-toplevel', '--show-prefix'])
  if (run.code !== 0) return null
  const [top, prefix = ''] = run.stdout.split(/\r?\n/)
  return { root: resolve(top), prefix }
}

/** The top directory of the repository `cwd` lies in. */
export async function repositoryRoot(cwd) {
  const place = await placeOf(cwd)
  if (place === null) throw new Error(`${cwd} is not in a git repository`)
  return place.root
}

/**
 * Branch name of a group.
 * @param {string} chainId - chain identity.
 * @param {string} groupId - group id like G1.
 * @returns {string} `relay/<chain>/<G>`.
 */
export function groupBranch(chainId, groupId) {
  return `relay/${chainId}/${groupId}`
}

/**
 * K28: the files with uncommitted changes that a group worktree would start without, by path from the repository
 * root. The plugin's own truth directory is left out: `relay_start` rewrites its index there, and the chain's
 * truth is read from the workspace, never from a group's copy.
 * @param {string} cwd - a directory in the repository.
 * @param {string} [ignore] - absolute directory whose files do not count (the truth directory).
 * @param {(path: string) => boolean} [counts] - GitHub #88: only the files it accepts count; it is given each path
 *   relative to `cwd`, with `/`, as features name their files.
 *   A file not added yet counts too (GitHub #124 2.3), with or without it, but for what a verify run leaves (a
 *   screenshot, a report) and what git ignores.
 * @param {string} [root] - the repository's top, when known.
 * @param {{ names: Array<string>, marks: object }} [before] - DSH #6 B4: what was not committed when the chain began
 *   (relative to `cwd`) and its content then. A file not added to git that lay there already and is as it was is the
 *   person's own: without `counts` it holds nothing back (`counts` names what a group starts from, so there it does).
 * @returns {Promise<Array<string>>} the changed files.
 */
export async function trackedChanges(cwd, ignore, counts, root, before) {
  const place = await placeOf(cwd)
  if (place === null) throw new Error(`the workspace ${cwd} is not a git repository, so a worktree group cannot be isolated`)
  const { root: top, prefix } = place
  root = root ?? top
  // F-05: list untracked files even when the group's scope is unknown: a new source file not added yet would be
  // missing from a worktree cut from HEAD. Git leaves ignored files out; run outputs are filtered below.
  const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (status.code !== 0) throw new Error(`git status failed: ${reason(status)}`)
  const skip = typeof ignore === 'string' ? posix.join(prefix, relative(resolve(cwd), resolve(ignore)).split('\\').join('/')) : ''
  const inside = skip.length > 0 && !skip.startsWith('..') ? `${skip}/` : undefined
  const entries = status.stdout.split('\0')
  const changed = []
  const lay = new Set(counts === undefined ? before?.names ?? [] : [])
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (entry.length < 4) continue
    // A rename or copy is followed by the path it came from, as an entry of its own.
    if (entry[0] === 'R' || entry[0] === 'C') index++
    const path = entry.slice(3)
    if (inside !== undefined && path.startsWith(inside)) continue
    if (isToolState(path)) continue
    if (counts !== undefined && !counts(posix.relative(prefix, path))) continue
    // #116 6.2: a local .worktreeinclude is worktree setup the main workspace keeps, read from here by copyIncluded.
    if (entry.startsWith('??') && (isRunOutput(path) || path === '.worktreeinclude')) continue
    const own = posix.relative(prefix, path)
    if (entry.startsWith('??') && lay.has(own) && (before.marks?.[own] === undefined || before.marks[own] === await contentMarkAsync(join(root, path)))) continue
    changed.push(path)
  }
  return changed
}

/** K28: the refusal for `trackedChanges`, naming the first files. */
export function dirtyMessage(changed) {
  const named = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '')
  return `the workspace has uncommitted changes (${named}); commit or stash them so the group starts from them`
}

/**
 * Create the worktree of a group, on a new branch cut from the workspace's current commit.
 * Refuses when the workspace is not a git repository, has no commit yet, or has uncommitted
 * changes to tracked files: the new branch starts from HEAD, so those changes would be missing
 * from the group's copy and the later merge would be built on the wrong base.
 * @param {{ cwd: string, chainId: string, groupId: string, ignore?: string, worktreeRoot?: string, counts?: Function, opening?: Function }} input - the chain workspace and the group;
 *   `opening({ path, branch, base })` is called (and awaited) right before `git worktree add`;
 *   `ignore` is the truth directory, whose changes do not count (K28); `counts`, when given, keeps only the changed
 *   files the group starts from (GitHub #88, see `trackedChanges`); `before` as there.
 * @returns {Promise<{ path: string, branch: string, sessionCwd: string, base: string }>} where the group works.
 */
export async function createGroupWorktree({ cwd, chainId, groupId, ignore, counts, before, worktreeRoot, preflight, opening, symlinkDirectories = [], sparsePaths = [] }) {
  const top = await git(cwd,['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','--verify','HEAD'])
  const [repo,common,base]=top.stdout.trim().split(/\r?\n/)
  if (!repo || !common) throw new Error(`the workspace ${cwd} is not a git repository, so a worktree group cannot be isolated`)
  if (top.code!==0 || !base) throw new Error('the repository has no commit yet; commit once so the group has a base to branch from')
  const root=resolve(repo)
  const place = await placeOf(cwd)
  const prefix = place?.prefix ?? ''
  preflight?.(common,root)
  const branch = groupBranch(chainId, groupId)
  const [changed,existing]=await Promise.all([trackedChanges(cwd,ignore,counts,root,before),git(root,['rev-parse','--verify','--quiet',`refs/heads/${branch}`])])
  // GitHub #86: told apart from other refusals: a group released mid-work waits for the workspace instead of failing.
  if (changed.length > 0) throw Object.assign(new Error(dirtyMessage(changed)), { code: 'workspace_dirty', files: changed })
  // K6: the folder carries the chain id's first 8 characters, not all 42 (paths inside the worktree run long).
  const path = await worktreeTarget(root, worktreeRoot, `-relay-${chainId.replace(/^chain-/, '').slice(0, 8)}-${groupId}`)
  // An existing directory (including a dangling link) is never ours to clean.
  if (await lstat(path).catch(e=>{ if(e.code!=='ENOENT') throw e })) throw new Error('git worktree add failed: 工作树目录已存在，已保留原目录 '+path)
  // K6: a branch an earlier failed add left behind would refuse this one for ever. Taken over only when it has
  // nothing of its own and no worktree has it out; anything else is somebody's work.
  if (existing.code === 0) {
    const own = await git(root, ['rev-list', '--count', `${base}..${branch}`])
    const listed = await git(root, ['worktree', 'list', '--porcelain'])
    const checkedOut = listed.stdout.split(/\r?\n/).includes(`branch refs/heads/${branch}`)
    if (own.code !== 0 || own.stdout.trim() !== '0' || checkedOut) {
      throw new Error(`the branch ${branch} already exists with work of its own or checked out; merge or delete it, then launch the group again`)
    }
    const dropped = await git(root, ['branch', '-D', branch])
    if (dropped.code !== 0) throw new Error(`git branch -D failed: ${reason(dropped)}`)
  }
  // #111: sparse-checkout cone paths shape the checkout; symlinkDirectories are linked in after it (a junction on Windows).
  const sparse = Array.isArray(sparsePaths) && sparsePaths.length > 0
  // Review of 1.15.0 (M23): the caller records where the worktree goes before git makes it, so a host that stops from
  // here on leaves a folder and a branch the next one knows are this group's.
  await opening?.({ path, branch, base })
  const added = await git(root, ['worktree', 'add', ...(sparse ? ['--no-checkout'] : []), path, '-b', branch])
  if (added.code === 0 && sparse) {
    const set = await git(path, ['sparse-checkout', 'set', '--cone', ...sparsePaths])
    const read = set.code === 0 ? await git(path, ['read-tree', '-mu', 'HEAD']) : set
    if (read.code !== 0) Object.assign(added, { code: read.code, stderr: `sparse checkout (worktreeSparsePaths): ${reason(read)}` })
  }
  if (added.code !== 0) {
    // K6: git creates the branch before it checks out, so a failed add leaves the branch (and maybe part of the folder).
    await git(root, ['worktree', 'remove', '--force', path])
    await git(root, ['worktree', 'prune'])
    await git(root, ['branch', '-D', branch])
    throw new Error(`git worktree add failed: ${reason(added)}`)
  }
  const linked = linkDirectories(root, path, Array.isArray(symlinkDirectories) ? symlinkDirectories : [])
  const included = await copyIncluded(root, path)
  // A chain workspace below the repository root maps to the same folder inside the worktree.
  return { path, branch, sessionCwd: prefix === '' ? path : resolve(path, prefix), base, linked, included, ...(preflight?{common}:{}) }
}

/** The file in a worktree's own git directory that lists the links `linkDirectories` made there. */
function linksFile(path) {
  try {
    const pointer = readFileSync(join(path, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    return pointer === undefined ? null : join(resolve(path, pointer), 'relay-links.json')
  } catch {
    return null
  }
}

/**
 * GitHub #111: link each symlinkDirectories entry the main checkout has into the worktree (a junction on Windows),
 * where the worktree has none of its own, and note them, so a removal unlinks them first.
 * @param {string} root - the repository root.
 * @param {string} path - the worktree root.
 * @param {string[]} directories - paths relative to the root.
 * @returns {string[]} the directories linked.
 */
function linkDirectories(root, path, directories) {
  const made = []
  // A link is noted before it is made, so none exists that a removal would not take out first.
  const file = linksFile(path)
  if (file === null) return made
  for (const directory of directories) {
    const source = join(root, directory)
    const target = join(path, directory)
    if (!existsSync(source) || existsSync(target)) continue
    try {
      writeFileSync(file, JSON.stringify([...made, directory]))
      mkdirSync(join(target, '..'), { recursive: true })
      symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
      made.push(directory)
    } catch { /* not linked: the worktree goes without it, as a worktree did before */ }
  }
  try { writeFileSync(file, JSON.stringify(made)) } catch { /* the note keeps the one tried last: unlinking it is harmless */ }
  return made
}

/**
 * GitHub #111: take out the links `linkDirectories` made before git removes the worktree: `git worktree remove`
 * deletes what a junction points to (the main checkout's node_modules). Never throws.
 * @param {string} path - the worktree root.
 * @returns {boolean} false when a noted link is still there, or the note cannot be read: git must not remove it then.
 */
export function unlinkDirectories(path) {
  const file = linksFile(path)
  if (file === null || !existsSync(file)) return true
  let made
  try { made = JSON.parse(readFileSync(file, 'utf8')) } catch { return false }
  if (!Array.isArray(made)) return false
  const linked = target => { try { return lstatSync(target).isSymbolicLink() } catch { return false } }
  let clear = true
  for (const directory of made) {
    const target = join(path, String(directory))
    try {
      if (linked(target)) unlinkSync(target)
    } catch { /* checked below */ }
    if (linked(target)) clear = false
  }
  return clear
}

/**
 * #116 9.1 (GitHub #117): take out every link in a worktree that points outside it (one a session made itself, to an
 * ignored directory of the main checkout, say): `git worktree remove` deletes what such a link points to. The walk
 * never goes through a link. A link whose target is gone reaches nothing and stays. Never throws.
 * L12: the walk is asynchronous, so a large worktree (node_modules) does not hold the Host's event loop.
 * @param {string} path - the worktree root.
 * @returns {Promise<{ clear: boolean, links: string[] }>} the links found (relative to the root), and false when one is still there.
 */
export async function unlinkOutsideLinks(path) {
  let root
  try { root = await realpath(path) } catch { return { clear: true, links: [] } }
  const outside = (target) => {
    const rel = relative(root, target)
    return rel === '..' || rel.startsWith(`..${sep}`) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')
  }
  const links = []
  let clear = true
  const pending = ['']
  while (pending.length > 0) {
    const folder = pending.pop()
    let entries
    try { entries = await readdir(join(path, folder), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (folder === '' && entry.name === '.git') continue
      const name = join(folder, entry.name)
      const full = join(path, name)
      if (entry.isSymbolicLink()) {
        let target
        try { target = await realpath(full) } catch { continue }
        if (!outside(target)) continue
        links.push(name)
        try { await unlink(full) } catch { /* checked below */ }
        try { await lstat(full); clear = false } catch { /* gone */ }
      } else if (entry.isDirectory()) {
        pending.push(name)
      }
    }
  }
  return { clear, links }
}

/** #116 6.2: a `.worktreeinclude` copy stops past these, so a pattern that reaches a dependency tree cannot stall a group. */
const INCLUDE_MAX_FILES = 1000
const INCLUDE_MAX_BYTES = 256 * 1024 * 1024

/**
 * #116 6.2: copy what `.worktreeinclude` lists into a new worktree, as Claude Code does for its own worktrees: the
 * file sits at the repository root in .gitignore syntax, and only files that match a pattern and are gitignored
 * are copied (a tracked file is never duplicated). A file the worktree already has is left.
 * Past INCLUDE_MAX_FILES files or INCLUDE_MAX_BYTES bytes the rest is skipped and counted. Never throws.
 * @param {string} root - the repository root.
 * @param {string} path - the worktree root.
 * @returns {Promise<{ copied: number, skipped: number, examples: Array<{ path: string, reason: string }> }>} what was copied and what not.
 */
export async function copyIncluded(root, path) {
  const none = { copied: 0, skipped: 0, examples: [] }
  const list = join(root, '.worktreeinclude')
  if (!existsSync(list)) return none
  const matched = await git(root, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${list}`])
  if (matched.code !== 0) return { copied: 0, skipped: 1, examples: [{ path: '.worktreeinclude', reason: reason(matched) }] }
  const files = matched.stdout.split('\0').filter(Boolean)
  if (files.length === 0) return none
  const checked = await git(root, ['check-ignore', '-z', '--stdin'], files.join('\0') + '\0')
  const ignored = new Set(checked.stdout.split('\0').filter(Boolean))
  const skipped = []
  let copied = 0
  let bytes = 0
  for (const file of files) {
    if (!ignored.has(file)) continue
    const target = join(path, file)
    try {
      const info = lstatSync(join(root, file))
      if (!info.isFile() || existsSync(target)) continue
      if (copied >= INCLUDE_MAX_FILES || bytes + info.size > INCLUDE_MAX_BYTES) {
        skipped.push({ path: file, reason: 'over the copy limit' })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(root, file), target, fsConstants.COPYFILE_EXCL)
      copied += 1
      bytes += info.size
    } catch (error) {
      skipped.push({ path: file, reason: error?.code ?? 'copy failed' })
    }
  }
  return { copied, skipped: skipped.length, examples: skipped.slice(0, 5) }
}

/**
 * #116 6.3: the free space of the volume a path is on, to tell how much a cleanup gave back. Null when unknown.
 * @param {string} path - an existing directory on the volume.
 * @returns {number|null} bytes.
 */
export function freeBytes(path) {
  try {
    const stats = nodeFs.statfsSync(path)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

/**
 * UI16: what a group's worktree lacks that the main workspace had untracked: `git worktree add` brings tracked files
 * only. A missing hooks directory (`core.hooksPath`, e.g. husky's `.husky/_`) makes git run no hooks at all, so a
 * push silently skips the pre-push gates; missing JavaScript dependencies stop every test. Never throws.
 * @param {string} path - the worktree root.
 * @returns {Promise<{ install: string|null, hooks: string|null }>} the install command to run there, and the hooks directory that is missing.
 */
export async function worktreeSetup(path) {
  let hooks = null
  // With the project's own value, not the /dev/null the plugin's git runs with.
  const hooksPath = await gitAsync(['config', '--get', 'core.hooksPath'], { cwd: path, encoding: 'utf8' }, { keepHooksPath: true }).then(done => done.stdout.trim(), () => '')
  if (hooksPath.length > 0 && !existsSync(resolve(path, hooksPath))) hooks = hooksPath
  let install = null
  if (existsSync(join(path, 'package.json')) && !existsSync(join(path, 'node_modules'))) {
    if (existsSync(join(path, 'pnpm-lock.yaml'))) install = 'pnpm install --frozen-lockfile'
    else if (existsSync(join(path, 'yarn.lock'))) install = 'yarn install --frozen-lockfile'
    else if (existsSync(join(path, 'bun.lockb')) || existsSync(join(path, 'bun.lock'))) install = 'bun install --frozen-lockfile'
    else if (existsSync(join(path, 'package-lock.json'))) install = 'npm ci'
    else install = 'npm install'
  }
  return { install, hooks }
}

/**
 * Undo `createGroupWorktree` after the session could not be opened. Never throws.
 * Runs under the write fence too (L40): the worktree was made by this relayd a moment ago and recorded nowhere
 * a successor could find, so nobody else uses its path or branch, and a relayd that lost its lock while opening
 * the session would otherwise leave them behind.
 * @param {{ cwd: string, path: string, branch: string }} input - the chain workspace and what was created.
 * @returns {Promise<void>} settles when git was asked.
 */
export async function removeGroupWorktree({ cwd, path, branch }) {
  // A link still there: git would delete what it points to. The worktree stays, for a human.
  if (!unlinkDirectories(path) || !(await unlinkOutsideLinks(path)).clear) return
  await git(cwd, ['worktree', 'remove', '--force', path])
  // GitHub #85: on Windows the remove can unregister the worktree and still leave its folder (a handle held on it);
  // the folder was made a moment ago for nothing else, so what is left of it goes too.
  if (existsSync(path)) {
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    await git(cwd, ['worktree', 'prune'])
  }
  await git(cwd, ['branch', '-D', branch])
}

/**
 * GitHub #124 2.1: a submodule checked out in a worktree keeps its commits in the worktree's own git directory, which
 * goes with the worktree. Those no remote has are fetched into the workspace's copy of the submodule, under
 * refs/relay/, before that. Throws, so the worktree stays, when the workspace has no copy to keep them in.
 * @param {{ from: string, to: string, id: string, below?: string }} input - the worktree, the workspace's top, the group's branch, and the submodule both are, for one inside another.
 * @returns {Promise<Array<string>>} the submodules whose commits were brought over.
 */
async function bringSubmoduleCommits({ from, to, id, below = '' }) {
  const listed = await git(from, ['ls-files', '-s', '-z'])
  if (listed.code !== 0) throw new Error(`git ls-files failed in ${from}: ${reason(listed)}`)
  const brought = []
  for (const entry of listed.stdout.split('\0').filter(line => line.startsWith('160000 '))) {
    const folder = entry.slice(entry.indexOf('\t') + 1)
    const name = below + folder
    const source = join(from, folder)
    const target = join(to, folder)
    if (!existsSync(join(source, '.git'))) continue
    const own = await git(source, ['rev-list', '--all', 'HEAD', '--not', '--remotes'])
    if (own.code !== 0) throw new Error(`git rev-list failed in ${source}: ${reason(own)}`)
    const commits = own.stdout.split(/\r?\n/).filter(Boolean)
    if (commits.length > 0) {
      const held = existsSync(join(target, '.git'))
        ? await git(target, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', source, `+HEAD:refs/relay/${id}/HEAD`, `+refs/heads/*:refs/relay/${id}/heads/*`]) : null
      const there = held?.code === 0 ? await git(target, ['cat-file', '--batch-check'], commits.join('\n') + '\n') : null
      if (there?.code !== 0 || / missing$/m.test(there.stdout)) {
        throw new Error(`the submodule ${name} in ${from} has ${commits.length} commit(s) that no remote has, and they could not be kept in the workspace${held === null ? ', which has no copy of it' : held.code === 0 ? '' : `: ${reason(held)}`}; push them from there`)
      }
      brought.push(name)
    }
    brought.push(...await bringSubmoduleCommits({ from: source, to: target, id, below: `${name}/` }))
  }
  return brought
}

/**
 * Remove a merged group's worktree and branch. Plain `worktree remove` (it refuses a dirty tree) and
 * `branch -d` (it refuses a branch that is not merged), so unmerged or uncommitted work is never deleted.
 * @param {{ cwd: string, path: string, branch: string }} input - the chain workspace and what the group made.
 * @returns {Promise<void>} settles when both are gone; throws with git's reason when one is refused.
 */
export async function cleanupGroupWorktree({ cwd, path, branch, rename = renameSync, keepUnmerged = false }) {
  let leftover = null
  let unlinked = []
  let submodules = []
  if (existsSync(join(path, '.git'))) {
    // K37: deleting a worktree with node_modules takes minutes on Windows, and the chain waits meanwhile. Moved
    // aside (a rename in the same folder), git forgets it at once and the folder is deleted afterwards, off the lock.
    // A folder that cannot be moved (a file in it is open) is removed by git as before.
    // `git worktree remove` refuses a worktree with uncommitted changes; the move aside must not lose that guard.
    const status = await git(path, ['status', '--porcelain'])
    if (status.code !== 0 || status.stdout.trim().length > 0) {
      throw new Error(`git worktree remove failed: ${status.code !== 0 ? reason(status) : `${path} has uncommitted changes`}`)
    }
    submodules = await bringSubmoduleCommits({ from: path, to: (await placeOf(cwd))?.root ?? cwd, id: branch.replace(/^relay\//, '') })
    // The links go only now (a worktree kept for its changes keeps them too), and first: neither git nor the deletion
    // afterwards may reach through one. One that will not go keeps the worktree.
    if (!unlinkDirectories(path)) throw new Error(`git worktree remove refused: a directory linked into ${path} could not be unlinked; unlink it there by hand`)
    // #116 9.1 (GitHub #117): links a session made itself are not noted: found by walking the worktree.
    const external = await unlinkOutsideLinks(path)
    unlinked = external.links
    if (!external.clear) throw new Error(`git worktree remove refused: ${path} links outside itself (${external.links.slice(0, 5).join(', ')}) and a link could not be taken out; take it out there by hand`)
    const aside = `${path}.removing-${Date.now()}`
    let moved = false
    try {
      rename(path, aside)
      moved = true
    } catch {
      /* removed in place below */
    }
    if (moved) {
      await git(cwd, ['worktree', 'prune'])
      leftover = aside
    } else {
      const admin = (await git(path, ['rev-parse', '--absolute-git-dir'])).stdout.trim()
      const removed = await git(cwd, ['worktree', 'remove', path])
      // Y04: with a process still in the folder git empties it, forgets the worktree and only then fails on the folder
      // itself: that is a removed worktree with a folder left over. A refusal keeps git's own directory for it.
      if (removed.code !== 0 && (admin === '' || existsSync(admin))) throw new Error(`git worktree remove failed: ${reason(removed)}`)
      // K39: a remove that reports success can leave files behind (pnpm's linked folders): they are deleted afterwards.
      if (existsSync(path)) leftover = path
    }
  } else {
    // K23: removed by hand, or left half-deleted by a remove that failed (Filename too long): git's link is gone,
    // only files may be left. What was in it is on the merged branch, whose `branch -d` below still guards it.
    // GitHub #82 C14: a group not merged (a purge does not know) may hold work nowhere else: its files stay.
    if (existsSync(path) && keepUnmerged && (await branchInHead({ cwd, branch })) === null) {
      throw new Error(`the folder ${path} lost its git link and ${branch} is not merged: its files are kept`)
    }
    if (existsSync(path)) {
      const external = await unlinkOutsideLinks(path)
      unlinked = external.links
      if (!external.clear) throw new Error(`the folder ${path} links outside itself (${external.links.slice(0, 5).join(', ')}) and a link could not be taken out; take it out there by hand`)
      await rm(path, { recursive: true, force: true, maxRetries: 3 })
    }
    await git(cwd, ['worktree', 'prune'])
  }
  const deleted = await git(cwd, ['branch', '-d', branch])
  if (deleted.code !== 0) {
    const error = new Error(`git branch -d failed: ${reason(deleted)}`)
    error.leftover = leftover
    throw error
  }
  return { leftover, unlinked, submodules }
}

/** GitHub #129: files that hold a computer's own settings (.env, appsettings.local.json); those of tools (.claude/) do not count. */

/**
 * claude-longtask-relay #129: a copy of the workspace at its commit, on no branch, for a final run to use beside it: the tracked files,
 * what the worktree settings bring, and the JavaScript dependencies the workspace has installed.
 * @param {{ cwd: string, chainId: string, number: number, worktreeRoot?: string, symlinkDirectories?: string[], wanted?: () => boolean, noted?: (path: string) => Promise<void>, install: (command: string, cwd: string) => Promise<{ exitCode: number|null, outputTail?: string }> }} input - the workspace, the chain, which copy, where worktrees go and which directories are linked in (the settings a group's worktree follows), whether it is still of use, where its path is noted before it exists, and how a command is run.
 * @returns {Promise<{ path: string, cwd: string }>} the copy, and the workspace's place in it; throws when it cannot be made whole.
 */
export async function createCheckCopy({ cwd, chainId, number, install, worktreeRoot, symlinkDirectories = [], wanted = () => true, noted = async () => {} }) {
  const place = await placeOf(cwd)
  if (place === null) throw new Error(`the workspace ${cwd} is not a git repository`)
  const { root, prefix } = place
  // git leaves submodules empty in a new worktree, and the fingerprint knows them by commit only: a check that walks the
  // folders would find nothing to complain of.
  const staged = await git(root, ['ls-files', '--stage'])
  if (staged.code !== 0) throw new Error(`its files could not be listed: ${reason(staged)}`)
  if (/^160000 /m.test(staged.stdout)) throw new Error('the repository has submodules, which a copy would not hold')
  const path = await worktreeTarget(root, worktreeRoot, `-relay-${chainId.replace(/^chain-/, '').slice(0, 8)}-check${number}`)
  // One a relayd that stopped in the middle left behind.
  await removeCheckCopy({ cwd: root, path })
  await noted(path)
  const added = await git(root, ['worktree', 'add', '--detach', path, 'HEAD'])
  try {
    if (added.code !== 0) throw new Error(`git worktree add failed: ${reason(added)}`)
    linkDirectories(root, path, symlinkDirectories)
    await copyIncluded(root, path)
    // Without its local settings a test that skips itself passes here and says nothing of the workspace.
    const ignored = await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ':(glob)**/.env*', ':(glob)**/*.local', ':(glob)**/*.local.*', ':(exclude,glob)**/node_modules/**'])
    if (ignored.code !== 0) throw new Error(`the files git ignores could not be listed: ${reason(ignored)}`)
    const lacking = ignored.stdout.split('\0').filter(file => LOCAL_SETTINGS.test(file) && !existsSync(join(path, file)))
    if (lacking.length > 0) throw new Error(`it lacks ${lacking.slice(0, 5).join(', ')}, which git ignores; name ${lacking.length === 1 ? 'it' : 'them'} in .worktreeinclude to use copies`)
    const listed = await git(root, ['ls-files', '-z', '--', 'package.json', '*/package.json'])
    const folders = listed.stdout.split('\0').filter(Boolean).map(file => posix.dirname(file)).sort((a, b) => a.length - b.length)
    for (const folder of folders) {
      if (!existsSync(join(root, folder, 'node_modules')) || existsSync(join(path, folder, 'node_modules'))) continue
      if (!wanted()) return null
      // Without a lock file of its own a folder may be served by the one above it. An install below a linked dependency
      // folder would write into the workspace's.
      const above = folder === '.' ? ['.'] : ['.', ...folder.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))]
      const linked = above.some((at) => { try { return lstatSync(join(path, at, 'node_modules')).isSymbolicLink() } catch { return false } })
      const command = linked ? null : (await worktreeSetup(join(path, folder))).install
      if (command === null || command === 'npm install') continue
      const ran = await install(command, join(path, folder))
      if (ran.exitCode !== 0) throw new Error(`${command} failed in ${join(path, folder)}: ${String(ran.outputTail ?? '').trim().slice(-300)}`)
    }
  } catch (error) {
    await removeCheckCopy({ cwd: root, path })
    throw error
  }
  return { path, cwd: prefix === '' ? path : resolve(path, prefix) }
}

/**
 * Put a copy back as it was made: a command changed files git tracks, or left new ones. Ignored files (dependencies) stay.
 * @param {string} path - the copy.
 * @returns {Promise<boolean>} whether git did.
 */
export async function resetCheckCopy(path) {
  // A command that deleted the copy's .git leaves git to find a repository above it: that one is not reset.
  if (!existsSync(join(path, '.git'))) return false
  return (await git(path, ['reset', '-q', '--hard'])).code === 0 && (await git(path, ['clean', '-fdq'])).code === 0
}

/**
 * Remove a copy `createCheckCopy` made. One that still links outside itself stays: deleting it would reach through the link.
 * @param {{ cwd: string, path: string }} input - the workspace and the copy.
 * @returns {Promise<void>}
 */
export async function removeCheckCopy({ cwd, path }) {
  const aside = `${basename(path)}.removing-`
  const left = async () => {
    try { return (await readdir(dirname(path))).filter(name => name.startsWith(aside)).map(name => join(dirname(path), name)) } catch { return [] }
  }
  // Only this copy's record: a prune would also drop those of worktrees on a drive that is away.
  const forget = () => git(cwd, ['worktree', 'remove', '--force', path])
  if (!existsSync(path)) {
    // A removal that was cut off: its links were taken out before it was moved aside.
    for (const folder of await left()) await removeFolder(folder)
    await forget()
    return
  }
  if (!unlinkDirectories(path) || !(await unlinkOutsideLinks(path)).clear) throw new Error(`${path} links outside itself and a link could not be taken out`)
  // Moved aside first: deleting its dependencies takes minutes, and the next final run may want the place meanwhile.
  let folder = join(dirname(path), `${aside}${Date.now()}`)
  try { renameSync(path, folder) } catch { folder = path }
  if (folder !== path) await forget()
  const gone = await removeFolder(folder)
  if (folder === path && gone) await forget()
  if (!gone) throw new Error(`${folder} could not be deleted whole (a file in it is open)`)
}

/**
 * K37 / K39: delete a folder a cleanup left, trying again a few times (a file that was open is let go a moment
 * later), and say whether it is really gone.
 * @param {string} path - folder.
 * @param {{ tries?: number, delayMs?: number }} [options] - attempts and the first wait between them.
 * @returns {Promise<boolean>} true when the folder no longer exists.
 */
export async function removeFolder(path, { tries = 4, delayMs = 2000 } = {}) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 2 })
    } catch {
      /* checked below */
    }
    if (!existsSync(path)) return true
    if (attempt + 1 < tries) await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)))
  }
  return !existsSync(path)
}

/**
 * Whether the worktree has changes that are not committed (tracked or new files).
 * @param {string} path - worktree directory.
 * @returns {Promise<boolean>} true when something would be lost by merging only the branch.
 */
export async function worktreeIsDirty(path) {
  const run = await git(path, ['status', '--porcelain'])
  if (run.code !== 0) throw new Error(`git status failed in ${path}: ${reason(run)}`)
  // Tool state (DSH's MemSearch memory folder) changes on its own while a session runs and is not part of the work.
  return run.stdout.split(/\r?\n/).some((line) => {
    if (line.trim().length === 0) return false
    const paths = line.slice(3).split(' -> ').map(entry => entry.replace(/^"|"$/g, ''))
    return paths.some(entry => !isToolState(entry))
  })
}

/**
 * The branch a worktree has checked out (K1).
 * @param {string} path - worktree directory.
 * @returns {Promise<string|null>} short branch name; null on a detached HEAD.
 */
export async function worktreeBranch(path) {
  const run = await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (run.code === 0) return run.stdout.trim()
  if (run.code === 1) return null
  throw new Error(`git symbolic-ref failed in ${path}: ${reason(run)}`)
}

/**
 * Uncommitted changes in the workspace that stand in the way of merging `branch` (L39).
 * A merge that conflicts is aborted, and `git merge --abort` cannot always restore uncommitted changes
 * to the files the merge touches; changes to other files it leaves alone. So only two kinds count:
 * staged changes (git refuses a merge over a changed index) and unstaged changes to a file the branch
 * changed since it left the current branch. Untracked files do not count, nor do the paths in `exclude`
 * (a committed relay truth directory changes as the sessions work).
 * @param {string} cwd - the chain workspace.
 * @param {{ branch: string, exclude?: string[] }} options - the branch to merge; paths, relative to `cwd`, left out.
 * @returns {Promise<{ staged: string[], overlapping: string[] }>} repository-relative paths of each kind.
 */
export async function workspaceChangesInTheWay(cwd, { branch, exclude = [] }) {
  const pathspec = ['--', '.', ...exclude.map(path => `:(exclude)${path}`)]
  const names = async (args) => {
    const run = await git(cwd, args)
    if (run.code !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${reason(run)}`)
    return run.stdout.split(/\r?\n/).filter(Boolean)
  }
  const staged = await names(['diff', '--cached', '--name-only', ...pathspec])
  const unstaged = await names(['diff', '--name-only', ...pathspec])
  if (unstaged.length === 0) return { staged, overlapping: [] }
  // --no-renames: a rename lists both names, so an edit to the old name counts too.
  const touched = new Set(await names(['diff', '--name-only', '--no-renames', `HEAD...${branch}`]))
  return { staged, overlapping: unstaged.filter(path => touched.has(path)) }
}

/**
 * DSH #6 S1: git stops in the middle of a merge on a file whose filter the guard does not run, and leaves the files
 * before it written with nothing to abort. Looked for before the merge starts, by the attributes on both sides (those
 * of `commit` need git 2.40).
 * @param {string} cwd - where the merge would run.
 * @param {string} commit - what it would bring in.
 * @returns {Promise<void>} rejects with the reason when it would stop there.
 */
export async function assertFiltersRun(cwd, commit) {
  const refused = await filtersNotRun('merge', cwd)
  if (refused.length === 0) return
  const place = await placeOf(cwd)
  const changed = place === null ? null : await git(place.root, ['diff', '--name-only', '--no-renames', '--diff-filter=d', '-z', `HEAD...${commit}`])
  if (changed === null || changed.code !== 0 || changed.stdout.length === 0) return
  for (const source of [[], [`--source=${commit}`]]) {
    // -z: path, attribute, value, each ended by a NUL.
    const fields = (await git(place.root, ['check-attr', ...source, '-z', '--stdin', 'filter'], changed.stdout)).stdout.split('\0')
    for (let index = 0; index + 2 < fields.length; index += 3) {
      if (refused.includes(fields[index + 2])) throw new Error(`${filterRefusal(fields[index + 2])} (${fields[index]})`)
    }
  }
}

/**
 * Merge a group's branch into the workspace's current branch with `--no-ff`.
 * A conflict is not resolved: the merge is aborted so the workspace is exactly as it was.
 * Any other refusal (for example local changes the merge would overwrite) also leaves nothing half done.
 * @param {{ cwd: string, branch: string, message: string }} input - where to merge, what, and the commit message.
 * @returns {Promise<{ merged: true, commit: string } | { merged: false, conflict: true, files: Array<string> }>} outcome.
 */
export async function mergeGroupBranch({ cwd, branch, message }) {
  await assertFiltersRun(cwd, branch)
  const run = await git(cwd, ['merge', '--no-ff', '-m', message, branch])
  if (run.code === 0) {
    const head = await git(cwd, ['rev-parse', 'HEAD'])
    return { merged: true, commit: head.stdout.trim() }
  }
  const unmerged = await git(cwd, ['diff', '--name-only', '--diff-filter=U'])
  const files = unmerged.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const merging = await git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  if (merging.code === 0) {
    const aborted = await git(cwd, ['merge', '--abort'])
    if (aborted.code !== 0) throw new Error(`the merge conflicted and git merge --abort failed: ${reason(aborted)}`)
  }
  if (files.length > 0) return { merged: false, conflict: true, files }
  throw new Error(`git merge refused: ${reason(run)}`)
}

/**
 * K26: whether a branch is already part of the workspace's HEAD (merged by hand with git, or never changed).
 * @param {{ cwd: string, branch: string }} input - the workspace and the branch.
 * @returns {Promise<string|null>} HEAD's commit when the branch's tip is an ancestor of it, else null.
 */
export async function branchInHead({ cwd, branch }) {
  const run = await git(cwd, ['merge-base', '--is-ancestor', branch, 'HEAD'])
  if (run.code === 1) return null
  if (run.code !== 0) throw new Error(`git merge-base failed: ${reason(run)}`)
  const head = await git(cwd, ['rev-parse', 'HEAD'])
  if (head.code !== 0) throw new Error(`git rev-parse failed: ${reason(head)}`)
  return head.stdout.trim()
}

/**
 * K46 (GitHub #16): whether `target` already holds what the branch changed, though not its commits (the branch was
 * rebased onto it, say): every file the branch changed since its merge base with `target` reads the same in both.
 * @param {{ cwd: string, branch: string, target: string }} input - workspace, the branch, the commit-ish to look in.
 * @returns {Promise<boolean>} true when nothing the branch changed differs in `target`.
 */
/**
 * GitHub #82 C2: the commit a branch points at, or null.
 * @param {string} cwd - the repository.
 * @param {string} branch - branch name.
 * @returns {Promise<string|null>}
 */
export async function branchTip(cwd, branch) {
  const out = await git(cwd, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])
  return out.code === 0 ? out.stdout.trim() : null
}

export async function branchContentIn({ cwd, branch, target }) {
  const base = await git(cwd, ['merge-base', target, branch])
  if (base.code !== 0) return false
  const changed = await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', base.stdout.trim(), branch])
  const differing = await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', target, branch])
  if (changed.code !== 0 || differing.code !== 0) throw new Error(`git diff failed: ${reason(changed.code !== 0 ? changed : differing)}`)
  const lines = text => new Set(text.split('\n').map(line => line.trim()).filter(line => line.length > 0))
  const touched = lines(changed.stdout)
  return touched.size > 0 && ![...lines(differing.stdout)].some(file => touched.has(file))
}

/**
 * K46 (GitHub #16): the remote branch the workspace follows (its upstream, else origin's default branch) when it
 * already holds the group's work and the workspace is behind it. Merging that ref into the workspace settles a group
 * whose work reached it by another route.
 * @param {{ cwd: string, branch: string }} input - workspace and the group's branch.
 * @returns {Promise<string|null>} the ref, or null.
 */
export async function remoteHoldingBranch({ cwd, branch }) {
  const refs = []
  for (const args of [['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']]) {
    const run = await git(cwd, args)
    if (run.code === 0 && run.stdout.trim().length > 0 && !refs.includes(run.stdout.trim())) refs.push(run.stdout.trim())
  }
  for (const ref of refs) {
    const behind = await git(cwd, ['merge-base', '--is-ancestor', ref, 'HEAD'])
    if (behind.code !== 1) continue
    const ancestor = await git(cwd, ['merge-base', '--is-ancestor', branch, ref])
    if (ancestor.code === 0 || await branchContentIn({ cwd, branch, target: ref })) return ref
  }
  return null
}

/** K46: the workspace's HEAD commit. */
export async function headCommit(cwd) {
  const run = await git(cwd, ['rev-parse', 'HEAD'])
  if (run.code !== 0) throw new Error(`git rev-parse failed: ${reason(run)}`)
  return run.stdout.trim()
}

/**
 * OPT8: the files two commits would conflict on if merged, without touching any worktree or ref (git 2.38+
 * `merge-tree --write-tree`). Empty when they merge cleanly.
 * @param {{ cwd: string, left: string, right: string }} input - repository directory and the two commits or branches.
 * @returns {Promise<Array<string>>} conflicting paths.
 */
export async function mergeTreeConflicts({ cwd, left, right }) {
  const run = await git(cwd, ['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', left, right])
  if (run.code === 0) return []
  if (run.code !== 1) throw new Error(`git merge-tree failed: ${reason(run)}`)
  // The first line is the tree git would write; the conflicted paths follow.
  return [...new Set(run.stdout.split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean))]
}

/**
 * OPT3: the most diff text one relay_diff answer carries; narrower paths get the rest. L27: below the host's inline
 * limit for a tool result (about 50,000 characters), so the host does not cut the answer a second time.
 */
export const DIFF_LIMIT = 40_000

/**
 * OPT3: what changed since a commit, for a review session that has no shell. Without a path: the per-file
 * summary, the commits, and the untracked files; with one: the full diff of that path.
 * @param {{ cwd: string, base: string, path?: string }} input - workspace, start commit, optional path.
 * @returns {Promise<{ text: string, truncated: boolean }>} the diff text, clipped at DIFF_LIMIT.
 */
export async function diffSince({ cwd, base, path }) {
  // Y06: this diff runs in the host process, for a session: never through a program the repository's config names.
  const runs = typeof path === 'string' && path.length > 0
    // --relative: a workspace below the repository root lists its paths the way `-- path` takes them.
    ? [await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--relative', base, '--', path])]
    : [
        await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--relative', '--stat=200', base]),
        await git(cwd, ['log', '--oneline', '-n', '200', `${base}..`]),
        await git(cwd, ['ls-files', '--others', '--exclude-standard']),
      ]
  const failed = runs.find(run => run.code !== 0)
  if (failed !== undefined) throw new Error(`git failed: ${reason(failed)}`)
  const untracked = runs.length === 1 ? '' : runs[2].stdout.split(/\r?\n/).filter(line => line.length > 0 && !isToolState(line)).join('\n')
  const text = runs.length === 1
    ? runs[0].stdout
    : `Changed files since ${base}:\n${runs[0].stdout}\nCommits since ${base}:\n${runs[1].stdout}\nUntracked files:\n${untracked}${untracked.length > 0 ? '\n' : ''}`
  return text.length > DIFF_LIMIT ? { text: text.slice(0, DIFF_LIMIT), truncated: true } : { text, truncated: false }
}

/**
 * OPT22: the files changed since a commit, committed or not, and the untracked ones, as paths relative to cwd.
 * @param {{ cwd: string, base: string }} input - workspace and the base commit.
 * @returns {Promise<Array<string>>} paths, sorted, without duplicates.
 */
export async function changedSince({ cwd, base }) {
  const runs = [
    await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--relative', '--name-only', base]),
    await git(cwd, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard']),
  ]
  const failed = runs.find(run => run.code !== 0)
  if (failed !== undefined) throw new Error(`git failed: ${reason(failed)}`)
  return [...new Set(runs.flatMap(run => run.stdout.split(/\r?\n/)).map(line => line.trim()).filter(line => line.length > 0 && !isToolState(line)))].sort()
}

/**
 * GitHub #79: the files the commits between two revisions changed (not the working tree's own changes).
 * @param {{ cwd: string, from: string, to: string }} input - workspace and the two revisions.
 * @returns {Promise<Array<string>>} paths relative to the repository top.
 */
export async function committedBetween({ cwd, from, to }) {
  const run = await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-ext-diff', from, to])
  if (run.code !== 0) throw new Error(`git failed: ${reason(run)}`)
  return run.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
}

/**
 * codex-relay #8: the files that differ between two commits, relative to the workspace (outside it: not listed). A moved
 * file is named at both places.
 * @param {{ cwd: string, from: string, to: string, exclude?: string }} input - workspace, the two commits, and a folder to
 *   leave out (the truth directory: a commit of it changes no code).
 * @returns {Promise<Array<string>|null>} paths with `/`; null when git cannot tell (a commit is gone).
 */
export async function differsBetween({ cwd, from, to, exclude }) {
  const run = await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--relative', '--no-renames', '--no-ext-diff', from, to])
  const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
  return run.code !== 0 ? null : run.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !isToolState(line) && (skip === '' || !line.startsWith(`${skip}/`)))
}

/**
 * #121 M1: verify.js filesChangedSince for several commits at once and without blocking: what differs from each, committed
 * since or not committed yet, and the untracked files. A file outside the workspace comes as ../path.
 * @param {{ cwd: string, commits: string[], exclude?: string }} input - workspace, the commits, and a folder to leave out.
 * @returns {Promise<Map<string, string[]|null>>} per commit its files; null when git cannot tell (it is gone).
 */
export async function changedSinceEach({ cwd, commits, exclude }) {
  const names = async (...args) => {
    const run = await git(cwd, ['-c', 'core.quotePath=false', ...args]).catch(() => ({ code: 1, stdout: '' }))
    return run.code !== 0 ? null : run.stdout.split(/\r?\n/).filter(line => line.length > 0)
  }
  const place = await placeOf(cwd)
  const untracked = place === null ? null : await names('ls-files', '--others', '--exclude-standard', '--full-name', '--', ':/')
  const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
  const found = new Map()
  for (const commit of new Set(commits)) {
    const differ = untracked === null ? null : await names('diff', '--name-only', '--no-renames', '--no-ext-diff', commit, '--', ':/')
    found.set(commit, differ === null ? null : [...new Set([...differ, ...untracked])]
      .map(file => posix.relative(place.prefix, file))
      .filter(file => !isToolState(file) && (skip === '' || skip.startsWith('..') || !(file === skip || file.startsWith(`${skip}/`)))))
  }
  return found
}

/**
 * claude-longtask-relay #128 5: how many of these files a commit holds.
 * @param {{ cwd: string, commit: string, files: string[] }} input - workspace, the commit, and files relative to the workspace.
 * @returns {Promise<number|null>} the count; null when git cannot tell (or there are too many to ask about).
 */
export async function presentAt({ cwd, commit, files }) {
  const place = files.length > 200 ? null : await placeOf(cwd)
  if (place === null) return null
  const run = await git(cwd, ['ls-tree', '-r', '--name-only', '--full-tree', commit, '--', ...files.map(file => posix.join(place.prefix, file))])
  return run.code !== 0 ? null : run.stdout.split(/\r?\n/).filter(line => line.length > 0).length
}

/**
 * How many commits the group's branch has beyond the commit it was cut from.
 * @param {{ cwd: string, base: string, branch: string, outside?: string }} input - workspace, the base commit, the branch, and a commit-ish whose commits are not counted (#116 8.8).
 * @returns {Promise<number>} commit count.
 */
export async function branchCommitCount({ cwd, base, branch, outside }) {
  const run = await git(cwd, ['rev-list', '--count', `${base}..${branch}`, ...(outside === undefined ? [] : [`^${outside}`])])
  if (run.code !== 0) throw new Error(`git rev-list failed: ${reason(run)}`)
  return Number.parseInt(run.stdout.trim(), 10)
}

/**
 * Run a git command that takes the index lock; when another git process holds it, try once more shortly after.
 * @param {string} cwd - where to run.
 * @param {string[]} args - git arguments.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} the run.
 */
async function gitWithIndex(cwd, args) {
  const run = await git(cwd, args)
  if (run.code === 0 || !/index\.lock/.test(run.stderr)) return run
  await new Promise(resolve => setTimeout(resolve, 500))
  return git(cwd, args)
}

/**
 * Commit the given paths and nothing else, for the truth directory of a finished chain (L32).
 * `git commit -- <paths>` takes only those paths: whatever else the person staged stays staged.
 * Not a repository, nothing changed, the anchor gone, or every path ignored is an outcome rather than an error.
 * @param {{ cwd: string, paths: Array<string>, message: string, anchor?: string }} input - workspace, paths relative to it,
 *   commit message; `anchor`, one of the paths that must still exist when git is about to run, or nothing is committed
 *   (L35: a chain moved to the trash meanwhile must not be committed as deleted).
 * @returns {Promise<{ committed: true, commit: string } | { committed: false, reason: string }>} outcome.
 */
export async function commitPaths({ cwd, paths, message, anchor }) {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { committed: false, reason: 'not a git repository' }
  // L36: a path the person's own ignore rules leave out is theirs to leave out, not an error each time.
  // -z (which needs --stdin): paths come back unquoted, so a non-ASCII name still matches.
  const ignored = await git(cwd, ['check-ignore', '-z', '--stdin'], paths.map(path => `${path}\0`).join(''))
  const skipped = new Set(ignored.code === 0 ? ignored.stdout.split('\0').filter(Boolean).map(path => path.replace(/\\/g, '/')) : [])
  if (anchor !== undefined && !existsSync(resolve(cwd, anchor))) return { committed: false, reason: 'gone' }
  // A path deleted meanwhile is not committed as a deletion; no paths would make `git commit --` take everything staged.
  const kept = paths.filter(path => !skipped.has(path.replace(/\\/g, '/')) && existsSync(resolve(cwd, path)))
  if (kept.length === 0) return { committed: false, reason: skipped.size > 0 ? 'ignored' : 'no paths' }
  const added = await gitWithIndex(cwd, ['add', '--', ...kept])
  if (added.code !== 0) throw new Error(`git add failed: ${reason(added)}`)
  const staged = await git(cwd, ['diff', '--cached', '--quiet', '--', ...kept])
  if (staged.code === 0) return { committed: false, reason: 'nothing to commit' }
  const run = await gitWithIndex(cwd, ['commit', '-q', '-m', message, '--', ...kept])
  if (run.code !== 0) throw new Error(`git commit failed: ${reason(run)}`)
  const head = await git(cwd, ['rev-parse', 'HEAD'])
  return { committed: true, commit: head.stdout.trim() }
}

// Only inspect registered checkouts; persisted chain data is not a directory allowlist.
export async function registeredWorktrees(cwd) {
  const result = await git(cwd,['worktree','list','--porcelain','-z'])
  if (result.code !== 0) throw new Error('无法核对 Git 工作树')
  return new Set(result.stdout.split('\0').filter(line=>line.startsWith('worktree ')).map(line=>resolve(line.slice(9))))
}
