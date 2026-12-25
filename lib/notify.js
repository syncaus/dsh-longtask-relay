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
/** A Feishu / Lark custom bot webhook. */
const FEISHU_BOT = /^https:\/\/open\.(feishu\.cn|larksuite\.com|larkoffice\.com)\/open-apis\/bot\//
/** M41: `%RELAY_NOTICE_TEXT%` on a cmd.exe command line is expanded before the line is parsed: an `&` in the text runs. */
const CMD_EXPANSION = /%(RELAY_NOTICE_[A-Z_]*)%/i

/**
 * M41: why a notify command must not name a notice variable on its command line (cmd.exe expands it into the line).
 * @param {string} command - the notifyCommand setting.
 * @returns {string|null} the warning, or null when the command is fine.
 */
export function noticeCommandWarning(command) {
  const found = CMD_EXPANSION.exec(String(command ?? ''))
  if (found === null) return null
  return `通知命令在命令行里直接引用了 %${found[1].toUpperCase()}%：Windows 的 cmd 会先把变量展开进命令行再解析，正文里的 & 后面会被当命令执行，所以 Windows 上插件不执行这条命令。改成调用一个脚本，在脚本里读环境变量（PowerShell 用 $env:RELAY_NOTICE_TEXT，node 用 process.env.RELAY_NOTICE_TEXT）`
}

/**
 * @param {{ config: () => { notifyWebhook?: string, notifyCommand?: string }, warn: (text: string) => void, info?: (text: string) => void, fetchImpl?: typeof fetch, spawnImpl?: typeof spawn, now?: () => number, platform?: string }} options - where notices go; info logs what went out and what was held back (GitHub #35); platform decides the shell (M41).
 * @returns {{ notify: (notice: { key: string, kind: string, chainId: string|null, title: string, text: string }) => Promise<boolean>, deliver: (notice: object) => Promise<'sent'|'failed'|'off'|'held'> }} the notifier;
 *   notify resolves true when something was sent; deliver says how it went: sent (a channel took it), failed (every channel
 *   failed: worth sending again), off (no channel set), held (the same notice went out lately).
 */
export function createNotifier({ config, warn, info = () => {}, fetchImpl = fetch, spawnImpl = spawn, now = Date.now, commandTimeoutMs = COMMAND_TIMEOUT_MS, platform = process.platform }) {
  const sent = new Map()
  const notifier = {
    async notify(notice) {
      const outcome = await notifier.deliver(notice)
      return outcome === 'sent' || outcome === 'failed'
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
              env: { ...process.env, RELAY_NOTICE_KIND: notice.kind, RELAY_NOTICE_CHAIN: notice.chainId ?? '', RELAY_NOTICE_TITLE: notice.title, RELAY_NOTICE_TEXT: notice.text, RELAY_NOTICE_JSON: JSON.stringify(body) },
            })
          } catch (error) {
            warn(`notify command failed: ${error instanceof Error ? error.message : String(error)}`)
            resolve()
            return
          }
          let stopped = false
          const timer = setTimeout(() => {
            stopped = true
            // GitHub #124 4.2: Windows ends the shell alone and leaves the command it started: the tree goes.
            if (platform === 'win32' && child.pid !== undefined) endTrees([child.pid], { since: Date.now() - commandTimeoutMs - 10_000 })
            else try { child.kill() } catch { /* already gone */ }
          }, commandTimeoutMs)
          timer.unref?.()
          child.on('error', (error) => { clearTimeout(timer); warn(`notify command failed: ${error.message}`); resolve() })
          child.on('exit', (code) => { clearTimeout(timer); if (stopped || code === null) warn(`notify command was stopped after ${commandTimeoutMs / 1000} s or by a signal`); else if (code !== 0) warn(`notify command exited ${code}`); else { delivered = true; info(`notify command ran: ${what}`) } resolve() })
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
