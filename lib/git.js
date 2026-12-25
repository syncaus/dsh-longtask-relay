/**
 * Every git the plugin runs goes through here (review of 1.15.0, M29). The plugin runs git in the host process, outside
 * any session's sandbox and with the host's credentials, while a session may write the repository's config and hooks:
 * a `core.fsmonitor` program, a hook (post-checkout, post-merge, pre-commit) or a submodule's `diff.external` named
 * there would run with them. So no hook and no fsmonitor runs; `-c` settings reach the git a submodule runs too
 * (GIT_CONFIG_PARAMETERS). Callers keep away from `--submodule=diff`, which hands the diff to the submodule's own config.
 * test/unit/v05.test.mjs scans lib/ and index.js for a git started anywhere else.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'

/** The switches in front of every git command line. */
export const GIT_GUARD = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'])

/**
 * How many git processes were started, by kind: what test/unit/v02.test.mjs counts (a git run synchronously holds the
 * host's event loop until it ends).
 */
export const gitCounts = { sync: 0, async: 0 }

/**
 * claude-longtask-relay #127 15: git sets these for a hook or a `rebase --exec` it runs, and they win over the folder a
 * git runs in. Handed on from a host started there, a `git init --bare` or `git config` of a test in its own folder
 * changes that repository instead: a chain's workspace was found with core.bare = true.
 */
const REPOSITORY_NAMES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE', 'GIT_PREFIX'])

/** The names of the variables of `env` that name one repository. */
export const repositoryNames = env => Object.keys(env).filter(name => REPOSITORY_NAMES.has(name.toUpperCase()))

/** An environment without the variables that name one repository. */
export const withoutRepository = env => Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_NAMES.has(name.toUpperCase())))

/** The options every git starts with; a caller that names an index itself passes its own `env`. */
const started = options => ({ windowsHide: true, env: withoutRepository(process.env), ...options })

/**
 * The command line after `git`. `keepHooksPath` leaves the repository's core.hooksPath readable for the two questions
 * that ask where its hooks are (`config --get core.hooksPath`, `rev-parse --git-path hooks/...`): neither runs one.
 */
function guarded(args, keepHooksPath) {
  return keepHooksPath ? ['-c', 'core.fsmonitor=false', ...args] : [...GIT_GUARD, ...args]
}

/** execFileSync('git', ...), guarded. */
export function gitSync(args, options = {}, { keepHooksPath = false } = {}) {
  gitCounts.sync += 1
  return execFileSync('git', guarded(args, keepHooksPath), started(options))
}

/** spawnSync('git', ...), guarded: a non-zero exit is data (`status`), not an exception. */
export function gitSpawnSync(args, options = {}) {
  gitCounts.sync += 1
  return spawnSync('git', guarded(args, false), started(options))
}

/** execFile('git', ...), guarded; returns the child process. */
export function gitFile(args, options, callback, { keepHooksPath = false } = {}) {
  gitCounts.async += 1
  return execFile('git', guarded(args, keepHooksPath), started(options), callback)
}

/**
 * Git without holding the event loop: resolves `{ stdout, stderr }` on exit 0, rejects with the error (its `code`,
 * `stdout`, `stderr`) otherwise, as util.promisify(execFile) does.
 */
export function gitAsync(args, options = {}, guard = {}) {
  return new Promise((done, fail) => {
    const child = gitFile(args, options, (error, stdout, stderr) => {
      if (error) fail(Object.assign(error, { stdout, stderr }))
      else done({ stdout, stderr })
    }, guard)
    if (options.input !== undefined) child.stdin.end(options.input)
  })
}
