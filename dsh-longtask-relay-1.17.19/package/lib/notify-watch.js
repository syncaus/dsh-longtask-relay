/**
 * DSH-native attention notifications.
 *
 * The Web/Desktop panel already shows every waiting item. For people away from
 * the app, the same items can go out through a webhook or a local command.
 * H18: the items are the panel's and Feishu's (lib/inbox.js inboxScan), told by
 * the same watch (createInboxWatch). State lives in `<DSH_HOME>/longtask-relay/notified.json`
 * so a Host restart does not resend items that were already delivered.
 */
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInboxWatch, inboxScan } from './inbox.js'
import { createNotifier } from './notify.js'

const SCAN_MS = 15_000
/** M39: a notice that did not get through is tried again after 15 s, then twice as long each time, at most 30 min apart. */
export const RETRY_FIRST_MS = 15_000
export const RETRY_MAX_MS = 30 * 60_000

const clip = (text, max = 600) => {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}
const shortId = id => String(id ?? '').replace(/^chain-/, '').slice(0, 8)

/** Remove credentials and authorization headers from notification text. */
function redact(text) {
  return String(text ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|access_token|password)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[redacted]')
}

/** The notice kind (RELAY_NOTICE_KIND, the webhook's `kind`) of an item: the names notices had before H18 where there was one. */
const noticeKind = item => item.action?.type === 'user-words' ? 'user-words'
  : item.kind === 'review' && item.action?.type === 'accept' ? 'accept'
    : item.kind === 'session-pause' ? 'resume'
      : item.kind
const TITLES = {
  'user-words': '需要你亲口回复', blocker: '需要你处理', accept: '等待验收', review: '评审', 'review-fault': '评审没有运行', 'review-model': '评审用的模型用不了', walk: '走查结果待确认', lessons: '复盘教训待决定', 'write-fault': '写盘失败',
  resume: '会话已暂停，等待恢复', 'handoff-limit': '交接次数到上限', commands: '验证命令待批准', 'verify-proposal': '验证命令提案', 'source-release': '来源移除提案',
  'review-dispute': '评审争议', rulings: '待确认裁定', 'project-defaults': '项目默认文件待批准', 'no-baseline': '没有来源基线', 'origin-gaps': '来源文档有遗漏需求',
  launch: '集群方案待启动', coverage: '部分验证待接受', merge: '工作树组等你合并', sources: '来源基线待确认', tamper: '真理源被改动', 'head-gone': '链头不在', stalled: '会话停住了',
  'handoff-failed': '换棒失败', 'planning-blocked': '规划中卡住了', budget: '预算到顶', error: '链出错', question: '链头在提问',
}

/**
 * What each live chain waits for a person to do, as notices (one per inbox item).
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {Array<object>} [items] - inbox items already scanned.
 * @returns {Array<{key: string, kind: string, chainId: string, title: string, text: string}>} notices. Throws when the chains cannot be read.
 */
export function attentionItems(engine, items) {
  const chains = items === undefined ? engine.status() : null
  const found = items ?? inboxScan(engine, { chains })
  const titleOf = new Map((chains ?? []).map(chain => [chain.chainId, chain.title]))
  return found.map((item) => {
    const kind = noticeKind(item)
    const name = titleOf.get(item.chainId) ?? item.title ?? shortId(item.chainId)
    return { key: item.key, kind, chainId: item.chainId, title: `${TITLES[kind] ?? '需要你处理'} · ${clip(name, 80)}`, text: clip(redact(`链 ${name}（${shortId(item.chainId)}）\n${item.text}`)) }
  })
}

/**
 * Scan and notify. Returns a disposer.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {string} home - relay host home (where notified.json lives).
 * @param {{ now?: () => number, notifier?: object, claimRetryFirstMs?: number, claimRetryMaxMs?: number }} [deps] - the clock, the sender and the claim retry pace, for tests.
 * @returns {(() => void) & { run: () => void }} stop function; `run` scans now.
 */
export function startNotificationWatch(ctx, engine, home, { now = Date.now, notifier: given, claimRetryFirstMs = 5_000, claimRetryMaxMs = 5 * 60_000 } = {}) {
  const enabled = () => engine.config.notifyEnabled !== false
    && ((engine.config.notifyWebhook ?? '') !== '' || (engine.config.notifyCommand ?? '') !== '')
  const notifier = given ?? createNotifier({
    config: () => engine.config,
    warn: message => engine.warn(message),
    info: message => engine.info?.(message),
  })
  /** What a delivery leaves to keep: sent (or held: the same notice went out lately) settles it; a failure waits longer each time. */
  const outcomeOf = (outcome, kept = {}) => {
    if (outcome === 'sent' || outcome === 'held') return { sent: true, failures: 0, retryAt: 0 }
    // M39: held is no failure; off (the switch went off meanwhile) is tried again once it is on.
    const failures = Number(kept.failures ?? 0) + (outcome === 'failed' ? 1 : 0)
    return { sent: false, failures, retryAt: outcome === 'failed' ? now() + Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MAX_MS) : 0 }
  }
  try { mkdirSync(home, { recursive: true }) } catch { /* the watch warns when it cannot write */ }
  const makeWatch = () => createInboxWatch({
    home,
    scan: () => attentionItems(engine),
    // H18 notify-8: an item that went and came back (a delivery after a rejection, a blocker raised again) is told again:
    // the notifier's 30-minute hold is by key, so each time an item appears it is sent under a key of its own.
    onNew: async (notice) => {
      const sendKey = `${notice.key}@${now()}`
      return { ...outcomeOf(await notifier.deliver({ ...notice, key: sendKey })), sendKey }
    },
    onAgain: (notice, kept) => {
      if (kept.sent !== false || now() < Number(kept.retryAt ?? 0)) return null
      engine.info?.(`notify: trying ${notice.key} again (failed ${kept.failures ?? 0} time(s))`)
      const sendKey = kept.sendKey ?? notice.key
      return Promise.resolve(notifier.deliver({ ...notice, key: sendKey })).then(outcome => ({ ...outcomeOf(outcome, kept), sendKey }))
    },
    onGone: () => {},
    warn: message => engine.warn(message),
    info: message => engine.info?.(message),
  })
  let watch = makeWatch()
  let timer
  let disposed = false
  // Review of 1.15.0 (H15, V06c): one DSH on this computer tells; another DSH on the same data takes over once it is
  // gone, from the state it left (the watch is made again, so it reads notified.json as that DSH left it).
  const duty = `notify-${createHash('sha256').update(resolve(home)).digest('hex').slice(0, 12)}`
  let onDuty = false
  let wasOn
  let retryTimer
  let claimFailures = 0
  let lastClaimWarning
  const claimFailed = (error) => {
    claimFailures += 1
    const reason = `notify: could not claim the notification duty: ${error instanceof Error ? error.message : String(error)}`
    const delay = Math.min(claimRetryFirstMs * 2 ** (claimFailures - 1), claimRetryMaxMs)
    // The same failure scanned again and again is warned once; a new one is said again.
    if (reason !== lastClaimWarning) {
      lastClaimWarning = reason
      engine.warn(`${reason} (attempt ${claimFailures}; trying again in ${Math.round(delay / 1000 * 10) / 10} s)`)
    }
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = setTimeout(() => { retryTimer = undefined; run() }, delay)
    retryTimer.unref?.()
  }
  const run = () => {
    if (disposed) return
    // X04: why nothing goes out is in the log too, once each time it changes.
    const on = enabled()
    if (on !== wasOn) engine.info?.(on ? 'notify: on (webhook or command set)' : 'notify: off (notifyEnabled is false, or no notifyWebhook / notifyCommand)')
    wasOn = on
    if (!on) {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      claimFailures = 0
      lastClaimWarning = undefined
      return
    }
    let held
    try {
      held = engine.claims.claim(duty)
    } catch (error) {
      // A write failure (read-only home, full disk) is a warning and a later retry, never an exception out of the timer.
      claimFailed(error)
      return
    }
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    claimFailures = 0
    lastClaimWarning = undefined
    if (held && !onDuty) watch = makeWatch()
    onDuty = held
    if (!held) return
    watch.run()
  }
  const scheduleSoon = () => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; run() }, 1200)
    timer.unref?.()
  }
  const interval = setInterval(run, SCAN_MS)
  interval.unref?.()
  const initial = setTimeout(run, 2500)
  initial.unref?.()
  const oldNotice = engine.onNotice
  engine.onNotice = (...args) => {
    oldNotice?.(...args)
    scheduleSoon()
  }
  const stop = () => {
    disposed = true
    clearInterval(interval)
    clearTimeout(initial)
    if (timer !== undefined) clearTimeout(timer)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    engine.onNotice = oldNotice
    try {
      engine.claims.release(duty)
    } catch (error) {
      engine.warn(`notify: could not release the notification duty: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  stop.run = run
  return stop
}
