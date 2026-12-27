/**
 * P5: tell a person who is not at the window that a chain waits for them: a webhook, a command, or both.
 *
 * The same notice (same key) is sent at most once per `DEDUPE_MS`; a failed send is a warning, never an error
 * of what caused it.
 */
import { spawn } from 'node:child_process'
import { endTrees } from './end-tree.js'

/** How long the same notice stays quiet after it went out. */
export const DEDUPE_MS = 30 * 60_000
/** How long a notify command may run before it is stopped. */
const COMMAND_TIMEOUT_MS = 60_000
/** How long a stopped command gets to go on SIGTERM, and how long a tree cleanup is waited for before delivery is released. */
const KILL_GRACE_MS = 2_000
/** A Feishu / Lark custom bot webhook. */
const FEISHU_BOT = /^https:\/\/open\.(feishu\.cn|larksuite\.com|larkoffice\.com)\/open-apis\/bot\//
/**
 * M41: cmd.exe expands any `%…%` variable reference on its command line before the line is parsed, an `&` in the text
 * runs; the substring/replacement forms (`%RELAY_NOTICE_TEXT:~0,120%`, `%RELAY_NOTICE_TEXT:a=b%`) count as much as `%RELAY_NOTICE_TEXT%`.
 */
const CMD_EXPANSION = /%[^%\r\n]*?RELAY_NOTICE_[^%\r\n]*?%/i

/**
 * M41: why a notify command must not name a notice variable on its command line (cmd.exe expands it into the line).
 * @param {string} command - the notifyCommand setting.
 * @returns {string|null} the warning, or null when the command is fine.
 */
export function noticeCommandWarning(command) {
  const found = CMD_EXPANSION.exec(String(command ?? ''))
  if (found === null) return null
  // The command itself is a credential: name the rule and its examples, never echo what was configured.
  return '通知命令在命令行里直接引用了通知变量（%RELAY_NOTICE_TEXT%），子串、替换写法（%RELAY_NOTICE_TEXT:~0,120%、%RELAY_NOTICE_TEXT:a=b%）也一样：Windows 的 cmd 会先把变量展开进命令行再解析，正文里的 & 后面会被当命令执行，所以 Windows 上插件不执行这条命令。改成调用一个脚本，在脚本里读环境变量（PowerShell 用 $env:RELAY_NOTICE_TEXT，node 用 process.env.RELAY_NOTICE_TEXT）'
}

/**
 * @param {{ config: () => { notifyWebhook?: string, notifyCommand?: string }, warn: (text: string) => void, info?: (text: string) => void, fetchImpl?: typeof fetch, spawnImpl?: typeof spawn, now?: () => number, platform?: string, commandTimeoutMs?: number, killGraceMs?: number, killImpl?: (pid: number, signal: string) => void, endTreesImpl?: typeof endTrees }} options - where notices go; info logs what went out and what was held back (GitHub #35); platform decides the shell (M41); the grace and kill seams are for tests.
 * @returns {{ notify: (notice: { key: string, kind: string, chainId: string|null, title: string, text: string }) => Promise<boolean>, deliver: (notice: object) => Promise<'sent'|'failed'|'off'|'held'> }} the notifier;
 *   notify resolves true when something was sent; deliver says how it went: sent (a channel took it), failed (every channel
 *   failed: worth sending again), off (no channel set), held (the same notice went out lately).
 */
export function createNotifier({ config, warn, info = () => {}, fetchImpl = fetch, spawnImpl = spawn, now = Date.now, commandTimeoutMs = COMMAND_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, platform = process.platform, killImpl = (pid, signal) => process.kill(pid, signal), endTreesImpl = endTrees }) {
  const sent = new Map()
  const notifier = {
    async notify(notice) {
      const outcome = await notifier.deliver(notice)
      return outcome === 'sent'
    },
    async deliver(notice) {
      const settings = config() ?? {}
      const on = settings.notifyEnabled !== false
      const webhook = on ? settings.notifyWebhook ?? '' : ''
      const command = on ? settings.notifyCommand ?? '' : ''
      if (webhook === '' && command === '') return 'off'
      const at = now()
      for (const [key, time] of sent) if (at - time >= DEDUPE_MS) sent.delete(key)
      const what = `${notice.kind} ${notice.chainId ?? '-'}`
      if (sent.has(notice.key)) {
        info(`notify held back: ${what}, the same notice went out ${Math.round((at - sent.get(notice.key)) / 60_000)} min ago (sent again after ${DEDUPE_MS / 60_000} min)`)
        return 'held'
      }
      sent.set(notice.key, at)
      let delivered = false
      const body = { source: 'longtask-relay', kind: notice.kind, chainId: notice.chainId, title: notice.title, text: notice.text, at: new Date(at).toISOString() }
      const work = []
      if (webhook !== '') {
        // A Feishu / Lark bot takes only its own message shape; anything else it refuses inside a 200 answer.
        const payload = FEISHU_BOT.test(webhook) ? { msg_type: 'text', content: { text: `${notice.title}\n${notice.text}` } } : body
        // A notice that did not get through is not held back: the next one (after the setting is fixed) is sent again.
        const failed = (text) => {
          warn(text)
          if (sent.get(notice.key) === at) sent.delete(notice.key)
        }
        work.push(fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) })
          .then(async (response) => {
            if (!response.ok) {
              failed(`notify webhook answered ${response.status}`)
              return
            }
            // Chat bots (Feishu, DingTalk, WeCom) answer 200 and put a refusal in the body as a non-zero code.
            const answer = await response.json().catch(() => null)
            const code = answer?.code ?? answer?.errcode ?? answer?.StatusCode
            if (typeof code === 'number' && code !== 0) failed(`notify webhook refused: ${code} ${answer.msg ?? answer.errmsg ?? answer.StatusMessage ?? ''}`.trim())
            else { delivered = true; info(`notify webhook delivered: ${what}`) }
          })
          .catch(error => failed(`notify webhook failed: ${error instanceof Error ? error.message : String(error)}`)))
      }
      // M41: on Windows the command runs through cmd.exe; one that names a notice variable on its line would run the text.
      const unsafe = command !== '' && platform === 'win32' ? noticeCommandWarning(command) : null
      if (unsafe !== null) warn(`notify command not run: ${unsafe}`)
      if (command !== '' && unsafe === null) {
        work.push(new Promise((resolve) => {
          let child
          try {
            child = spawnImpl(command, {
              shell: true,
              stdio: 'ignore',
              windowsHide: true,
              // M41: outside Windows the shell leads its own process group, so a stop can end everything it started.
              detached: platform !== 'win32',
              env: { ...process.env, RELAY_NOTICE_KIND: notice.kind, RELAY_NOTICE_CHAIN: notice.chainId ?? '', RELAY_NOTICE_TITLE: notice.title, RELAY_NOTICE_TEXT: notice.text, RELAY_NOTICE_JSON: JSON.stringify(body) },
            })
          } catch (error) {
            warn(`notify command failed: ${error instanceof Error ? error.message : String(error)}`)
            resolve()
            return
          }
          let stopped = false
          let finished = false
          let timer
          let killTimer
          let fallbackTimer
          const finish = (warning) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            clearTimeout(killTimer)
            clearTimeout(fallbackTimer)
            if (warning !== null) warn(warning)
            resolve()
          }
          const signalGroup = (signal) => {
            if (typeof child.pid === 'number' && child.pid > 0) {
              try {
                killImpl(-child.pid, signal)
                return
              } catch { /* fall back to the shell itself */ }
            }
            try { child.kill(signal) } catch { /* already gone */ }
          }
          const stoppedWarning = `notify command was stopped after ${commandTimeoutMs / 1000} s or by a signal`
          timer = setTimeout(() => {
            stopped = true
            if (platform === 'win32') {
              // GitHub #124 4.2: Windows ends the shell alone and leaves the command it started: the tree goes.
              if (child.pid !== undefined) {
                const treeFailed = (error) => {
                  warn(`notify command tree could not be ended: ${error instanceof Error ? error.message : String(error)}`)
                  try { child.kill('SIGKILL') } catch { /* already gone */ }
                }
                try {
                  const ending = endTreesImpl([child.pid], { since: Date.now() - commandTimeoutMs - 10_000, failed: treeFailed })
                  if (ending !== undefined && typeof ending.then === 'function') ending.catch(treeFailed)
                } catch (error) {
                  treeFailed(error)
                }
              }
              // Even when taskkill fails or no exit ever arrives: delivery is released after the grace wait.
              fallbackTimer = setTimeout(() => finish(stoppedWarning), killGraceMs)
            } else {
              // GitHub #124 4.2: end the shell's whole process group, first politely, then for sure.
              signalGroup('SIGTERM')
              killTimer = setTimeout(() => {
                signalGroup('SIGKILL')
                // The leader exiting on SIGTERM does not mean the group is gone: SIGKILL always goes out at the deadline,
                // and the delivery is released then whatever the child does (even if it never emits exit).
                finish(stoppedWarning)
              }, killGraceMs)
            }
          }, commandTimeoutMs)
          timer.unref?.()
          child.on('error', (error) => finish(`notify command failed: ${error.message}`))
          child.on('exit', (code) => {
            if (finished) return
            // Outside Windows a stopped command waits for the SIGKILL deadline: its shell may go on SIGTERM while
            // descendants that ignored SIGTERM are still alive in its process group.
            if (stopped && platform !== 'win32') return
            if (stopped || code === null) finish(stoppedWarning)
            else if (code !== 0) finish(`notify command exited ${code}`)
            else {
              delivered = true
              info(`notify command ran: ${what}`)
              finish(null)
            }
          })
        }))
      }
      await Promise.all(work)
      // Nothing got through (a command that failed, too): not held back, so the next try goes out.
      if (!delivered && sent.get(notice.key) === at) sent.delete(notice.key)
      return delivered ? 'sent' : 'failed'
    },
  }
  return notifier
}
