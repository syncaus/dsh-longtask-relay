// J03 journey: a person who handles the to-dos and approvals on Feishu only. Fresh DSH_HOME, the real host and plugin;
// only the model endpoint and the Feishu server are fakes (the plugin's own SDK talks HTTP to a local fake; its long
// connection is replaced in-process and the card presses come in through the handler the plugin registers on it).
// The person: fills in the Feishu app on the panel's settings page (and asks workers to ask before wider commands),
// saves, sends the test card; starts the chain with one sentence in the chat; approves the verify commands on the card;
// allows a worker's command on Feishu, then the next one on the web card (the Feishu card says another place answered,
// a press on it is told so); accepts partial coverage on the card (only the features it lists); resumes a blocked goal
// from its card; rejects the delivery on the card with a reason and, after the rework, accepts it there.
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, featuresOf, lastText } from '../lib.mjs'
import { cardWith, openInbox, openRelay, openSettings, roleOf, rpText, sendChat } from '../journey-kit.mjs'

export const sources = []
export const browser = true
export const workspaceAsDefault = true
// The model answers at once: on a slow machine the goal's 16 rounds ran out before section 5 (as in compact-command).
export const config = { goalRoundsPerHandoff: 1000 }
export const timeout = 600

const APPROVER = 'ou_live_owner'
const SENTENCE = '请开一条接力链：给 demo 加三个小功能 F001、F002、F003，F003 交给后台会话做'
const REASON = 'README.md 缺少「用法」一节，请补上再交付'
const WAIT = { text: 'waiting for the person', delay: 1500 }

/** The Feishu open platform as a local HTTP server, with the plugin's SDK pointed at it. */
async function fakeFeishu(kit) {
  const cards = new Map() // message id -> { card, patches: [] }
  let handler
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const body = text === '' ? {} : JSON.parse(text)
      const path = req.url.split('?')[0]
      const reply = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (/tenant_access_token|app_access_token/.test(path)) return reply({ code: 0, msg: 'ok', tenant_access_token: 't-live', app_access_token: 'a-live', expire: 7200 })
      if (req.method === 'POST' && path === '/open-apis/im/v1/messages') {
        const id = `om_live_${cards.size + 1}`
        cards.set(id, { card: JSON.parse(body.content), patches: [] })
        return reply({ code: 0, msg: 'ok', data: { message_id: id } })
      }
      const patched = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path)
      if (req.method === 'PATCH' && patched !== null) {
        cards.get(patched[1])?.patches.push(JSON.parse(body.content))
        return reply({ code: 0, msg: 'ok', data: {} })
      }
      if (path.startsWith('/open-apis/im/v1/chats')) return reply({ code: 0, msg: 'ok', data: { items: [{ chat_id: 'oc_live', name: 'relay' }] } })
      kit.log('fake feishu: unexpected', req.method, path)
      return reply({ code: 0, msg: 'ok', data: {} })
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  // Not on kit.ctx: saving the Feishu settings reloads the plugin and disposes that context; the scenario closes it.
  const base = `http://127.0.0.1:${server.address().port}`
  const plugin = join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay', 'index.js')
  const lark = createRequire(plugin)('@larksuiteoapi/node-sdk')
  lark.defaultHttpInstance.interceptors.request.use((request) => {
    if (typeof request.url === 'string') request.url = request.url.replace(/^https:\/\/open\.(feishu\.cn|larksuite\.com)/, base)
    if (typeof request.baseURL === 'string') request.baseURL = request.baseURL.replace(/^https:\/\/open\.(feishu\.cn|larksuite\.com)/, base)
    return request
  })
  lark.WSClient.prototype.start = async function start() { this.liveStarted = true }
  lark.WSClient.prototype.close = function close() {}
  lark.WSClient.prototype.getConnectionStatus = function status() { return { state: 'connected' } }
  const register = lark.EventDispatcher.prototype.register
  lark.EventDispatcher.prototype.register = function patched(handles) { handler = handles['card.action.trigger'] ?? handler; return register.call(this, handles) }
  const now = entry => entry.patches.at(-1) ?? entry.card
  const buttonsOf = card => (card.body?.elements ?? []).flatMap(element => element.tag === 'form' ? element.elements : [element]).filter(element => element.tag === 'button')
  const fake = {
    cards,
    now,
    text: card => JSON.stringify(card),
    /** Open (orange) cards whose text holds `marker` and that have a button labelled `label`; newest first. */
    find(marker, label) {
      return [...cards.entries()].reverse().map(([id, entry]) => ({ id, card: now(entry) }))
        .find(({ card }) => card.header?.template === 'orange' && JSON.stringify(card).includes(marker) && buttonsOf(card).some(button => button.text?.content?.startsWith(label)))
    },
    async press(found, label, reason = '') {
      const button = buttonsOf(found.card).find(item => item.text?.content?.startsWith(label))
      if (button === undefined) return { missing: label }
      return handler({ operator: { open_id: APPROVER }, context: { open_message_id: found.id }, action: { value: button.behaviors[0].value, form_value: reason === '' ? {} : { reason } } })
    },
    connected: () => handler !== undefined,
    close: () => server.close(),
  }
  return fake
}

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  const feishu = await fakeFeishu(kit)
  const state = { chainId: undefined, head: undefined, worker: undefined, spawned: false, workerStage: 0, rounds: {}, blockedGoal: false, resumedSeen: false, rejectedSeen: false, holdF002Review: true }
  const chain = () => (state.chainId === undefined ? undefined : chainOf(kit, state.chainId))
  const features = () => featuresOf(kit, state.chainId)?.features ?? []
  const audit = () => (state.chainId === undefined ? [] : auditLines(kit, state.chainId, 500))
  // A reviewer gives its verdict once: after any tool result it ends the turn (a refusal is logged, not retried forever).
  const answered = body => {
    const last = lastText(kit, body)
    if (!/tool_result/.test(last)) return false
    if (!/"ok":\s*true/.test(last)) log('review refused', last.replace(/\s+/g, ' ').slice(0, 400))
    return true
  }
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const pendingWeb = () => (kit.ctx.get('typertGateway')?.getPendingRemoteEvents?.() ?? []).filter(event => event.event === 'approval/request')
  const done = { text: 'done for this turn' }
  const pwsh = round => ({ tool: 'pwsh', input: { command: `Write-Output ('ran-' + '${round}') # journey-${round}`, description: `journey ${round}`, sandbox_permissions: 'danger-full-access', justification: 'the build writes outside the workspace' } })
  const pass = (id, coverage) => ({ tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage, ...(coverage === 'full' ? {} : { rest: { what: 'the Linux run', kind: 'deferred', ref: 'issue #1' } }) }], note: `${id} done` } })

  model.fallback = async (body, record) => {
    // The chain id is known from the index as soon as relay_start ran: settle it before the role is read from the record.
    if (state.chainId === undefined && state.head !== undefined) state.chainId = kit.engine.chainIndex.entries()[0]?.chainId
    const { role, feature: id } = state.chainId === undefined ? { role: 'none' } : await roleOf(kit, chain, record.session)
    if (role === 'feature-review') {
      if (answered(body)) return done
      // F002's review is held until the person has pressed 全部接受 on the card that lists F001 only.
      if (id === 'F002') await waitFor(() => !state.holdF002Review, 'F002 review released', 300000)
      return { tool: 'relay_review', input: { verdicts: [{ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (role === 'final-review') {
      if (answered(body)) return done
      return { tool: 'relay_review', input: { verdicts: features().map(item => ({ id: item.id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: the three demo features map to the feature list', summary: 'the delivery matches the plan' } }
    }
    if (role === 'worker') {
      state.worker = record.session
      switch (state.workerStage) {
        case 0: state.workerStage = 1; return pwsh('A')
        case 1: state.rounds.A = sinceStep(body); state.workerStage = 2; return pwsh('B')
        case 2: state.rounds.B = sinceStep(body); state.workerStage = 3; return pass('F003', 'full')
        default: return done
      }
    }
    const text = JSON.stringify(body.messages)
    if (state.chainId === undefined) {
      if (text.includes(SENTENCE) && state.head === undefined) {
        state.head = record.session
        return { tool: 'relay_start', input: { objective: 'give demo three small features, F001 to F003' } }
      }
      return done
    }
    if (role !== 'head') return done
    const now = chain()
    if (now === undefined) return done
    if (/"ok":\s*false/.test(lastText(kit, body))) log('refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 400))
    const dir = join(kit.ws, '.relay', state.chainId)
    if (now.status === 'initializing') {
      const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
      if ((doc.features ?? []).length === 0) {
        const item = id => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node check.js', coverage: 'full', acceptance: [`running node check.js for ${id} exits 0`], files: [`src/${id}.js`], dependsOn: [], notes: '' })
        return { tools: [
          { tool: 'write', input: { file_path: join(dir, 'features.json'), content: JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [item('F001'), item('F002'), item('F003')] }, null, 2) } },
          { tool: 'write', input: { file_path: join(dir, 'PLAN.md'), content: '# Plan\n\nF001 and F002 here, F003 by a worker; each is checked with node check.js.\n' } },
        ] }
      }
      return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    }
    if (now.status !== 'active') return WAIT
    if (!audit().some(line => line.startsWith('commands.approved'))) return WAIT
    if (!state.spawned) {
      state.spawned = true
      return { tool: 'relay_spawn', input: { features: ['F003'], workerMcp: 'relay' } }
    }
    const list = features()
    const byId = id => list.find(item => item.id === id)
    if (state.workerStage < 3) return WAIT
    // smoke, not partial: a feature review that finds a match accepts partial coverage itself; smoke stays the person's.
    if (byId('F001')?.passes !== true) return pass('F001', 'smoke')
    if (byId('F002')?.passes !== true) return pass('F002', 'smoke')
    if (list.some(item => item.passes !== true)) return WAIT
    if (list.some(item => item.coverage !== 'full' && item.acceptedBy == null)) return WAIT
    if (now.sessions.some(session => typeof session.featureReview === 'string' && session.retiredAt == null)) return WAIT
    // As a model reading its tool results would: the head finishes once every feature's review has said match (a finish
    // before that skips the review not opened yet).
    const reviewed = audit().filter(line => line.startsWith('feature-review.passed ')).map(line => /"id":"([^"]+)"/.exec(line)?.[1])
    if (now.review?.outcome === undefined && !list.every(item => reviewed.includes(item.id))) return WAIT
    if (!state.blockedGoal) {
      // A condition that lasts across rounds: the model marks its goal blocked (DSH's own goal tool).
      // DSH takes action=blocked only in a goal round (or a person's turn): a turn the plugin's message woke is not one.
      const goal = kit.goal(kit.ctx.agents.get(state.head))
      if (goal?.id === undefined || !sinceStep(body).includes('<goal_round>')) return WAIT
      state.blockedGoal = true
      return { tool: 'update_goal', input: { goal_id: goal.id, revision: goal.revision, action: 'blocked', blocked_reason: 'the demo service the final check needs is down' } }
    }
    // Blocked until the person resumes the goal: the turn that marked it ends here.
    if (!state.resumePressed) return done
    if (now.blocker != null) return WAIT
    state.resumedSeen = true
    if (now.review?.outcome === 'rejected') {
      if (text.includes(REASON)) state.rejectedSeen = true
      if (!existsSync(join(kit.ws, 'README.md'))) return { tool: 'write', input: { file_path: join(kit.ws, 'README.md'), content: '# demo\n\n## 用法\n\nnode check.js\n' } }
      return { tool: 'relay_finish', input: { evidence: 'README.md has its 用法 section now; every feature passes; node check.js exits 0' } }
    }
    if (now.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return WAIT
  }

  const url = await loginUrl(kit)
  check(url !== undefined, 'the host printed its login URL on the console', kit.printed)
  if (url === undefined) return
  const { page, close } = await launchBrowser(kit.run)
  const shot = async (name) => { try { writeFileSync(join(kit.run, `${name}.png`), await page.screenshot()) } catch { /* the page is gone */ } }
  try {
    await page.goto(url)
    // ---- 1. the Feishu app on the settings page, saved; the test card --------------------------------------------
    await openRelay(kit, page)
    await openSettings(page)
    check(await page.waitFor(`document.querySelector('#rp-set-field-feishuAppId') ? true : null`, 15000) === true, 'the settings page shows the Feishu fields')
    const engineBefore = kit.engine
    // A stored secret is never drawn: its field opens on the row's own button.
    await page.evaluate(`[...document.querySelectorAll('.rp-set-row')].find(node => node.innerText.includes('飞书 App Secret'))?.querySelector('button')?.click()`)
    await page.waitFor(`document.querySelector('#rp-set-field-feishuAppSecret') ? true : null`, 5000)
    const filled = await page.evaluate(`(() => {
      const set = (key, value) => {
        const input = document.querySelector('#rp-set-field-' + key)
        if (!input) return key + ' missing'
        const proto = input.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value)
        input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return null
      }
      const enabled = document.querySelector('#rp-set-field-feishuEnabled')
      if (!enabled) return 'feishuEnabled missing'
      if (!enabled.checked) enabled.click()
      return [set('feishuAppId', 'cli_live_app'), set('feishuAppSecret', 'live_secret'), set('feishuChatId', 'oc_live'), set('feishuApprovers', '${APPROVER}'), set('workerApproval', 'ask')].filter(Boolean)
    })()`)
    check(Array.isArray(filled) && filled.length === 0, 'the Feishu app, its approver and 「工作会话审批 ask」 are filled in', filled)
    await page.waitFor(`[...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效' && !node.disabled) ? true : null`, 10000)
    await page.evaluate(`[...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效').click()`)
    const savedNote = await page.waitFor(`document.querySelector('.rp-set-bar [role=status]')?.innerText || null`, 20000)
    check(typeof savedNote === 'string' && savedNote.includes('已保存'), 'the page says the settings were saved', savedNote)
    const reloaded = await waitFor(() => kit.engine !== engineBefore && kit.engine.config.feishuEnabled === true && kit.engine.config.feishuApprovers === APPROVER && kit.engine.config.workerApproval === 'ask', 'the plugin reloaded with the Feishu app', 30000)
    check(reloaded === true, 'the plugin runs with the saved Feishu settings', { feishuEnabled: kit.engine.config.feishuEnabled, approvers: kit.engine.config.feishuApprovers, workerApproval: kit.engine.config.workerApproval })
    await waitFor(() => feishu.connected(), 'the Feishu long connection', 30000)
    // The page after the plugin reloaded: back to the settings page (a person reopens it) and press the test button.
    await page.goto(url)
    await openRelay(kit, page)
    await openSettings(page)
    const testButton = await page.waitFor(`(() => { const button = [...document.querySelectorAll('.rp-set-row button')].find(node => node.innerText.trim() === '发送测试卡片'); if (!button) return null; button.click(); return true })()`, 20000)
    check(testButton === true, 'the settings page has 「发送测试卡片」')
    const testResult = await page.waitFor(`(() => { const row = [...document.querySelectorAll('.rp-set-row')].find(node => node.innerText.includes('发送测试卡片')); const note = row?.querySelector('[role=status]'); return note ? { ok: note.className.includes('rp-ok'), text: note.innerText } : null })()`, 20000)
    check(testResult?.ok === true, 'the test card went out and the page says so', testResult)
    check(feishu.cards.size >= 1, 'the fake Feishu received the test card', feishu.cards.size)

    // ---- 2. one sentence starts the chain; the verify commands are approved on Feishu ------------------------------
    await page.goto(url)
    await sendChat(kit, page, SENTENCE)
    const started = await waitFor(() => kit.engine.chainIndex.entries()[0]?.chainId, 'the chain', 60000)
    state.chainId = started
    check(state.chainId !== undefined, 'the sentence typed in the chat started a chain', kit.engine.chainIndex.entries())
    if (state.chainId === undefined) return
    check(await waitFor(() => chain()?.status === 'active', 'the list frozen', 60000) === true, 'the head wrote the feature list and froze it', { status: chain()?.status })
    const commandsCard = await waitFor(() => feishu.find('', '批准这些命令'), 'the approve-commands card', 45000)
    check(commandsCard !== undefined, 'Feishu got the card to approve the verify commands')
    await openRelay(kit, page)
    await openInbox(page)
    check(await page.waitFor(`${cardWith('批准验证命令')} ? true : null`, 20000) === true, 'the web panel lists the same to-do', await rpText(page))
    if (commandsCard === undefined) return
    log('press approve-commands', await feishu.press(commandsCard, '批准这些命令'))
    check(await waitFor(() => audit().some(line => line.startsWith('commands.approved')), 'commands approved', 15000) === true, 'the press on the card approved the verify commands', audit().slice(-5))
    check(await page.waitFor(`!(${cardWith('批准验证命令')}) || null`, 20000) === true, 'the to-do left the web panel', await rpText(page))

    // ---- 3. a worker's commands: Feishu allows the first, the web card the second -----------------------------------
    const roundA = await waitFor(() => feishu.find('journey-A', '允许本次') && pendingWeb().length === 1 && feishu.find('journey-A', '允许本次'), 'round A on Feishu and the web', 90000)
    check(roundA !== undefined, 'the worker\'s approval shows on Feishu and on the web at once', { cards: feishu.cards.size, web: pendingWeb().length, stage: state.workerStage })
    if (roundA === undefined) return
    log('press allow A', await feishu.press(roundA, '允许本次'))
    check(await waitFor(() => state.workerStage >= 2, 'round A answered', 30000) === true && /ran-A/.test(state.rounds.A ?? ''), 'allowed on Feishu, the worker\'s command ran and it went on', state.rounds.A)
    check(await waitFor(() => pendingWeb().length === 0 || state.workerStage >= 2 && !pendingWeb().some(event => JSON.stringify(event).includes('journey-A')), 'web card A gone', 10000) === true, 'the web card of A was taken back')
    const roundB = await waitFor(() => feishu.find('journey-B', '允许本次') && pendingWeb().length === 1 && feishu.find('journey-B', '允许本次'), 'round B on Feishu and the web', 60000)
    check(roundB !== undefined, 'the second approval shows on Feishu and on the web')
    if (roundB === undefined) return
    const allowedOnWeb = await allowOnWeb(kit, page, url, state.worker)
    check(allowedOnWeb === true, 'the person allowed the second command on the web card', allowedOnWeb)
    check(await waitFor(() => state.workerStage >= 3, 'round B answered', 30000) === true && /ran-B/.test(state.rounds.B ?? ''), 'allowed on the web, the command ran', state.rounds.B)
    const patchedB = await waitFor(() => feishu.cards.get(roundB.id)?.patches.some(card => /已由网页/.test(JSON.stringify(card))), 'card B updated', 15000)
    check(patchedB === true, 'the Feishu card says the web answered it', feishu.cards.get(roundB.id)?.patches.map(card => JSON.stringify(card).slice(0, 200)))
    const late = await feishu.press(roundB, '允许本次')
    log('late press B', late)
    check(/已经处理过|不在等待/.test(JSON.stringify(late)) && late?.toast?.type !== 'success', 'a press on the answered card is told it was handled already', late)

    // ---- 4. partial coverage: 全部接受 takes only what the card lists ------------------------------------------------
    const coverageCard = await waitFor(() => feishu.find('F001', '全部接受'), 'the coverage card listing F001', 120000)
    check(coverageCard !== undefined, 'Feishu got the partial-coverage card', { features: features().map(item => `${item.id}:${item.passes}:${item.coverage}`) })
    if (coverageCard === undefined) return
    const listed = JSON.stringify(coverageCard.card)
    check(listed.includes('F001') && !listed.includes('F002 '), 'the card lists F001, not F002 (still under review)', listed.slice(0, 400))
    log('press accept-coverage', await feishu.press(coverageCard, '全部接受'))
    const firstAccepted = await waitFor(() => features().find(item => item.id === 'F001')?.acceptedBy != null, 'F001 accepted', 15000)
    check(firstAccepted === true && features().find(item => item.id === 'F002')?.acceptedBy == null, 'only F001 (on the card) was accepted', features().map(item => `${item.id}:${item.coverage}:${item.acceptedBy ?? '-'}`))
    state.holdF002Review = false
    const secondCard = await waitFor(() => feishu.find('F002', '全部接受'), 'the coverage card for F002', 90000)
    check(secondCard !== undefined, 'after F002\'s review a card for it came')
    if (secondCard !== undefined) log('press accept-coverage F002', await feishu.press(secondCard, '全部接受'))
    check(await waitFor(() => features().every(item => item.coverage === 'full' || item.acceptedBy != null), 'all accepted', 15000) === true, 'F002 accepted from its own card')

    // ---- 5. a blocked goal is resumed from its card --------------------------------------------------------------
    const goalCard = await waitFor(() => feishu.find('', '恢复目标并继续'), 'the resume-goal card', 90000)
    check(goalCard !== undefined, 'the blocked goal brings a card with 「恢复目标并继续」', { blocker: chain()?.blocker, goal: kit.goal(kit.ctx.agents.get(state.head)) })
    if (goalCard === undefined) return
    state.resumePressed = true
    log('press resume-goal', await feishu.press(goalCard, '恢复目标并继续'))
    check(await waitFor(() => chain()?.blocker == null && kit.goal(kit.ctx.agents.get(state.head))?.phase !== 'blocked', 'goal resumed', 20000) === true, 'the press resumed the goal and cleared the blocker', { blocker: chain()?.blocker, goal: kit.goal(kit.ctx.agents.get(state.head))?.phase })
    check(await waitFor(() => state.resumedSeen, 'the head goes on', 60000) === true, 'the chain really went on (the head took its next step)')

    // ---- 6. reject on the card with a reason; after the rework accept on the card -----------------------------------
    const acceptCard = await waitFor(() => feishu.find('', '验收通过'), 'the acceptance card', 150000)
    check(acceptCard !== undefined, 'Feishu got the acceptance card', { status: chain()?.status, review: chain()?.review })
    if (acceptCard === undefined) return
    log('press reject', await feishu.press(acceptCard, '驳回', REASON))
    check(await waitFor(() => audit().some(line => line.startsWith('chain.rejected') && line.includes('用法')), 'rejected', 15000) === true, 'the rejection with its reason is recorded', audit().slice(-5))
    const secondAccept = await waitFor(() => { const found = feishu.find('', '验收通过'); return found !== undefined && found.id !== acceptCard.id ? found : undefined }, 'a new acceptance card', 150000)
    check(secondAccept !== undefined, 'after the rework a new acceptance card came', { status: chain()?.status })
    check(state.rejectedSeen, 'the head\'s request after the rejection carried the reason')
    check(existsSync(join(kit.ws, 'README.md')) && readFileSync(join(kit.ws, 'README.md'), 'utf8').includes('## 用法'), 'the rework did what the reason asked')
    if (secondAccept === undefined) return
    log('press accept', await feishu.press(secondAccept, '验收通过'))
    check(await waitFor(() => chain()?.status === 'done', 'done', 15000) === true, 'accepting on the card finished the chain', chain()?.review)
    const settled = await waitFor(() => { const entry = feishu.cards.get(secondAccept.id); const card = feishu.now(entry); return card.header?.template !== 'orange' && card }, 'the card settled', 15000)
    // The settled card ends with the outcome line (lib/feishu.js settledCard): 「已验收」 for an accepted delivery.
    const outcome = settled ? JSON.stringify(settled.body?.elements?.at(-1) ?? null) : undefined
    check(settled !== undefined && settled.header?.template === 'green' && /已验收/.test(outcome), 'the card shows the chain done', outcome)
    check(feishu.find('', '') === undefined || ![...feishu.cards.values()].some(entry => feishu.now(entry).header?.template === 'orange' && JSON.stringify(feishu.now(entry)).includes(state.chainId.slice(0, 8))), 'no open card of this chain is left on Feishu')
    await page.goto(url)
    await openRelay(kit, page)
    // The 「已结束」 toggle carries its count beside the label; it opens the finished chains in the rail.
    await page.waitFor(`(() => { const toggle = document.querySelector('.rp-ended-toggle'); if (!toggle) return null; if (!toggle.classList.contains('rp-open')) toggle.click(); return true })()`, 20000)
    const row = await page.waitFor(`(() => { const row = [...document.querySelectorAll('button, a, [role=button]')].find(node => (node.innerText ?? '').includes('give demo three small features')); if (!row) return null; row.click(); return true })()`, 20000)
    const doneOnWeb = await page.waitFor(`document.querySelector('.rp-page')?.innerText.includes('已完成验收') || null`, 20000)
    check(row === true && doneOnWeb === true, 'the web panel shows the chain done', await rpText(page))
    const badge = await page.waitFor(`document.querySelector('.relay-nav-count') ? null : true`, 20000)
    check(badge === true, 'the sidebar badge is at zero', await page.evaluate(`document.querySelector('.relay-nav-count')?.innerText ?? null`))
    await openInbox(page)
    log('audit', audit().map(line => line.split(' ')[0]).join(' '))
  } catch (error) {
    await shot('journey-feishu-approver-error')
    throw error
  } finally {
    await shot('journey-feishu-approver-end')
    await close()
    feishu.close()
  }
}

/** Open the worker's session in the web app and press 允许 on DSH's own approval card there. */
async function allowOnWeb(kit, page, url, sessionId) {
  // Through the panel: the approval card in the to-dos has 「去会话」, which opens the worker's session in the app.
  await page.goto(url)
  await openRelay(kit, page)
  await openInbox(page)
  const opened = await page.waitFor(`(() => {
    const card = [...document.querySelectorAll('article.rp-card')].find(node => node.innerText.includes('等待审批') && node.innerText.includes('pwsh'))
    const go = card && [...card.querySelectorAll('button')].find(node => node.innerText.trim() === '去会话')
    if (!go) return null
    go.click()
    return true
  })()`, 20000)
  if (opened !== true) return `no 去会话 on an approval card for ${sessionId}: ${await rpText(page)}`
  const pressed = await page.waitFor(`(() => {
    const button = [...document.querySelectorAll('button')].find(node => /^允许/.test(node.innerText.trim()))
    if (!button) return null
    button.click()
    return true
  })()`, 30000)
  if (pressed !== true) {
    writeFileSync(join(kit.run, 'web-approval.png'), await page.screenshot())
    return await page.evaluate('document.body.innerText.slice(0, 600)')
  }
  return true
}
