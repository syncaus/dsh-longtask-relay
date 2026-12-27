/**
 * Ending a command with everything it started, on Windows.
 *
 * GitHub #127 16: `taskkill /T` ends the processes there are when it looks. Git Bash starts a program suspended and then
 * lets it go; a bash that is ended in between leaves a program that never runs and never ends (one thread, no CPU time).
 * A few dozen were found after a day of test runs. So what the ended processes had still started is looked up once more.
 */

import { execFile, spawnSync } from 'node:child_process'

/** The PowerShell that ends what `pids` started between `since` and `at` and is still there. Not detached: without a console it runs nothing. */
const sweep = (pids, since, at) => ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(since)}).LocalDateTime
$at = [DateTimeOffset]::FromUnixTimeMilliseconds(${at}).LocalDateTime
Get-CimInstance Win32_Process | Where-Object { @(${pids.join(',')}) -contains $_.ParentProcessId -and $_.CreationDate -ge $since -and $_.CreationDate -le $at } | ForEach-Object { taskkill /T /F /PID $_.ProcessId }`]]

/**
 * The pids a taskkill names, in any language: each line has the ended process and its parent. The parent of the root is
 * this process, whose other children (sessions, other commands) are none of it.
 */
const named = (pids, output) => [...new Set([...pids, ...(String(output ?? '').match(/\d+/g) ?? []).map(Number)])].filter(id => Number.isSafeInteger(id) && id > 4 && id !== process.pid)

/** A taskkill that cannot start (System32 off PATH): the processes themselves, at least. */
const endAlone = (pids) => { for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }

/**
 * End child processes of this one and all they started (Windows).
 * @param {Array<number>} pids - the children.
 * @param {{ since: number, wait?: boolean, missing?: (error: Error) => void, failed?: (error: Error) => void }} options - since: when the first of them was started, so that nothing an
 *   earlier holder of a pid left is touched; wait: return when it is done, for a process that is exiting itself; missing: hears that
 *   taskkill could not start, so only the processes themselves were ended; failed: hears an asynchronous taskkill/sweep failure
 *   after the processes themselves were force-ended. Non-wait returns a promise that settles when cleanup was attempted.
 */
export function endTrees(pids, { since, wait = false, missing = () => {}, failed = () => {} }) {
  if (pids.length === 0) return wait ? undefined : Promise.resolve()
  const args = ['/T', '/F', ...pids.flatMap(pid => ['/PID', String(pid)])]
  if (wait) {
    const run = spawnSync('taskkill', args, { windowsHide: true, encoding: 'latin1', timeout: 10_000 })
    if (run.error?.code === 'ENOENT') { missing(run.error); return endAlone(pids) }
    spawnSync(...sweep(named(pids, run.stdout), since, Date.now()), { windowsHide: true, stdio: 'ignore', timeout: 10_000 })
  } else {
    return new Promise((resolve) => {
      execFile('taskkill', args, { windowsHide: true, encoding: 'latin1' }, (error, stdout) => {
        if (error?.code === 'ENOENT') {
          endAlone(pids)
          missing(error)
          resolve()
          return
        }
        if (error) {
          endAlone(pids)
          failed(error)
        }
        execFile(...sweep(named(pids, stdout), since, Date.now()), { windowsHide: true, timeout: 10_000 }, (sweepError) => {
          if (sweepError && sweepError.code !== 'ENOENT' && !error) failed(sweepError)
          resolve()
        })
      })
    })
  }
}
