/**
 * GitHub #50: whether the issues a deferred source item points to (its `ref`) are closed as done, asked of GitHub with
 * `gh` in the background and kept for a while: the status line reads the last answer and never waits for one. No
 * answer yet, no `gh`, or a ref that names no issue counts as not closed, as before.
 */
import { execFile } from 'node:child_process'

/** How long an answer is used before it is asked again. */
const KEEP_MS = 10 * 60_000

/**
 * The issues a ref names: `#123` (the workspace's own repository) or a GitHub issue URL.
 * @param {string} ref - where a deferred item is done instead.
 * @returns {Array<{ repo: string|null, number: number }>} the issues, none when it names none.
 */
export function issueRefs(ref) {
  const text = String(ref ?? '')
  const found = []
  for (const match of text.matchAll(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/g)) found.push({ repo: match[1], number: Number(match[2]) })
  const bare = text.replace(/https?:\/\/\S+/g, ' ')
  for (const match of bare.matchAll(/(?:^|[^\w&/])#(\d+)\b/g)) found.push({ repo: null, number: Number(match[1]) })
  return found
}

/** Ask `gh` how one issue stands: 'done' (closed as completed, or closed with no reason given), 'open' or 'not-planned'. */
function askGh(cwd, { repo, number }) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['issue', 'view', String(number), ...(repo === null ? [] : ['-R', repo]), '--json', 'state,stateReason'], { cwd, timeout: 20_000, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error)
      try {
        const answer = JSON.parse(stdout)
        resolve(answer.state === 'CLOSED' ? (answer.stateReason === 'NOT_PLANNED' ? 'not-planned' : 'done') : 'open')
      } catch (parseError) {
        reject(parseError)
      }
    })
  })
}

/**
 * Issue states by workspace and issue, asked in the background.
 * @param {{ ask?: (cwd: string, issue: { repo: string|null, number: number }) => Promise<string>, now?: () => number }} [seams] - test seams.
 */
export function createIssueStates({ ask = askGh, now = Date.now } = {}) {
  const known = new Map()
  const lookup = (cwd, issue) => {
    const key = `${cwd}\n${issue.repo ?? ''}#${issue.number}`
    const entry = known.get(key)
    if (entry === undefined || (entry.pending !== true && now() - entry.at > KEEP_MS)) {
      const next = { state: entry?.state ?? null, at: entry?.at ?? 0, pending: true }
      known.set(key, next)
      ask(cwd, issue).then(state => { known.set(key, { state, at: now(), pending: false }) }, () => { known.set(key, { state: next.state, at: now(), pending: false }) })
    }
    return known.get(key).state
  }
  return {
    /**
     * Whether every issue a ref names is closed as done, by the last answer (asking again in the background when it is old).
     * @param {string} cwd - the workspace (its repository answers `#123`).
     * @param {string} ref - the deferred item's ref.
     * @returns {boolean} true only when the ref names issues and all are known to be done.
     */
    closed(cwd, ref) {
      const issues = issueRefs(ref)
      if (issues.length === 0 || typeof cwd !== 'string' || cwd.length === 0) return false
      return issues.map(issue => lookup(cwd, issue)).every(state => state === 'done')
    },
  }
}
