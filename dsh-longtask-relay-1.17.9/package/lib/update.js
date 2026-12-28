/**
 * Plugin self-update for a `link:`-installed bundle.
 *
 * The plugin lives inside a git working tree, so "latest" means the upstream
 * branch of that repository. Nothing here talks to a registry: the same git
 * binary and credentials the user already uses decide what is newer.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitAsync } from './git.js'

/** This package's directory, the default subject of every check. */
export const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Preserve a diagnostic from any failure. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Run git with a bounded wall clock. */
function git(cwd, args, timeout = 20_000) {
  return gitAsync(args, { cwd, timeout }, { keepCredentials: true })
}

/**
 * L21: the plugin's own working tree, `.git` at the package directory itself. A `.git` further up belongs to another
 * project the plugin was put inside; an update must not pull that project.
 */
export function findRepoRoot(from) {
  return existsSync(join(from, '.git')) ? from : undefined
}

/** L21: the working tree of another project the package sits inside, named so the panel can say why it does not update. */
export function enclosingRepo(from) {
  let dir = dirname(from)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Why a package without its own working tree cannot update itself. */
function notOwnRepo(at) {
  const outer = enclosingRepo(at)
  return outer === undefined
    ? { reason: 'not-git', message: 'this package is not inside a git working tree' }
    : { reason: 'foreign-repo', repoRoot: outer, message: `this package sits inside another project's working tree (${outer}); updating would pull that project` }
}

/** The one background ref refresh this process runs at a time. */
let refreshing = null

/**
 * Refresh the upstream refs without making a caller wait; failures are silent
 * because the comparison falls back to the refs already on disk.
 * @param {string} root - repository root.
 * @returns {Promise<void>} settles when the fetch ends.
 */
function refreshRefs(root) {
  if (refreshing !== null) return refreshing
  refreshing = git(root, ['fetch', '--quiet'], 8_000)
    .catch(() => null)
    .finally(() => { refreshing = null })
  return refreshing
}

/** The manifest version at one directory, or null. */
export function readVersion(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/** The host's own compatibility check. A test seam; undefined where the host has none. */
export const HOST = {
  evaluate: async (manifest) => {
    const { evaluatePluginCompatibility } = await import('@deepseek-ai/dsh-app-boot')
    return evaluatePluginCompatibility(manifest)
  },
}

/**
 * DSH #6 U1: the DSH the upstream version asks for, when the running one is not it: pulled, the plugin would not load.
 * @param {object} manifest - the upstream package.json.
 * @returns {Promise<{ requires: string, runtimeVersion: string }|undefined>} undefined when it fits, or the host cannot say.
 */
async function unmetHost(manifest) {
  try {
    const issue = await HOST.evaluate(manifest)
    return issue === undefined || issue.exempted === true ? undefined : { requires: Object.values(issue.requirements).join(', '), runtimeVersion: issue.runtimeVersion }
  } catch {
    return undefined
  }
}

/**
 * Compare this package with its upstream branch.
 * @param {string} [at] - package directory; defaults to this package.
 * @param {{ wait?: boolean }} [options] - `wait` also awaits the background fetch.
 * @returns {Promise<object>} update facts; `reason` says why a check failed.
 */
export async function checkPluginUpdate(at = packageDir, options = {}) {
  const currentVersion = readVersion(at)
  const root = findRepoRoot(at)
  if (root === undefined) return { available: false, ...notOwnRepo(at), currentVersion }
  try {
    const { stdout: branch } = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const { stdout: upstreamOut } = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    const upstream = upstreamOut.trim()
    // One background fetch per process: the comparison below uses the refs
    // already on disk so the panel never waits on a slow remote, and the next
    // open sees the refreshed refs.
    refreshRefs(root)
    if (options?.wait === true && refreshing !== null) await refreshing
    const { stdout: behindOut } = await git(root, ['rev-list', '--count', `HEAD..${upstream}`])
    const { stdout: aheadOut } = await git(root, ['rev-list', '--count', `${upstream}..HEAD`])
    const { stdout: statusOut } = await git(root, ['status', '--porcelain'])
    const behind = Number.parseInt(behindOut.trim(), 10)
    const ahead = Number.parseInt(aheadOut.trim(), 10)
    let latestVersion = currentVersion
    let incompatible
    try {
      const { stdout: manifest } = await git(root, ['show', `${upstream}:package.json`])
      latestVersion = JSON.parse(manifest).version ?? currentVersion
      if (behind > 0) incompatible = await unmetHost(JSON.parse(manifest))
    } catch {
      /* an upstream without this package keeps the local version */
    }
    return {
      available: behind > 0 && incompatible === undefined,
      reason: 'ok',
      ...(incompatible === undefined ? {} : { incompatible }),
      fetchPending: refreshing !== null,
      currentVersion,
      latestVersion,
      behind,
      ahead,
      dirty: statusOut.trim().length > 0,
      branch: branch.trim(),
      upstream,
      repoRoot: root,
    }
  } catch (error) {
    return { available: false, reason: 'git-error', currentVersion, message: messageOf(error) }
  }
}

/**
 * Fast-forward this package to its upstream branch.
 * It refreshes the refs itself, so a just-pushed upstream commit is seen
 * even when the background check has not finished fetching. A version that does not run on this DSH is not pulled.
 * @param {string} [at] - package directory; defaults to this package.
 * @returns {Promise<object>} whether the tree changed and the new version.
 */
export async function applyPluginUpdate(at = packageDir) {
  const root = findRepoRoot(at)
  if (root === undefined) return { ok: false, ...notOwnRepo(at) }
  try {
    const { stdout: statusOut } = await git(root, ['status', '--porcelain'])
    if (statusOut.trim().length > 0) {
      return { ok: false, reason: 'dirty', message: 'the working tree has local changes' }
    }
  } catch (error) {
    return { ok: false, reason: 'git-error', message: messageOf(error) }
  }
  const before = readVersion(at)
  let previousCommit
  let commit
  try {
    // M45: the commit to go back to when the pulled code does not load.
    previousCommit = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim()
    await git(root, ['fetch', '--quiet'], 60_000)
    let manifest
    try { manifest = JSON.parse((await git(root, ['show', '@{u}:package.json'])).stdout) } catch { /* the merge says what is wrong */ }
    const incompatible = manifest === undefined ? undefined : await unmetHost(manifest)
    if (incompatible !== undefined) {
      return { ok: false, reason: 'incompatible', incompatible, latestVersion: manifest.version, message: `version ${manifest.version} needs DSH ${incompatible.requires}; this is ${incompatible.runtimeVersion}`, previousCommit, repoRoot: root }
    }
    await git(root, ['merge', '--ff-only', '@{u}'], 60_000)
    commit = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim()
  } catch (error) {
    return { ok: false, reason: 'pull-failed', message: messageOf(error), previousCommit, repoRoot: root }
  }
  const after = readVersion(at)
  // Code changed upstream without a version bump still needs a reload: commits decide, not versions.
  return {
    ok: true,
    upToDate: commit === previousCommit,
    previousVersion: before,
    version: after,
    previousCommit,
    commit,
    repoRoot: root,
    reloadRequired: commit !== previousCommit,
  }
}
