/**
 * GitHub #48: whether a chain's commits reached the remote: its branch, how far it is ahead of and behind its upstream
 * (as of the last fetch), or that it has no upstream at all. Asked of git in the background and kept for a minute, so
 * relay_status and the panel never wait for git. And the repository's pre-push hook, which the chain's checks should
 * cover so its commits do not fail at the human's push.
 */
import { gitFile, gitSync } from './git.js'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

/** How long an answer is used before git is asked again. */
const KEEP_MS = 60_000

const run = (cwd, args) => new Promise((done) => {
  gitFile(args, { cwd, encoding: 'utf8', timeout: 15_000 }, (error, stdout) => done(error ? null : stdout.trim()))
})

/**
 * Ask git where a workspace's branch stands.
 * @param {string} cwd - workspace.
 * @returns {Promise<{ branch: string|null, upstream: string|null, ahead: number, behind: number }|null>} null outside a repository.
 */
export async function askPush(cwd) {
  const branch = await run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === null) return null
  if (branch === 'HEAD') return { branch: null, upstream: null, ahead: 0, behind: 0 }
  const upstream = await run(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upstream === null || upstream === '') return { branch, upstream: null, ahead: 0, behind: 0 }
  const counts = await run(cwd, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
  const [behind, ahead] = (counts ?? '').split(/\s+/).map(Number)
  return { branch, upstream, ahead: Number.isFinite(ahead) ? ahead : 0, behind: Number.isFinite(behind) ? behind : 0 }
}

/**
 * The push state as one line, for relay_status and the wrap-up.
 * @param {{ branch: string|null, upstream: string|null, ahead: number, behind: number }|null} push - the state.
 * @returns {string|null} the line, null when it is not known.
 */
export function pushLine(push) {
  if (push == null) return null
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
      if (entry === undefined || (entry.pending !== true && now() - entry.at > KEEP_MS)) {
        const next = { state: entry?.state ?? null, at: entry?.at ?? 0, pending: true }
        known.set(cwd, next)
        ask(cwd).then(state => { known.set(cwd, { state, at: now(), pending: false }) }, () => { known.set(cwd, { state: next.state, at: now(), pending: false }) })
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
