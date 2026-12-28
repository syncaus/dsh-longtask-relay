/**
 * GitHub #48: whether a chain's commits reached the remote: its branch, how far it is ahead of and behind its upstream
 * (as of the last fetch), or that it has no upstream at all. Asked of git in the background and kept for a minute, so
 * relay_status and the panel never wait for git. And the repository's pre-push hook, which the chain's checks should
 * cover so its commits do not fail at the human's push.
 */
import { gitFile, gitSync, withoutRepository } from './git.js'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

/** How long an answer is used before git is asked again. */
const KEEP_MS = 60_000

const run = (cwd, args, timeoutMs, start) => new Promise((done) => {
  let settled = false
  let timer
  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    done(result)
  }
  let child
  try {
    // DSH #6 L1: git's own words tell "no upstream" from a failure below, so they are asked for in English.
    child = start(args, { cwd, encoding: 'utf8', timeout: timeoutMs, env: { ...withoutRepository(process.env), LC_ALL: 'C' } }, (error, stdout, stderr) => finish({
      ok: error === null || error === undefined,
      stdout: String(stdout ?? '').trim(),
      error,
      stderr: String(stderr ?? ''),
    }))
  } catch (error) {
    // P34: a guarded git starter can refuse synchronously (an unresolvable include path, say): it is unknown, not a throw.
    finish({ ok: false, stdout: '', error, stderr: String(error?.message ?? '') })
    return
  }
  // A query that has not answered in time is unknown; kill it and answer the caller instead of hanging on it.
  // F28: a start seam (or a callback called synchronously) may already have finished above: no timer is armed then,
  // so nothing stays scheduled to kill a child that has ended (which held the test process open for the whole timeout).
  if (!settled) {
    timer = setTimeout(() => {
      try { child?.kill?.() } catch { /* already gone */ }
      finish({ ok: false, stdout: '', error: Object.assign(new Error('git query timed out'), { code: 'ETIMEDOUT' }), stderr: '', timedOut: true })
    }, timeoutMs)
  }
})

/** The push state when git could not answer (failure or timeout): unknown, not "nothing to push" or "no upstream". */
const unknownState = () => ({ branch: null, upstream: null, ahead: null, behind: null, unknown: true })

/** Whether a failed git query merely means the folder is outside any repository. */
const outsideRepository = result => Number(result.error?.code) === 128 && /not a git repository/i.test(result.stderr)

/** Whether git's failure answering `@{upstream}` means the branch genuinely has no upstream configured. */
const noUpstream = result => Number(result.error?.code) === 128
  && /no upstream configured|no such remote|not stored as a remote-tracking branch|does not point to a branch/i.test(result.stderr)

/**
 * Ask git where a workspace's branch stands.
 * @param {string} cwd - workspace.
 * @param {{ timeoutMs?: number, start?: typeof gitFile }} [seams] - how long one git query may take and what starts it.
 * @returns {Promise<{ branch: string|null, upstream: string|null, ahead: number, behind: number, unknown?: boolean }|null>} null outside a repository; `unknown: true` when git failed or timed out.
 */
export async function askPush(cwd, { timeoutMs = 15_000, start = gitFile } = {}) {
  const query = args => run(cwd, args, timeoutMs, start)
  const branch = await query(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branch.ok) return outsideRepository(branch) ? null : unknownState()
  if (branch.stdout === '') return unknownState()
  if (branch.stdout === 'HEAD') return { branch: null, upstream: null, ahead: 0, behind: 0 }
  const name = branch.stdout
  const upstream = await query(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (!upstream.ok) return noUpstream(upstream) ? { branch: name, upstream: null, ahead: 0, behind: 0 } : unknownState()
  if (upstream.stdout === '') return { branch: name, upstream: null, ahead: 0, behind: 0 }
  const counts = await query(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
  if (!counts.ok) return unknownState()
  const parts = counts.stdout.split(/\s+/)
  if (parts.length !== 2 || !parts.every(part => /^\d+$/.test(part))) return unknownState()
  const [behind, ahead] = parts.map(Number)
  return { branch: name, upstream: upstream.stdout, ahead, behind }
}

/**
 * The push state as one line, for relay_status and the wrap-up.
 * @param {{ branch: string|null, upstream: string|null, ahead: number, behind: number, unknown?: boolean }|null} push - the state.
 * @returns {string|null} the line, null when it is not known.
 */
export function pushLine(push) {
  if (push == null || push.unknown === true) return null
  if (push.branch === null) return 'detached HEAD: these commits are on no branch and cannot be pushed as they are'
  if (push.upstream === null) return `branch ${push.branch} has no upstream: none of its commits are pushed`
  const behind = push.behind > 0 ? `, ${push.behind} behind` : ''
  return push.ahead > 0
    ? `branch ${push.branch}: ${push.ahead} commit(s) not pushed to ${push.upstream}${behind} (as of the last fetch)`
    : `branch ${push.branch}: nothing left to push to ${push.upstream}${behind} (as of the last fetch)`
}

/**
 * Push states by workspace, asked in the background.
 * @param {{ ask?: typeof askPush, now?: () => number }} [seams] - test seams.
 */
export function createPushStates({ ask = askPush, now = Date.now } = {}) {
  const known = new Map()
  return {
    /**
     * The last answer for a workspace, asking again in the background when it is old or missing.
     * @param {string} cwd - workspace.
     * @returns {object|null} the state, null until git answered or outside a repository.
     */
    of(cwd) {
      if (typeof cwd !== 'string' || cwd.length === 0) return null
      const entry = known.get(cwd)
      // A failed query is not kept for the minute a good answer is: the next look asks git again.
      if (entry === undefined || (entry.pending !== true && (entry.ok === false || now() - entry.at > KEEP_MS))) {
        const next = { state: entry?.state ?? null, at: entry?.at ?? 0, pending: true, ok: entry?.ok ?? true }
        known.set(cwd, next)
        const failed = () => { known.set(cwd, { state: null, at: now(), pending: false, ok: false }) }
        ask(cwd).then((state) => {
          if (state?.unknown === true) failed()
          else known.set(cwd, { state: state ?? null, at: now(), pending: false, ok: true })
        }, failed)
      }
      return known.get(cwd).state
    },
  }
}

/**
 * The repository's pre-push hook, if it has one that runs: core.hooksPath's, else .husky's (husky sets hooksPath to
 * .husky/_, whose pre-push calls .husky/pre-push), else .git/hooks/pre-push.
 * @param {string} cwd - workspace.
 * @returns {string|null} its path relative to the workspace (absolute when outside it), null when there is none.
 */
export function prePushHook(cwd) {
  const git = (args) => {
    try {
      // Where the hooks are is read as the repository says (keepHooksPath); nothing here runs one.
      return gitSync(args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }, { keepHooksPath: true }).trim()
    } catch {
      return ''
    }
  }
  const top = git(['rev-parse', '--show-toplevel'])
  if (top === '') return null
  const candidates = []
  const hooksPath = git(['config', '--get', 'core.hooksPath'])
  if (hooksPath !== '') {
    const dir = isAbsolute(hooksPath) ? hooksPath : resolve(top, hooksPath)
    // husky 9 points hooksPath at .husky/_, whose hooks only call the one the project wrote in .husky.
    if (/[\\/]\.husky[\\/]_$/.test(dir)) candidates.push(join(dir, '..', 'pre-push'))
    candidates.push(join(dir, 'pre-push'))
  } else {
    const gitPath = git(['rev-parse', '--git-path', 'hooks/pre-push'])
    if (gitPath !== '') candidates.push(resolve(cwd, gitPath))
  }
  const found = candidates.find(path => {
    try {
      return existsSync(path) && readFileSync(path, 'utf8').trim().length > 0
    } catch {
      return false
    }
  })
  if (found === undefined) return null
  const rel = relative(resolve(cwd), found)
  return (rel.startsWith('..') || isAbsolute(rel) ? found : rel).split('\\').join('/')
}
