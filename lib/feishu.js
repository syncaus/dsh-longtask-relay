/**
 * GitHub #41: waiting items as Feishu cards with buttons, through a self-built Feishu app.
 *
 * Cards go out through the app's API; a press comes back over the app's long connection (WebSocket), so the machine
 * needs no public address. A press is acted on only when the card is this machine's, the person pressing is in
 * `feishuApprovers`, and the item still waits as the card showed it.
 */
import { createHash } from 'node:crypto'

/** How long a press may take before the answer says "in progress" and the card is updated afterwards (Feishu waits 3 s). */
export const ANSWER_MS = 1500

/** How long a long connection may stay not ready (idle, connecting, reconnecting, failed) before it is rebuilt. */
export const CONNECTION_STALE_MS = 30_000

/** The appId format the Feishu SDK accepts: anything else makes ws.start() resolve without opening a connection. */
const APP_ID_FORMAT = /^cli_[0-9a-fA-F]{16}$/

/** The buttons of each kind of action: what a press does, its label, and its style. */
const BUTTONS = {
  accept: [{ act: 'accept', label: '验收通过', style: 'primary' }, { act: 'reject', label: '驳回（填写理由）', style: 'danger', reason: true }],
  'restart-review': [{ act: 'restart-review', label: '重新开评审', style: 'primary' }],
  launch: [{ act: 'launch', label: '按计划启动', style: 'primary' }],
  'approve-commands': [{ act: 'approve-commands', label: '批准这些命令', style: 'primary' }],
  'verify-proposal': [{ act: 'approve', label: '批准', style: 'primary' }, { act: 'deny', label: '拒绝', style: 'danger' }],
  'verify-proposals': [{ act: 'approve', label: '全部批准', style: 'primary' }, { act: 'deny', label: '全部拒绝', style: 'danger' }],
  'source-release': [{ act: 'approve', label: '批准移出', style: 'primary' }, { act: 'deny', label: '不移出', style: 'danger' }],
  'confirm-sources': [{ act: 'confirm-sources', label: '确认', style: 'primary' }],
  'accept-coverage': [{ act: 'accept-coverage', label: '全部接受', style: 'primary' }],
  // GitHub #53: only the user's own words answer it: no button claims to; a background session takes them typed here.
  'user-words': [{ act: 'say-as-is', label: '一键发送这句话', style: 'primary' }, { act: 'say', label: '改写后发给会话', style: 'default', reason: true, placeholder: '你的原话（原样发进会话），例如：我授权改生产库的测试数据' }],
  // GitHub #54: a feature review against an accepted partial coverage.
  'project-defaults': [{ act: 'approve', label: '批准', style: 'primary' }, { act: 'ignore', label: '这条链不用', style: 'default' }],
  // GitHub #104: design documents named without a baseline; what the origin documents hold that the baseline does not.
  'no-baseline': [{ act: 'confirm', label: '确认不带基线', style: 'primary' }],
  'origin-gaps': [{ act: 'hand', label: '交给链头纳入', style: 'primary' }, { act: 'dismiss', label: '不纳入（写理由）', style: 'default', reason: true, placeholder: '为什么这些不在本链做' }],
  'review-dispute': [{ act: 'keep', label: '维持接受', style: 'primary' }, { act: 'reopen', label: '重开', style: 'danger' }],
  // GitHub #98: rulings a session made on its own.
  rulings: [{ act: 'confirm', label: '确认列出的这些', style: 'primary' }, { act: 'overturn', label: '推翻（填编号和说明）', style: 'danger', reason: true, placeholder: '例如：R3 R5 退款通知要在到账后再发' }],
  // GitHub #56: a chain its session paused, to go on.
  resume: [{ act: 'resume', label: '继续', style: 'primary' }],
  'clear-blocker': [{ act: 'clear-blocker', label: '已做完，清除阻塞', style: 'default', reason: true, placeholder: '做了什么（可不填，会转告会话）' }],
  'raise-handoff-limit': [{ act: 'raise-handoff-limit', label: '上限加 5', style: 'default' }],
  'dismiss-write-fault': [{ act: 'dismiss-write-fault', label: '知道了', style: 'default' }],
  'dismiss-review-model': [{ act: 'dismiss-review-model', label: '知道了', style: 'default' }],
  'dismiss-aftercare': [{ act: 'dismiss-aftercare', label: '知道了', style: 'default' }],
  // H18: a head not loaded, a stopped goal, a chain whose directory is gone, a review that did not open, a budget reached, a planning head's note.
  'open-head': [{ act: 'open-head', label: '打开链头', style: 'primary' }],
  'resume-goal': [{ act: 'resume-goal', label: '恢复目标并继续', style: 'primary' }],
  'delete-chain': [{ act: 'delete-chain', label: '删除这条链', style: 'danger' }],
  'retry-review': [{ act: 'retry-review', label: '重开评审', style: 'primary' }],
  'raise-budget': [{ act: 'raise-budget', label: '调高上限', style: 'default' }],
  'planning-note': [{ act: 'planning-note', label: '答复并清掉', style: 'primary', reason: true, placeholder: '发给链头的答复（可不填，只清掉这条）' }],
  approval: [{ act: 'allow', label: '允许本次', style: 'primary' }, { act: 'deny', label: '拒绝', style: 'danger' }],
}

/** The buttons of an item: a blocker with options has one per option (act `choose:<index>`), the rest come from BUTTONS. */
export function buttonsOf(item) {
  if (item.action?.type === 'user-words') return item.action.say === true ? BUTTONS['user-words'] : []
  // 0.2.143: several proposed commands on one card: approve all shown, or turn down only the ids typed in.
  if (item.action?.type === 'verify-proposals') {
    const { items, more } = item.action
    return [{ act: 'approve-all', label: more > 0 ? `批准列出的 ${items.length} 条` : `全部批准（${items.length} 条）`, style: 'primary' },
      { act: 'deny-some', label: '拒绝（填编号）', style: 'danger', reason: true, placeholder: `例如：${items.slice(0, 2).map(entry => entry.label).join(' ')}；没填的留着，还能再批` }]
  }
  // GitHub #82 H5: a call the card shows only in part is allowed where it is read whole (the panel); the card can refuse it.
  // GitHub #127 11: a chain under review takes nothing in: the button was refused each time it was pressed.
  if (item.action?.type === 'origin-gaps' && item.action.hand === false) return BUTTONS['origin-gaps'].filter(button => button.act !== 'hand')
  // M36: a finished chain's rulings are confirmed only: no head is left to rework an overturned one.
  if (item.action?.type === 'rulings' && item.action.confirmOnly === true) return BUTTONS.rulings.slice(0, 1)
  // H14: a call the card shows only in part is not allowed from the card (the text says to read it whole on the web card).
  if (item.action?.type === 'approval' && item.action.truncated === true) return BUTTONS.approval.filter(button => button.act !== 'allow')
  // H14: a head's question: a button per option of a single pick, and always an answer in words.
  if (item.action?.type === 'answer-question') {
    const words = { act: 'answer', label: '写回答发回', style: (item.action.options ?? []).length > 0 ? 'default' : 'primary', reason: true, placeholder: '你的回答（原样回到链头的提问）' }
    return [...(item.action.options ?? []).map((option, index) => ({ act: `choose:${index}`, label: `选 ${['①', '②', '③', '④'][index] ?? index + 1}`, style: index === 0 ? 'primary' : 'default' })), words]
  }
  if (item.action?.type !== 'answer-blocker') return BUTTONS[item.action?.type]
  const circled = ['①', '②', '③', '④']
  // The recommended option is the highlighted button; without one, the first, as before.
  const lead = Number.isInteger(item.action.recommended) ? item.action.recommended : 0
  return (item.action.options ?? []).map((option, index) => ({ act: `choose:${index}`, label: `选 ${circled[index] ?? index + 1}${index === item.action.recommended ? '（推荐）' : ''}`, style: index === lead ? 'primary' : 'default' }))
}

/** The key of the settings page's test card: a press on it says who pressed and whether they may act, and does nothing. */
export const TEST_KEY = 'feishu-test'

/** A press on the "refresh card" button: reload the latest item for this card without acting on it. */
export const REFRESH_ACT = 'refresh'

/** A fingerprint of what a card showed for an item (its text too): a press on a card whose item changed since is not acted on. */
export const snapshotOf = item => createHash('sha256').update(JSON.stringify([item.key, item.action ?? null, item.text ?? ''])).digest('hex').slice(0, 16)

const plain = content => ({ tag: 'plain_text', content })
const textBlock = content => ({ tag: 'div', text: plain(content) })

/**
 * The card of a waiting item.
 * @param {{ key: string, text: string, action?: object }} item - the waiting item.
 * @param {string} title - the card's title (the item's `title`).
 * @param {string} host - this machine's id, carried in every button.
 * @param {string} [note] - a line under the text (what became of the last press).
 * @param {{ refresh?: boolean }} [options] - add an explicit "refresh card" button for a stale card.
 * @returns {object} card JSON 2.0.
 */
export function itemCard(item, title, host, note, { refresh = false } = {}) {
  const value = act => ({ v: 1, host, key: item.key, act, snap: snapshotOf(item) })
  const elements = [textBlock(item.text), ...(item.liveStatus?[textBlock(item.liveStatus)]:[]), ...(note === undefined ? [] : [textBlock(note)])]
  for (const button of buttonsOf(item) ?? []) {
    const element = { tag: 'button', text: plain(button.label), type: button.style, behaviors: [{ type: 'callback', value: value(button.act) }] }
    if (button.reason) {
      elements.push({ tag: 'form', name: `form_${button.act}`, elements: [
        { tag: 'input', name: 'reason', placeholder: plain(button.placeholder ?? '驳回理由（交给实现方）'), max_length: 1000 },
        { ...element, name: `submit_${button.act}`, form_action_type: 'submit' },
      ] })
    } else {
      elements.push(element)
    }
  }
  if (refresh) {
    elements.push({ tag: 'button', text: plain('刷新卡片'), type: 'default', behaviors: [{ type: 'callback', value: value(REFRESH_ACT) }] })
  }
  if (buttonsOf(item) === undefined) elements.push(textBlock('在面板里处理'))
  return { schema: '2.0', config: { update_multi: true }, header: { title: plain(title), template: 'orange' }, body: { elements } }
}

/**
 * The card after the item is settled: no buttons.
 * @param {string} title - the card's title.
 * @param {string} text - what the item was.
 * @param {string} outcome - what became of it.
 * @param {'green'|'grey'|'red'} template - the header colour.
 * @returns {object} card JSON 2.0.
 */
export function settledCard(title, text, outcome, template = 'green') {
  return { schema: '2.0', config: { update_multi: true }, header: { title: plain(title), template }, body: { elements: [textBlock(text), textBlock(outcome)] } }
}

const toast = (type, content) => ({ toast: { type, content } })
const messageOf = error => (error instanceof Error ? error.message : String(error))

function apiError(data) {
  if (typeof data?.code !== 'number' || data.code === 0) return
  if (data.code === 99991672) {
    const scopes = String(data.msg).match(/\[([a-zA-Z0-9_:., -]+)\]/)?.[1]
    return '99991672 飞书应用缺少权限' + (scopes ? '，请开通其中一项 ' + scopes : '')
  }
  return `${data.code} ${data.msg ?? ''}`.trim()
}

// SDK errors can be nested arrays of Axios errors, including full card bodies and headers.
function sdkSummary(value) {
  if (Array.isArray(value)) return value.map(sdkSummary).join(' ')
  if (typeof value === 'string') return value
  return apiError(value?.response?.data) ?? apiError(value) ??
    (typeof value?.message === 'string' ? value.message : 'SDK error')
}
const ids = text => String(text ?? '').split(/[\s,，]+/).map(entry => entry.trim()).filter(Boolean)

/**
 * @param {{
 *   config: () => { feishuAppId?: string, feishuAppSecret?: string, feishuChatId?: string, feishuApprovers?: string },
 *   host: string,
 *   current: (key: string) => object|undefined,
 *   scanned?: () => boolean,
 *   act: (item: object, act: string, extra: { reason?: string, by?: string }) => Promise<string>|string,
 *   audit: (event: object) => void,
 *   warn: (text: string) => void,
 *   info?: (text: string) => void,
 *   loadSdk?: () => Promise<any>,
 *   answerMs?: number,
 * }} options - `current` gives the item now waiting under a key; `act` does a press and says what came of it.
 * @returns {{ ready: () => boolean, sync: () => Promise<void>, send: (item: object, title: string) => Promise<{ messageId: string, title: string, text: string }|null>, sendTest: () => Promise<{ ok: boolean, message: string, state: { configured: boolean, off?: boolean, connected: boolean, connection: string, chat: string|null, error: string|null } }>, settle: (kept: object, outcome: string) => Promise<void>, onCardAction: (data: object) => Promise<object>, state: () => object, close: () => void }} the bridge.
 */
export function createFeishu({ config, host, current, latest = () => [], scanned = () => true, act, audit, warn, info = () => {}, loadSdk = () => import('@larksuiteoapi/node-sdk'), answerMs = ANSWER_MS }) {
  let running = null // { appId, secret, client, ws, notReadySince, readyEvent, announced }
  let chat = null // configuredId is empty for an automatically discovered group
  let lastError = null
  /** The troubles said since the connection was last ready. */
  const said = new Set()
  let syncing = null // the sync under way
  let disposed = false
  let syncAfter = null // the one queued behind it
  /** Cards a press already settled: the gone item does not overwrite their outcome. */
  const answered = new Set()
  /** FR11: cards whose item went while there was no connection (DSH Host just started): settled once it is up. */
  const settleLater = []
  /** Items whose press is being done: pressed again meanwhile, the action does not run twice. */
  const acting = new Set()
  /** What a press made of its card, by message id, with what was pressed: the same press again gets that back. */
  const results = new Map()
  /** Card writes that failed, by message id: { card, appId, attempt, due }; sync tries them again. */
  const retries = new Map()
  /** The SDK gave a connection up: how often in a row, and from when another is opened (15 s, 30 s … up to 30 min). */
  let gaveUp = 0
  let reopenAt = 0
  const remember = (messageId) => {
    if (typeof messageId !== 'string') return
    answered.add(messageId)
    if (answered.size > 500) answered.delete(answered.values().next().value)
  }

  const settings = () => {
    const value = config() ?? {}
    return { enabled: value.feishuEnabled !== false, appId: String(value.feishuAppId ?? '').trim(), secret: String(value.feishuAppSecret ?? '').trim(), chatId: String(value.feishuChatId ?? '').trim(), approvers: ids(value.feishuApprovers) }
  }
  const failed = (text, key = text) => {
    // The same trouble every 15 s is said once. DSH #6 M9: also when two take turns, until the connection is ready.
    if (!said.has(key)) warn(text)
    said.add(key)
    lastError = text
  }
  const worked = () => {
    lastError = null
    said.clear()
  }
  /** When the next connection may be opened after one that was no good: later each time, up to `most`. */
  const later = (first, most) => {
    const wait = gaveUp === 0 ? first : Math.min(15_000 * 2 ** gaveUp, most)
    gaveUp += 1
    reopenAt = Date.now() + wait
  }
  const statusOf = ws => ws?.getConnectionStatus?.()?.state
  // Real SDK: 'connected' once the socket is open, after ws.start() has long resolved. Older SDKs and simple fakes
  // report no status at all; there start() resolving is all there is, and the connection counts as ready as before.
  const connectionReady = () => {
    if (running === null) return false
    const state = statusOf(running.ws)
    if (state === undefined) return true
    if (state === 'connected') return true
    return state === 'idle' && running.readyEvent === true
  }
  const announceReady = () => {
    if (running === null || running.announced === true) return
    running.announced = true
    running.readyEvent = true
    running.notReadySince = null
    // A rebuilt connection that is now ready is no longer failing; an active group-discovery error is set again
    // by syncNow after this point.
    worked()
    info('feishu: long connection started')
  }
  const call = async (what, work) => {
    let answer
    try { answer = await work } catch (error) {
      const detail = apiError(error?.response?.data) ?? apiError(error)
      if (!detail) throw error
      throw new Error(`${what}: ${detail}`)
    }
    const detail = apiError(answer)
    if (detail) throw new Error(`${what}: ${detail}`)
    return answer?.data
  }
  const patch = async (messageId, card) => {
    if (running === null) throw new Error('not connected')
    await call('feishu card update', running.client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }))
  }

  /**
   * Write a settled card. The answer to a press may never reach Feishu (its connection drops, or it comes too late),
   * so the result is written apart from it; only the write is tried again, never the action.
   */
  const finishCard = async (messageId, card, appId, attempt = 0) => {
    if (typeof messageId !== 'string') return
    try {
      if (running === null) throw new Error('not connected')
      if (running.appId !== appId) return
      await patch(messageId, card)
      if (attempt > 0) info(`feishu: card ${messageId} updated at try ${attempt + 1}`)
    } catch (error) {
      const again = attempt < 5 && retries.size < 200
      if (again) retries.set(messageId, { card, appId, attempt: attempt + 1, due: Date.now() + 15_000 * 2 ** attempt })
      if (attempt === 0 || !again) warn(`feishu: card ${messageId} not updated: ${messageOf(error)} (${again ? 'tried again later' : 'given up'})`)
    }
  }

  const bridge = {
    /** Whether a card can go out now. */
    ready() {
      const { enabled, appId, secret, chatId } = settings()
      // H14: a press only reaches this machine over the long connection: while it reconnects no card can be answered.
      return enabled && running?.appId === appId && running.secret === secret && chat?.configuredId === chatId
        && connectionReady()
    },

    state: () => {
      const { appId, secret, enabled } = settings()
      const connection = running === null ? 'disconnected' : (statusOf(running.ws) ?? 'connected')
      return { configured: appId !== '' && secret !== '', ...(enabled ? {} : { off: true }), connected: running !== null && connectionReady(), connection, chat: chat?.id ?? null, error: lastError }
    },

    /**
     * Start, restart or stop the connection to match the settings; find where cards go. One at a time: the 15 s tick,
     * a settings save and the test card each call it, and two at once would each start a connection. A call while one
     * runs waits for one more after it, since the one under way may have read the settings from before a save.
     */
    sync() {
      if (disposed) return Promise.resolve()
      if (syncing !== null) {
        syncAfter ??= syncing.then(() => {}, () => {}).then(() => {
          syncAfter = null
          return disposed ? undefined : bridge.sync()
        })
        return syncAfter
      }
      syncing = bridge.syncNow().finally(() => { syncing = null })
      return syncing
    },

    /** The settings page's test card: whether cards go out, and (pressed) whether presses come back and who may act. */
    async sendTest() {
      const { appId, secret } = settings()
      const answer = (ok, message) => ({ ok, message, state: bridge.state() })
      if (appId === '' || secret === '') return answer(false, '先在设置里填 feishuAppId 和 feishuAppSecret')
      if (!settings().enabled) return answer(false, '飞书通知已关闭：先在设置里打开「飞书通知」')
      // Settings just saved: connect now, not at the next 15 s tick.
      if (!bridge.ready()) await bridge.sync()
      if (!bridge.ready()) {
        const status = bridge.state()
        const why = lastError ?? (APP_ID_FORMAT.test(appId) ? '飞书应用还没连上，稍后再试' : 'feishuAppId 格式不对：应为 cli_ 加 16 位十六进制字符')
        return answer(false, `${why}（连接状态：${status.connection}）`)
      }
      const recipient = chat.id
      const card = { schema: '2.0', config: { update_multi: true }, header: { title: plain('接力 · 测试卡片'), template: 'blue' }, body: { elements: [
        textBlock('这张卡片能到，说明待办卡片发得出来。按下面的按钮：收到回复说明按钮能传回本机，回复里写着你的 open_id 和你在不在审批人名单里。这个按钮不做任何操作。'),
        { tag: 'button', text: plain('测试按钮'), type: 'primary', behaviors: [{ type: 'callback', value: { v: 1, host, key: TEST_KEY, act: 'test' } }] },
      ] } }
      try {
        await call('feishu test card send', running.client.im.message.create({ params: { receive_id_type: chat.type }, data: { receive_id: chat.id, msg_type: 'interactive', content: JSON.stringify(card) } }))
        info(`feishu test card sent to ${recipient}`)
        worked()
        return answer(true, `测试卡片已发到 ${recipient}，去飞书按一下卡片上的按钮`)
      } catch (error) {
        return answer(false, `测试卡片没发出去：${messageOf(error)}`)
      }
    },

    /** The work of sync; called through it only. */
    async syncNow() {
      if (disposed) return
      const { enabled, appId, secret, chatId } = settings()
      if (running !== null && (!enabled || running.appId !== appId || running.secret !== secret)) bridge.disconnect()
      if (!enabled || appId === '' || secret === '') return
      if (running !== null) {
        if (connectionReady()) {
          running.readyEvent = true
          running.notReadySince = null
          announceReady()
        } else {
          const state = statusOf(running.ws) ?? 'disconnected'
          if (state !== 'idle') running.readyEvent = false
          if (typeof running.notReadySince !== 'number') running.notReadySince = Date.now()
          const staleFor = Date.now() - running.notReadySince
          // The real SDK resolves start() before its socket is open and keeps retrying in the background; a connection
          // that never gets ready (bad appId, a dead reconnect loop) must not leave running occupied forever.
          if (staleFor >= CONNECTION_STALE_MS) {
            const formatBad = !APP_ID_FORMAT.test(appId)
            failed(`feishu: the long connection is not ready (state ${state} for ${Math.round(staleFor / 1000)}s${formatBad ? ', invalid feishuAppId format (expected cli_ followed by 16 hex digits)' : ''}); rebuilding`, 'feishu: not ready')
            // DSH #6 M9: at once the first time, then later each time: offline for a night it was rebuilt every 30 s.
            // Not half an hour: this is the network away as a rule, and a press on a card waits for the next one.
            later(0, 5 * 60_000)
            try { running.ws.close?.() } catch { /* already closed */ }
            running = null
            chat = null
          }
        }
      }
      if (running === null) {
        if (Date.now() < reopenAt) return
        let sdk
        try {
          sdk = await loadSdk()
        } catch (error) {
          failed(`feishu: cannot load @larksuiteoapi/node-sdk (${messageOf(error)}); reinstall the plugin`)
          return
        }
        if (disposed) return
        const lark = sdk.default ?? sdk
        // GitHub #75: whatever the SDK logs, the app secret never reaches plugin log.
        const said = args => `feishu: ${sdkSummary(args).split(secret).join('(secret)').slice(0, 512)}`
        const logger = { error: (...args) => warn(said(args)), warn: (...args) => warn(said(args)), info: () => {}, debug: () => {}, trace: () => {} }
        let client
        let dispatcher
        let ws
        let readyDuringCreate = false
        let failedDuringCreate = null
        try {
          client = new lark.Client({ appId, appSecret: secret, logger })
          dispatcher = new lark.EventDispatcher({ logger }).register({
          'card.action.trigger': async data => {
            const active = settings()
            if (running?.client !== client || !active.enabled || active.appId !== appId || active.secret !== secret) {
              return toast('error', '飞书连接已关闭或已更换，请在面板核对待办')
            }
            return bridge.onCardAction(data)
          },
          })
          ws = new lark.WSClient({ appId, appSecret: secret, logger, loggerLevel: lark.LoggerLevel?.warn, onReady: () => {
            gaveUp = 0
            // P35: an SDK/fake may fire onReady synchronously inside the constructor, before ws/running are assigned.
            if (ws === undefined) { readyDuringCreate = true; return }
            if (running === null || running.ws !== ws) return
            running.readyEvent = true
            running.notReadySince = null
            announceReady()
          }, onError: (error) => {
            if (ws === undefined) { failedDuringCreate = error; return }
            if (running === null || running.ws !== ws) return
            failed(`feishu: the long connection gave up: ${messageOf(error)}`)
            // Nothing pressed would arrive any more: a later sync opens another.
            later(15_000, 30 * 60_000)
            try { ws.close?.() } catch { /* already closed */ }
            running = null
            chat = null
          } })
          if (failedDuringCreate !== null) throw new Error(`the long connection gave up during start: ${messageOf(failedDuringCreate)}`)
        } catch (error) {
          if (!disposed) failed(`feishu: could not initialize the SDK client: ${messageOf(error)}`)
          running = null
          chat = null
          return
        }
        if (disposed) return
        running = { appId, secret, client, ws, notReadySince: Date.now(), readyEvent: readyDuringCreate, announced: false }
        chat = null
        if (readyDuringCreate) announceReady()
        for (const [kept, outcome] of settleLater.splice(0)) void bridge.settle(kept, outcome)
        // start() is async in the SDK: a rejection is a warning, not an unhandled rejection that ends relayd.
        Promise.resolve().then(() => ws.start({ eventDispatcher: dispatcher }))
          .then(() => {
            if (disposed || running?.ws !== ws) {
              try { ws.close?.() } catch { /* already closed */ }
              if (running?.ws === ws) { running = null; chat = null }
              return
            }
            // Resolving start() says nothing about the socket: the real SDK resolves while it is still connecting
            // (or immediately when appId is malformed, leaving the state idle).
            if (connectionReady()) { announceReady(); return }
            const state = statusOf(ws) ?? 'disconnected'
            if (!APP_ID_FORMAT.test(appId) && (state === 'idle' || state === 'failed' || state === 'closed')) {
              failed(`feishu: invalid feishuAppId format (expected cli_ followed by 16 hex digits); the long connection did not start (state ${state})`)
              try { ws.close?.() } catch { /* already closed */ }
              if (running?.ws === ws) { running = null; chat = null }
              return
            }
            if (state === 'failed') failed(`feishu: the long connection failed to start (state ${state})`)
            // Still connecting: syncNow checks the status again and rebuilds a connection that stays not ready.
          }, (error) => {
            if (disposed || running?.ws !== ws) return
            failed(`feishu: the long connection did not start: ${messageOf(error)}`)
            // The next sync (15 s on) starts it again; the same failure is warned once.
            if (running?.ws === ws) { running = null; chat = null }
          })
      }
      for (const [messageId, job] of retries) {
        if (job.due > Date.now()) continue
        retries.delete(messageId)
        void finishCard(messageId, job.card, job.appId, job.attempt)
      }
      if (chat !== null && chat.configuredId !== chatId) {
        chat = null
        worked()
      }
      if (chatId !== '') {
        chat = { configuredId: chatId, id: chatId, type: chatId.startsWith('ou_') ? 'open_id' : 'chat_id' }
        return
      }
      if (chat !== null) return
      if (disposed || running === null) return
      try {
        const groups = (await call('feishu chat list', running.client.im.chat.list({ params: { page_size: 50 } })))?.items ?? []
        if (disposed || running === null) return
        if (groups.length === 1) {
          chat = { configuredId: '', id: groups[0].chat_id, type: 'chat_id' }
          worked()
          info(`feishu: cards go to the bot's only group, ${groups[0].name ? `${groups[0].name} ` : ''}(${groups[0].chat_id})`)
        } else {
          failed(groups.length === 0
            ? 'feishu: the bot is in no group and feishuChatId is empty: add the bot to a group, or set feishuChatId'
            : `feishu: the bot is in ${groups.length} groups; set feishuChatId to one of: ${groups.map(group => `${group.name ? `${group.name} ` : ''}(${group.chat_id})`).join(', ')}`)
        }
      } catch (error) {
        failed(`feishu: cannot list the bot's groups (${messageOf(error)}); set feishuChatId`)
      }
    },

    /** Send an item's card; null when the app is not set up. */
    async send(item, title) {
      if (!bridge.ready()) return null
      const feishuTarget = `${running.appId}:${chat.id}`
      try {
        const data = await call('feishu card send', running.client.im.message.create({ params: { receive_id_type: chat.type }, data: { receive_id: chat.id, msg_type: 'interactive', content: JSON.stringify(itemCard(item, title, host)) } }))
        if (typeof data?.message_id !== 'string') throw new Error('Feishu answered without a message_id')
        info(`feishu card sent: ${item.key}`)
        worked()
        return { messageId: data.message_id, feishuTarget, title, text: item.text }
      } catch (error) {
        failed(`feishu: card for ${item.key} not sent: ${messageOf(error)}`)
        return null
      }
    },

    /**
     * GitHub #68: the item that took another's place (the same list, grown or shrunk) is written over the card that
     * showed the old one; a card that was never sent, or cannot be rewritten, is sent anew.
     */
    async replace(kept, item, title) {
      // Not connected: no card now; once connected the new list gets its own (a press on the old one is told it no longer waits).
      if (!bridge.ready()) return null
      const feishuTarget = `${running.appId}:${chat.id}`
      if (typeof kept?.messageId !== 'string' || kept.feishuTarget !== feishuTarget || answered.has(kept.messageId)) return this.send(item, title)
      try {
        await patch(kept.messageId, itemCard(item, title, host))
        info(`feishu card rewritten: ${item.key}`)
        worked()
        return { messageId: kept.messageId, feishuTarget, title, text: item.text }
      } catch (error) {
        warn(`feishu: card ${kept.messageId} not rewritten (${messageOf(error)}): sent anew`)
        return this.send(item, title)
      }
    },

    /** The item is no longer waiting: its card says so, unless a press already settled it. */
    async settle(kept, outcome) {
      if (typeof kept?.messageId !== 'string' || answered.delete(kept.messageId)) return
      if (running === null) {
        settleLater.push([kept, outcome])
        if (settleLater.length > 200) settleLater.shift()
        return
      }
      await finishCard(kept.messageId, settledCard(kept.title ?? '接力', kept.text ?? '', outcome, 'grey'), running.appId)
    },

    /** A button press, over the long connection. The answer is a toast, and the card's new look when it is settled. */
    async onCardAction(data) {
      const value = data?.action?.value ?? {}
      const by = String(data?.operator?.open_id ?? '')
      const messageId = data?.context?.open_message_id
      if (value.host !== host) return toast('error', '这张卡片来自另一台电脑：一个飞书应用只能接一台电脑的 DSH Host，每台电脑要用自己的应用')
      if (value.key === TEST_KEY && value.act === 'test') {
        const may = settings().approvers.includes(by)
        info(`feishu: test card pressed by ${by}${may ? '' : ', not in feishuApprovers'}`)
        return toast(may ? 'success' : 'info', `按钮能传回本机。你的 open_id 是 ${by}，${may ? '已在审批人名单里，待办卡片的按钮你能按' : '不在审批人名单里：把它加进 插件设置的 feishuApprovers 才能按待办卡片的按钮'}`)
      }
      if (!settings().approvers.includes(by)) {
        info(`feishu: press by ${by} refused, not in feishuApprovers`)
        return toast('error', `你不在审批人名单里。要让你操作，把你的 open_id ${by} 加进 插件设置的 feishuApprovers`)
      }
      if (!scanned()) return toast('info', 'DSH Host 刚启动，还在清点待办；过几秒再按')
      if (value.act === REFRESH_ACT) {
        // Refreshing is always allowed for an approver: it only rereads the current
        // item and never performs the card's approve/reject action.
        let item = current(value.key)
        if (item === undefined && typeof latest === 'function') {
          const candidates = latest(value.key)
          item = Array.isArray(candidates) && candidates.length === 1 ? candidates[0] : undefined
        }
        if (item === undefined) return toast('info', '这项已经不在等待了（在面板处理过，或内容变了）；请打开面板查看最新情况')
        return { ...toast('success', '卡片已刷新为最新内容，请核对后再操作'), card: { type: 'raw', data: itemCard(item, item.title ?? '接力', host) } }
      }
      if (acting.has(value.key)) return toast('info', '已收到，正在处理；做完卡片会更新')
      const result = results.get(messageId)
      if (result !== undefined && result.snap === value.snap) {
        info(`feishu: press ${value.act} on ${value.key} by ${by}: already handled`)
        return { ...toast('info', '已经处理过了，结果见卡片'), card: { type: 'raw', data: result.card } }
      }
      const item = current(value.key)
      if (item === undefined || snapshotOf(item) !== value.snap) {
        info(`feishu: press ${value.act} on ${value.key} by ${by}: no longer waiting as shown`)
        // The card is stale (for example one command's script changed and the
        // list was refreshed). When one current item replaces it, rewrite the
        // pressed card into that latest item so the next press acts on the
        // current list, instead of telling the person it was handled elsewhere
        // while the panel still shows the pending replacement.
        const candidates = item !== undefined ? [item] : (typeof latest === 'function' ? latest(value.key) : [])
        const fresh = Array.isArray(candidates) && candidates.length === 1 ? candidates[0] : undefined
        if (fresh !== undefined) {
          const title = fresh.title ?? item?.title ?? '接力'
          const note = '列表已更新，已刷新这张卡片；请核对最新内容后再操作；仍变化可点「刷新卡片」'
          return { ...toast('info', note), card: { type: 'raw', data: itemCard(fresh, title, host, note, { refresh: true }) } }
        }
        remember(messageId)
        return { ...toast('info', '这项已经不在等待（在面板处理过，或内容变了）'), card: { type: 'raw', data: settledCard(item?.title ?? '接力', item?.text ?? '已不在等待', '已在别处处理或内容已变；要看最新情况请打开面板', 'grey') } }
      }
      if (!(buttonsOf(item) ?? []).some(button => button.act === value.act)) return toast('error', `这张卡片没有「${value.act}」这个操作`)
      const reason = String(data?.action?.form_value?.reason ?? '').trim()
      if (value.act === 'reject' && reason === '') return toast('error', '驳回要写理由')
      if (value.act === 'dismiss' && reason === '') return toast('error', '不纳入要写理由')
      if (value.act === 'say' && reason === '') return toast('error', '框里要写你的原话')
      audit({ kind: 'feishu-action', by: `feishu:${by}`, key: value.key, act: value.act, ...(reason === '' ? {} : { reason }) })
      info(`feishu action ${value.act} on ${value.key} by ${by}`)
      const cardTitle = item.title ?? '接力'
      const appId = running?.appId
      const settled = (text) => {
        const card = settledCard(cardTitle, item.text, `${text}（${by}）`)
        if (typeof messageId === 'string') results.set(messageId, { snap: value.snap, card })
        if (results.size > 500) results.delete(results.keys().next().value)
        void finishCard(messageId, card, appId)
        return card
      }
      acting.add(value.key)
      remember(messageId)
      const work = Promise.resolve().then(() => act(item, value.act, { reason, by })).finally(() => acting.delete(value.key))
      const outcome = await Promise.race([work.then(text => ({ text }), error => ({ error })), new Promise(resolve => setTimeout(() => resolve(null), answerMs).unref?.())])
      if (outcome === null) {
        work.then(settled, (error) => {
          // FR8: the item still waits: its card keeps its buttons and says what went wrong.
          answered.delete(messageId)
          const still = current(value.key)
          return finishCard(messageId, still !== undefined
            ? itemCard(still, still.title ?? cardTitle, host, `上次操作没有做成：${messageOf(error)}`)
            : settledCard(cardTitle, item.text, `没有做成：${messageOf(error)}`, 'red'), appId)
        })
          .catch(error => warn(`feishu: card ${messageId} not updated: ${messageOf(error)}`))
        return toast('info', '已收到，正在处理；做完卡片会更新')
      }
      if (outcome.error !== undefined) {
        answered.delete(messageId)
        return toast('error', `没有做成：${messageOf(outcome.error)}`)
      }
      return { ...toast('success', outcome.text), card: { type: 'raw', data: settled(outcome.text) } }
    },

    /** Stop the current connection for a settings change; the instance stays usable. */
    disconnect() {
      try { running?.ws?.close?.() } catch { /* already closed */ }
      running = null
      chat = null
      answered.clear()
      results.clear()
      retries.clear()
      gaveUp = 0
      reopenAt = 0
      said.clear()
    },

    close() {
      disposed = true
      syncAfter = null
      this.disconnect()
    },
  }
  return bridge
}
