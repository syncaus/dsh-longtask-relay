/**
 * Feishu sidecar backend: waiting-item cards and remote DSH tool authorization.
 *
 * The sidecar shares one long connection with the relay panel's inbox watch.
 * A DSH `approval/request` for a relay session becomes an interactive card;
 * only an open_id in `feishuApprovers` may press it, and only the current card
 * snapshot is accepted. A grant is `allowed-once`; cancellation, timeout,
 * missing connection, or disposal settle fail-closed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createFeishu } from './feishu.js'
import { createInboxWatch, inboxScan } from './inbox.js'
import { actOnCard } from './feishu-actions.js'
import { settledText } from './head-approval.js'

const SCAN_MS = 15_000
export const APPROVAL_TIMEOUT_MS = 15 * 60_000

/** Redact common credentials before a tool call's arguments leave the machine. */
function maskSecrets(text) {
  return String(text ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|access_token|password)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[redacted]')
    .replace(/("(?:password|passwd|secret|token|api[_-]?key|authorization)"\s*:\s*")[^"]*(")/gi, '$1[redacted]$2')
}

export function approvalConfigured(config) {
  const value = config ?? {}
  const approvers = String(value.feishuApprovers ?? '').split(/[\s,，]+/).map(entry => entry.trim()).filter(Boolean)
  return value.feishuEnabled !== false
    && String(value.feishuAppId ?? '').trim() !== ''
    && String(value.feishuAppSecret ?? '').trim() !== ''
    && approvers.length > 0
}

function toolArguments(request) {
  try {
    const session = request?.agent?.session
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'tool/call') continue
      if (request.callId !== undefined && event.data?.callId !== request.callId) continue
      return String(event.data?.arguments ?? '')
    }
  } catch {
    /* arguments are optional; the tool name and reason still identify the request */
  }
  return ''
}

function approvalItem(membership, request) {
  const key = `approval:${randomUUID()}`
  const chain = membership.chain
  const title = `远程授权 · ${chain.title ?? chain.chainId}`
  const sessionId = request.agent?.session?.id ?? request.agent?.id ?? 'unknown'
  const reason = typeof request.displayReason === 'object' && request.displayReason !== null
    ? request.displayReason.zh ?? request.displayReason.en ?? ''
    : ''
  const why = String(reason || request.reason || '').trim()
  const args = toolArguments(request)
  const masked = maskSecrets(args)
  // H14: a card that cannot show the whole call cannot allow it: it is allowed where it is read whole (the web card).
  const truncated = masked.length > 1800
  const shown = truncated ? `${masked.slice(0, 1800)}…（已截断）` : masked
  const text = [
    `链 ${chain.title ?? chain.chainId} 的会话 ${sessionId} 请求授权`,
    `工具：${request.toolName ?? '未知工具'}${request.callId === undefined ? '' : `（调用 ${request.callId}）`}`,
    `原因：${why || '未说明'}`,
    ...(shown === '' ? [] : [`参数：\n${shown}`]),
    ...(truncated ? ['参数太长，这里只显示了前 1800 字，所以这张卡不能允许：去网页（DSH 会话里的审批卡）看全文后在那里允许；这里只能拒绝'] : []),
  ].join('\n')
  return {
    key,
    chainId: chain.chainId,
    title,
    text,
    action: { type: 'approval', id: key, toolName: request.toolName ?? '', ...(request.callId === undefined ? {} : { callId: request.callId }), ...(truncated ? { truncated: true } : {}) },
  }
}

/**
 * Start the Feishu sidecar. Returns an object with `dispose()` and `authorize(request)`.
 * The bridge runs even while unconfigured (a saved config or a later re-enable
 * is picked up by its tick); `authorize` returns undefined when Feishu cannot
 * answer, so the caller can delegate to DSH's native approval UI with `next()`.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {import('./remote.js').RelayRemote} remote - relay Remote operations.
 * @param {string} home - relay host home.
 * @param {{ loadSdk?: Function }} [deps] - optional SDK loader for tests.
 * @returns {{ authorize: (request: object) => Promise<string|undefined>, sync: () => Promise<void>, ready: () => boolean, dispose: () => void }}
 */
export function startFeishuWatch(ctx, engine, remote, home, { loadSdk } = {}) {
  const oldNotice = engine.onNotice
  const host = createHash('sha256').update(resolve(home)).digest('hex').slice(0, 12)
  const stateDir = join(home, 'feishu')
  try { mkdirSync(stateDir, { recursive: true }) } catch { /* the watch warns when it cannot write */ }
  const audit = event => {
    try {
      appendFileSync(join(home, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
    } catch { /* best effort */ }
  }
  let disposed = false
  let timer
  const feishuConfigured = () => {
    const value = engine.config ?? {}
    return value.feishuEnabled !== false && String(value.feishuAppId ?? '').trim() !== '' && String(value.feishuAppSecret ?? '').trim() !== ''
  }
  const pendingApprovals = new Map()
  const scheduleSoon = () => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (disposed || !feishuConfigured()) return
      try { inbox.run() } catch (error) { engine.warn(`feishu inbox failed: ${error instanceof Error ? error.message : String(error)}`) }
    }, 1200)
    timer.unref?.()
  }
  const scan = () => {
    const chains = engine.status()
    const titleOf = new Map(chains.map(chain => [chain.chainId, chain.title ?? '接力']))
    return inboxScan(engine, { chains }).map(item => ({ ...item, title: titleOf.get(item.chainId) ?? '接力' }))
  }
  const feishu = createFeishu({
    config: () => engine.config,
    host,
    ...(loadSdk === undefined ? {} : { loadSdk }),
    current: key => {
      const approval = pendingApprovals.get(key)
      if (approval !== undefined) return approval.item
      inbox.run()
      return inbox.items().get(key)
    },
    // A pressed card whose key is gone may be the older card for a list that
    // changed. Offer the single replacement item of the same kind on that chain.
    latest: key => {
      inbox.run()
      const [kind, chainId] = String(key).split(':')
      // 0.2.143: every proposed-command list (one, or several on one card) is the kind `verify-proposal`; an older DSH card used `verify-proposals`.
      const wanted = kind === 'verify-proposals' ? 'verify-proposal' : kind
      return [...inbox.items().values()].filter(item => item.kind === wanted && item.chainId === chainId)
    },
    scanned: () => inbox.scanned() || pendingApprovals.size > 0,
    act: async (item, act, extra) => {
      if (item.action?.type === 'approval') return pressApproval(item, act, extra)
      try {
        return await actOnCard(remote, item, act, extra)
      } finally {
        scheduleSoon()
      }
    },
    audit,
    warn: message => engine.warn(message),
    info: message => engine.info(message),
  })
  const finishApproval = (entry, outcome, { text = '' } = {}) => {
    if (entry.done) return
    entry.done = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    entry.request?.signal?.removeEventListener?.('abort', entry.onAbort)
    entry.taken?.removeEventListener?.('abort', entry.onTaken)
    pendingApprovals.delete(entry.key)
    if (text !== '') entry.settleText = text
    if (entry.kept !== undefined && entry.settleText !== undefined) void feishu.settle(entry.kept, entry.settleText)
    entry.resolve(outcome === undefined ? undefined : outcome)
  }
  const recordApproval = (entry, outcome, by) => {
    try {
      engine.record(entry.membership.store, entry.membership.chain.chainId, {
        kind: 'approval.remote',
        actor: 'human',
        detail: {
          sessionId: entry.request.agent?.session?.id ?? null,
          toolName: entry.request.toolName ?? '',
          callId: entry.request.callId ?? null,
          outcome,
          by: `feishu:${by}`,
        },
      })
    } catch (error) {
      engine.warn(`could not record the remote authorization for ${entry.key}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const pressApproval = (item, act, extra = {}) => {
    const entry = pendingApprovals.get(item.key)
    if (entry === undefined || entry.done) throw new Error('这项授权已经处理过了（在别处处理，或已结束），这次按下没有生效')
    const by = typeof extra.by === 'string' ? extra.by : ''
    if (act === 'allow') {
      if (entry.item.action.truncated === true) throw new Error('参数被截断的调用不能在飞书允许：去网页看全文后在那里允许')
      finishApproval(entry, 'allowed-once')
      recordApproval(entry, 'allowed-once', by)
      return `已允许本次 ${entry.request.toolName ?? '工具'} 调用（${by}）`
    }
    if (act === 'deny') {
      finishApproval(entry, 'rejected')
      recordApproval(entry, 'rejected', by)
      return `已拒绝本次 ${entry.request.toolName ?? '工具'} 调用（${by}）`
    }
    throw new Error(`未知授权操作 ${act}`)
  }
  /**
   * The Feishu card as one answerer of the race (lib/head-approval.js): undefined when it cannot answer.
   * @param {object} request - DSH ApprovalRequestEvent.
   * @param {AbortSignal} [taken] - aborted when another answerer came first; its reason says who (the card says so).
   */
  const authorize = async (request, taken) => {
    if (disposed || !approvalConfigured(engine.config)) return undefined
    const session = request?.agent?.session
    if (session === undefined) return undefined
    let membership
    try { membership = engine.locate(session) } catch { membership = undefined }
    if (membership === undefined) return undefined
    if (request.signal?.aborted) return 'cancelled'
    if (taken?.aborted) return undefined
    if (!feishu.ready()) {
      void Promise.resolve(feishu.sync()).catch(error => engine.warn(`feishu sync failed: ${error instanceof Error ? error.message : String(error)}`))
      return undefined
    }
    const item = approvalItem(membership, request)
    const entry = {
      key: item.key,
      item,
      request,
      membership,
      done: false,
      kept: undefined,
      timer: undefined,
      onAbort: undefined,
      resolve: undefined,
      settleText: undefined,
    }
    const decision = new Promise(resolve => { entry.resolve = resolve })
    pendingApprovals.set(entry.key, entry)
    entry.timer = setTimeout(() => finishApproval(entry, 'unavailable', { text: '飞书这边已超时；网页（DSH 会话里的审批卡）还能处理' }), APPROVAL_TIMEOUT_MS)
    entry.timer.unref?.()
    if (request.signal !== undefined) {
      entry.onAbort = () => finishApproval(entry, 'cancelled', { text: '已取消' })
      request.signal.addEventListener('abort', entry.onAbort, { once: true })
    }
    if (taken !== undefined) {
      entry.taken = taken
      // H14: answered elsewhere first: the card loses its buttons and says who answered; a press on it is told it is handled.
      entry.onTaken = () => finishApproval(entry, undefined, { text: settledText(taken.reason) })
      taken.addEventListener('abort', entry.onTaken, { once: true })
    }
    audit({ kind: 'approval.asked', key: entry.key, chainId: membership.chain.chainId, sessionId: session.id, toolName: request.toolName ?? '', reason: request.reason ?? '' })
    const kept = await feishu.send(item, item.title)
    if (kept === null) {
      if (entry.done) return await decision
      finishApproval(entry, undefined)
      return undefined
    }
    entry.kept = kept
    if (entry.done && entry.settleText !== undefined) void feishu.settle(kept, entry.settleText)
    return await decision
  }
  const inbox = createInboxWatch({
    home: stateDir,
    scan,
    onNew: async item => (await feishu.send(item, item.title)) ?? {},
    onAgain: async (item, kept) => {
      if (kept.messageId !== undefined || !feishu.ready()) return null
      const sent = await feishu.send(item, item.title)
      return sent ?? null
    },
    onGone: (key, kept) => { void feishu.settle(kept, '已处理（不再等待）') },
    onReplace: async (item, kept) => (await feishu.replace(kept, item, `${item.title}（列表已更新）`)) ?? {},
    warn: message => engine.warn(message),
    info: message => engine.info(message),
  })
  const tick = () => {
    if (disposed) return
    void Promise.resolve(feishu.sync()).catch(error => engine.warn(`feishu sync failed: ${error instanceof Error ? error.message : String(error)}`))
    // X06: no Feishu app set up: nothing to scan, nothing to write into feishu/notified.json.
    if (!feishuConfigured()) return
    try { inbox.run() } catch (error) { engine.warn(`feishu inbox failed: ${error instanceof Error ? error.message : String(error)}`) }
  }
  const interval = setInterval(tick, SCAN_MS)
  interval.unref?.()
  const first = setTimeout(tick, 1800)
  first.unref?.()
  engine.onNotice = (...args) => {
    oldNotice?.(...args)
    scheduleSoon()
  }
  return {
    authorize,
    sync: () => feishu.sync(),
    ready: () => feishu.ready(),
    /** L17: the settings page's test card. */
    sendTest: () => feishu.sendTest(),
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const entry of [...pendingApprovals.values()]) finishApproval(entry, 'cancelled', { text: '侧挂已停止，授权已取消' })
      clearInterval(interval)
      clearTimeout(first)
      if (timer !== undefined) clearTimeout(timer)
      engine.onNotice = oldNotice
      feishu.close()
    },
  }
}

/** Exported for tests of the state file location. */
export function feishuStateDir(home) {
  return join(home, 'feishu')
}

/** Whether the optional SDK is installed; only used for diagnostics. */
export function feishuSdkAvailable() {
  try {
    return existsSync(new URL('../node_modules/@larksuiteoapi/node-sdk/package.json', import.meta.url))
  } catch {
    return false
  }
}
