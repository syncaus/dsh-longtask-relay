// H18: the to-dos that wait for a person, on the real host. The rows of the review's 2.18 table are made on several chains;
// the panel's interface (relay/listChains inbox), its badge (client.js attentionStateOf over that answer), Feishu (the
// plugin's own SDK, its HTTP calls sent to a fake Feishu server here) and the webhook (a local HTTP server) must list
// the same items; pressing an item's button (in the panel, or on its Feishu card) takes it out of all of them.
//
// Made by the real flow: a head's blocker with options, a head pausing its own chain, a planning head's blocked=true,
// a head whose round ended in a model error (its goal stopped), a chain whose directory went, a planning chain over the
// token cap, a chain under its final review over the token cap, a worker that asks a person to act, a worker whose goal
// used up its rounds, a chain whose source baseline waits to be confirmed, and (phase 2) a restart of the host. The plugin
// acts on three of them by itself: the stopped head's goal is resumed after a backoff (H07; listed while it waits), the
// worker out of rounds gets more rounds (H07; then its features go back to the head) and the heads are loaded again after
// the restart (H05): those two are listed nowhere.
// Written straight to the chain record (seeded): a failed handoff and a review that did not open; the plugin's own
// writers for those need a session that does not open, which the host gives no way to cause.
// Not pressed here: raise-budget (it saves the settings, which reloads the plugin and this driver with it until U03a
// makes the caps hot; U03a's save-settings presses it) and retry-review (the fault here is seeded, with feature reviews
// off, so there is no review to reopen; test/unit/u01.test.mjs and u04.test.mjs press it on the reviews themselves).
// A review the cap stopped lists the cap, not a restart (it would stop again).
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, firstText, lastText, mark, startChain, storeOf } from '../lib.mjs'
import { loadClient } from '../../unit/client-kit.mjs'

export const sources = ['H18']
export const config = { requireCommandApproval: false, featureReview: false, maxChainTokens: 3_000_000 }
export const timeout = 300

const HANG = { text: 'waiting', delay: 10 * 60_000 }
const APPROVER = 'ou_live_owner'

/** A fake Feishu (its REST calls, recorded) and a webhook receiver on one local port; the plugin's SDK is pointed at it. */
async function fakeServices(kit, before = {}) {
  // What the earlier phase's Feishu and webhook received carries over a restart, as the real ones would.
  const posts = [...(before.posts ?? [])]
  const cards = new Map(before.cards ?? []) // message id -> { card, patches: [] }
  let handler
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const body = text === '' ? {} : JSON.parse(text)
      const path = req.url.split('?')[0]
      const reply = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/hook') { posts.push(body); return reply({ ok: true }) }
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
  kit.ctx.effect(() => () => server.close(), 'fake feishu and webhook')
  const base = `http://127.0.0.1:${server.address().port}`
  // The SDK the plugin loads (the same module instance: its node_modules is a junction to this one).
  const plugin = join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay', 'index.js')
  const lark = createRequire(plugin)('@larksuiteoapi/node-sdk')
  lark.defaultHttpInstance.interceptors.request.use((request) => {
    if (typeof request.url === 'string') request.url = request.url.replace(/^https:\/\/open\.(feishu\.cn|larksuite\.com)/, base)
    if (typeof request.baseURL === 'string') request.baseURL = request.baseURL.replace(/^https:\/\/open\.(feishu\.cn|larksuite\.com)/, base)
    return request
  })
  // The long connection is the one part not faked over the network: presses come in through the handler it registers.
  lark.WSClient.prototype.start = async function start() { this.liveStarted = true }
  lark.WSClient.prototype.close = function close() {}
  lark.WSClient.prototype.getConnectionStatus = function status() { return { state: 'connected' } }
  const register = lark.EventDispatcher.prototype.register
  lark.EventDispatcher.prototype.register = function patched(handles) { handler = handles['card.action.trigger'] ?? handler; return register.call(this, handles) }
  Object.assign(kit.engine.config, {
    feishuEnabled: true, feishuAppId: 'cli_live', feishuAppSecret: 'live_secret', feishuChatId: 'oc_live', feishuApprovers: APPROVER,
    notifyEnabled: true, notifyWebhook: `${base}/hook`,
  })
  const keyOfCard = card => (card.body?.elements ?? []).flatMap(element => [element, ...(element.elements ?? [])]).map(element => element.behaviors?.[0]?.value?.key).find(key => typeof key === 'string')
  const textOfCard = card => card.body?.elements?.[0]?.text?.content
  return {
    posts,
    cards,
    /** Cards still open (orange, not settled), by the key their buttons carry or the item whose text they show. */
    liveCards(known) {
      const out = new Map()
      for (const [id, entry] of cards) {
        const now = entry.patches.at(-1) ?? entry.card
        if (now.header?.template !== 'orange') continue
        const key = keyOfCard(now) ?? [...known.values()].find(item => item.text === textOfCard(now))?.key
        out.set(key ?? `?${id}`, { id, card: now })
      }
      return out
    },
    press: (messageId, value) => handler({ operator: { open_id: APPROVER }, context: { open_message_id: messageId }, action: { value, form_value: {} } }),
  }
}

/** Every to-do the four places show now; `known` collects each item ever listed (a webhook post is matched to one). */
async function fourPlaces(kit, fake, client, attentionItems, known) {
  const listed = await kit.panel('listChains')
  for (const item of listed.inbox) known.set(item.key, item)
  // What the webhook watch sends for each item (the same call it makes, chain titles included).
  const notices = attentionItems(kit.engine)
  // An item is told once per key; a count in its text (a budget item's tokens) may have grown since: digits do not count.
  const shape = text => String(text).replace(/\d+/g, '#')
  const told = new Set(fake.posts.map(post => notices.find(notice => notice.title === post.title && shape(notice.text) === shape(post.text))?.key).filter(Boolean))
  const cards = client.rpBuildItems(listed.chains, {}, [], listed.inbox)
  return {
    listed,
    keys: listed.inbox.map(item => item.key).sort(),
    badge: client.attentionStateOf(listed.chains, [], listed.inbox).total,
    acting: listed.inbox.filter(item => item.kind !== 'write-fault').length,
    cardChains: new Set(cards.map(card => card.chainId)),
    webhook: told,
    feishu: new Set(fake.liveCards(known).keys()),
  }
}

/** Wait until Feishu and the webhook caught up with the inbox, then check the four agree. */
async function agree(kit, fake, client, attentionItems, known, label) {
  let seen
  await kit.waitFor(async () => {
    seen = await fourPlaces(kit, fake, client, attentionItems, known)
    return seen.keys.every(key => seen.webhook.has(key)) && seen.keys.length === seen.feishu.size && seen.keys.every(key => seen.feishu.has(key))
  }, `${label}: Feishu and the webhook catch up`, 45000)
  kit.log(`${label}: inbox`, seen.keys)
  kit.check(seen.keys.every(key => seen.webhook.has(key)), `${label}: the webhook told every item the panel lists`, seen.keys.filter(key => !seen.webhook.has(key)))
  kit.equal([...seen.feishu].sort(), seen.keys, `${label}: Feishu has an open card for exactly the items the panel lists`)
  kit.equal(seen.badge, seen.acting, `${label}: the badge counts the cards of the same items`)
  kit.check(seen.listed.inbox.every(item => seen.cardChains.has(item.chainId)), `${label}: the panel has a card for every chain with an item`)
  return seen
}

/** A git workspace beside the run's own. */
function workspace(kit, name) {
  const dir = join(kit.run, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'check.js'), 'process.exit(0)\n')
  const git = (...rest) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...rest], { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'live@example.invalid')
  git('config', 'user.name', 'live')
  git('config', 'core.autocrlf', 'false')
  git('add', 'check.js')
  git('commit', '-q', '-m', 'init')
  return dir
}

/** The model of each chain in this scenario, by the tag in its head's first message. */
function playRoles(kit, roles, chainIds) {
  kit.model.fallback = (body) => {
    const first = firstText(kit, body)
    const afterTool = /^\[tool_result/.test(lastText(kit, body).trim())
    if (/<relay_delegation>/.test(first)) {
      // ROUNDS' worker only works: the scenario cuts its goal's rounds to the ones it used.
      if (chainIds.ROUNDS !== undefined && first.includes(chainIds.ROUNDS)) return afterTool ? { text: 'noted' } : { text: 'working on F002', delay: 800 }
      if (afterTool) return { text: 'raised it' }
      if (roles.worker.done) return HANG
      roles.worker.done = true
      return { tool: 'relay_checkpoint', input: { blocked: true, blocker: { kind: 'external', who: 'human', action: 'plug the hardware key into the build machine' } } }
    }
    const tag = Object.keys(roles).find(name => first.includes(`${name}-HEAD`))
    if (tag === undefined) return HANG
    const role = roles[tag]
    if (afterTool) return role.afterFinish !== undefined && chainIds[tag] !== undefined && chainOf(kit, chainIds[tag])?.status === 'reviewing' ? role.afterFinish : { text: 'noted' }
    // By its title (the objective): the request may come before startChain returns the chain's id.
    const chainId = chainIds[tag] ?? kit.engine.status().find(entry => entry.title === `${tag.toLowerCase()} demo`)?.chainId
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return { text: 'starting', delay: 300 }
    if (chain.status === 'initializing') {
      if (role.hold) return HANG
      return role.listWritten ? { tool: 'relay_checkpoint', input: { note: 'freeze the list' } } : { text: 'writing the list', delay: 300 }
    }
    if (Array.isArray(role.steps)) return role.steps.shift() ?? HANG
    if (role.done) return HANG
    role.done = true
    return role.step(chain)
  }
}

export const phases = [
  async (kit) => {
    const { log, check, equal, waitFor } = kit
    const fake = await fakeServices(kit)
    const client = loadClient(['rpBuildItems', 'attentionStateOf'])
    const { attentionItems } = await import(new URL('../../../lib/notify-watch.js', import.meta.url).href)
    const known = new Map()
    const chainIds = {}
    const roles = {
      BLOCKER: { step: () => ({ tool: 'relay_checkpoint', input: { blocked: true, blocker: { kind: 'decision', who: 'human', action: 'which store backs the cache?', options: ['sqlite', 'postgres'], recommend: { option: 1, why: 'one file, no server to run' } } } }) },
      PAUSE: { step: () => ({ tool: 'relay_control', input: { action: 'pause', reason: 'waiting for the staging deploy of 4f2c' } }) },
      PLANNING: { step: () => ({ tool: 'relay_checkpoint', input: { blocked: true, note: 'the API owner has to say which version we target' } }) },
      // H07: the plugin resumes the goal after a minute (then waits 2 minutes): the round it resumes fails again, so the
      // head is still stopped when the panel is read. Emptied before its resume-goal is pressed.
      STALLED: { steps: [1, 2].map(() => ({ error: { status: 400, type: 'invalid_request_error', message: 'the fake model refuses this round' } })) },
      HANDOFF: { step: () => HANG },
      FAULT: { step: () => HANG },
      GONE: { step: () => HANG },
      BUDGET: { step: () => ({ text: 'a long think', usage: { input_tokens: 4_000_000, output_tokens: 20 } }) },
      SPAWN: { step: () => ({ tool: 'relay_spawn', input: { features: ['F002'], note: 'take F002' } }) },
      ROUNDS: { step: () => ({ tool: 'relay_spawn', input: { features: ['F002'], note: 'take F002' } }) },
      // Passes both, finishes; the final review then waits (its model never answers) and the usage of the head's words after
      // relay_finish passes the cap: on the finish call itself the cap could stop the head before its finish was taken.
      REVIEWING: { afterFinish: { text: 'waiting for the review', usage: { input_tokens: 4_000_000, output_tokens: 20 } }, steps: [
        { tool: 'relay_checkpoint', input: { features: ['F001', 'F002'].map(id => ({ id, passes: true, evidence: `ran node check.js for ${id}: exit 0`, coverage: 'full' })) } },
        { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } },
      ] },
      worker: {},
    }
    playRoles(kit, roles, chainIds)
    for (const tag of Object.keys(roles).filter(name => name !== 'worker')) {
      const cluster = tag === 'PLANNING' || tag === 'BUDGET'
      // GONE works in a workspace of its own, removed whole below (GitHub #45: the directory went with its workspace).
      const cwd = tag === 'GONE' ? workspace(kit, 'ws-gone') : kit.ws
      const started = await startChain(kit, [feature('F001'), feature('F002')], { tag: `${tag}-HEAD`, cluster, objective: `${tag.toLowerCase()} demo`, cwd })
      chainIds[tag] = started.chainId
      roles[tag].listWritten = true
      roles[tag].cwd = cwd
      log(`${tag}: chain ${started.chainId}`)
    }
    // SOURCES: a chain started from a source baseline waits for a person to confirm the baseline (its head holds meanwhile).
    mkdirSync(join(kit.ws, '.relay', 'sets'), { recursive: true })
    writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), '- [S1] cache store\n  pick a store for the cache\n  bar: the cache answers from the store\n')
    roles.SOURCES = { hold: true }
    const sourcesHead = await kit.open()
    kit.model.play(mark('SOURCES-HEAD'), [{ tool: 'relay_start', input: { objective: 'sources demo', sources: '.relay/sets/demo.md' } }, { text: 'chain started' }])
    await kit.say(sourcesHead.id, 'SOURCES-HEAD: please start the chain from the baseline')
    chainIds.SOURCES = (await waitFor(() => kit.engine.locate(sourcesHead.session)?.chain, 'the sources chain', 30000))?.chainId
    log(`SOURCES: chain ${chainIds.SOURCES}`)
    // relay_start confirms the baseline as imported; the baseline changed afterwards waits for a person.
    writeFileSync(join(kit.ws, '.relay', 'sets', 'demo.md'), '- [S1] cache store\n  pick a store for the cache\n  bar: the cache answers from the store\n- [S2] cache expiry\n  entries expire after an hour\n  bar: an entry an hour old is read again\n')
    const statusOf = tag => chainOf(kit, chainIds[tag])?.status
    check(await waitFor(() => ['BLOCKER', 'PAUSE', 'STALLED', 'HANDOFF', 'FAULT', 'GONE', 'SPAWN', 'ROUNDS', 'REVIEWING'].every(tag => statusOf(tag) !== 'initializing'), 'the lists frozen', 40000), 'the active chains froze their lists')
    // Seeded rows (see the header) and the directory that goes.
    const seed = (tag, change) => storeOf(kit, chainIds[tag]).update(chainIds[tag], change)
    seed('HANDOFF', (record) => { record.status = 'paused'; record.pausedBy = 'handoff-failed'; record.lastError = 'handoff: the next session did not open (seeded)' })
    seed('FAULT', (record) => { record.reviewFault = { what: 'the review of F001', reason: 'no background session place (seeded)', at: new Date().toISOString(), count: 1 } })
    rmSync(roles.GONE.cwd, { recursive: true, force: true, maxRetries: 5 })
    kit.engine.statusCache = null
    // The model's own states.
    check(await waitFor(() => chainOf(kit, chainIds.BLOCKER)?.blocker != null, 'the blocker', 30000), 'BLOCKER: the head raised a blocker with options')
    check(await waitFor(() => chainOf(kit, chainIds.PAUSE)?.pausedBy === 'session', 'the pause', 30000), 'PAUSE: the head paused its own chain')
    check(await waitFor(() => chainOf(kit, chainIds.PLANNING)?.planningNote != null, 'the planning note', 30000), 'PLANNING: the planning head reported blocked=true')
    check(await waitFor(() => kit.model.requests.some(record => record.step?.error !== undefined), 'the failed round', 30000), 'STALLED: a round of the head ended in a model error')
    const worker = await waitFor(() => (chainOf(kit, chainIds.SPAWN)?.sessions ?? []).find(session => session.role !== 'head' && session.blocker != null), 'the worker blocker', 40000)
    check(worker !== undefined, 'SPAWN: the worker asked a person to act')
    // ROUNDS: its worker's goal gets no more rounds than it used: once its round ends, the goal stops (round limit). H07:
    // the plugin raises its rounds itself (then gives its features back to the head), so it is no person's to-do.
    const roundsWorker = await waitFor(() => (chainOf(kit, chainIds.ROUNDS)?.sessions ?? []).find(session => session.role === 'worker' && session.retiredAt == null && kit.ctx.agents.get(session.sessionId) !== undefined), 'the ROUNDS worker', 40000)
    if (roundsWorker !== undefined) {
      const agent = kit.ctx.agents.get(roundsWorker.sessionId)
      const view = await waitFor(() => { const got = kit.ctx.goals.get(agent); return got?.roundsStarted > 0 && got }, 'the worker goal', 20000)
      try { kit.ctx.goals.edit(agent, { id: view.id, revision: view.revision }, { maxGoalRounds: view.roundsStarted }) } catch (error) { log('goal edit refused', error.message) }
      const raised = await waitFor(() => auditLines(kit, chainIds.ROUNDS, 400).some(line => line.startsWith('goal.resumed') && line.includes(roundsWorker.sessionId) && line.includes('"why":"round-limit"')), 'the plugin raises the worker\'s rounds', 30000)
      check(raised === true, 'ROUNDS: the worker used up its goal rounds and the plugin raised them itself', kit.goal(agent))
    } else check(false, 'ROUNDS: the worker opened')
    // The cap stops the reviewer (lib/engine.js noteUsage cancels it): the review ends without a verdict.
    check(await waitFor(() => chainOf(kit, chainIds.REVIEWING)?.pausedBy === 'review-failed', 'the final review stopped', 40000), 'REVIEWING: the final review the cap stopped', statusOf('REVIEWING'))
    // States that are a person's only after a while: the grace is two minutes; it is taken as passed.
    const pastGrace = async () => {
      await kit.panel('listChains')
      for (const [key, at] of kit.engine.inboxSince ?? new Map()) kit.engine.inboxSince.set(key, at - 3 * 60_000)
    }
    // The plugin's own resume a minute after the stop fails too, and its next comes two minutes later: pressed around the
    // first one, resume-goal could find the head just resumed and its item gone.
    check(await waitFor(() => kit.model.requests.filter(record => record.step?.error !== undefined).length >= 2, 'the plugin\'s own resume of the stopped head', 90000), 'STALLED: the round the plugin resumed by itself failed too')
    await waitFor(async () => { await pastGrace(); return (await kit.panel('listChains')).inbox.some(item => item.kind === 'stalled' && item.chainId === chainIds.STALLED) }, 'the stalled head', 30000)
    await waitFor(async () => (await kit.panel('listChains')).inbox.filter(item => item.kind === 'budget').length >= 2, 'the budget items', 30000)

    const seen = await agree(kit, fake, client, attentionItems, known, 'phase 1')
    const itemOf = (tag, kind) => seen.listed.inbox.find(item => item.chainId === chainIds[tag] && (kind === undefined || kind === 'any' || item.kind === kind))
    const rows = { BLOCKER: 'blocker', PAUSE: 'session-pause', PLANNING: 'planning-blocked', STALLED: 'stalled', HANDOFF: 'handoff-failed', FAULT: 'review-fault', GONE: 'any', BUDGET: 'budget', REVIEWING: 'budget', SOURCES: 'sources' }
    check(seen.listed.inbox.some(item => item.key === `tamper:${chainIds.GONE}:gone` && item.action?.type === 'delete-chain'), 'GONE: before a restart the chain whose workspace went reads as gone, with its delete button (P14)', seen.listed.inbox.filter(item => item.chainId === chainIds.GONE))
    check(!seen.listed.inbox.some(item => item.chainId === chainIds.REVIEWING && item.action?.type === 'restart-review'), 'REVIEWING: no restart of a review the cap would stop again')
    for (const [tag, kind] of Object.entries(rows)) check(itemOf(tag, kind) !== undefined, `${tag}: the panel lists a ${kind} item`, seen.listed.inbox.filter(item => item.chainId === chainIds[tag]).map(item => item.key))
    const workerItem = seen.listed.inbox.find(item => item.chainId === chainIds.SPAWN && item.kind === 'blocker' && item.action?.sessionId != null)
    check(workerItem !== undefined, 'SPAWN: the panel lists the worker\'s request')
    check(!seen.listed.inbox.some(item => item.chainId === chainIds.ROUNDS && item.kind === 'stalled'), 'ROUNDS: the worker whose rounds ran out is not listed: the plugin raised them', seen.listed.inbox.filter(item => item.chainId === chainIds.ROUNDS))
    check(!seen.listed.inbox.some(item => item.kind === 'error' && [chainIds.HANDOFF, chainIds.PLANNING].includes(item.chainId)), 'a failed handoff and a planning note are not told twice as errors')

    // Pressing: each item goes from all four places.
    const press = async (item, act, reason) => {
      if (item === undefined) return
      const before = await fourPlaces(kit, fake, client, attentionItems, known)
      let answer
      try { answer = await kit.panel('inboxAct', item.key, act, reason) } catch (error) { answer = { error: error.message } }
      log(`pressed ${act} on ${item.key}`, answer)
      check(answer?.error === undefined, `${item.key}: ${act} is taken`, answer)
      const after = await fourPlaces(kit, fake, client, attentionItems, known)
      check(!after.keys.includes(item.key), `${item.key}: gone from the panel after ${act}`)
      check(after.badge < before.badge, `${item.key}: the badge goes down after ${act}`, { before: before.badge, after: after.badge })
      const settled = await waitFor(async () => !(await fourPlaces(kit, fake, client, attentionItems, known)).feishu.has(item.key), `${item.key}'s card settled`, 30000)
      check(settled, `${item.key}: its Feishu card no longer asks`)
    }
    // First: within the two minutes before the plugin resumes that head again.
    roles.STALLED.steps = []
    await press(itemOf('STALLED', 'stalled'), 'resume-goal')
    await press(itemOf('BLOCKER', 'blocker'), 'choose:0')
    await press(itemOf('PLANNING', 'planning-blocked'), 'planning-note', 'target v2')
    await press(itemOf('HANDOFF', 'handoff-failed'), 'resume')
    // GONE: its delete button is pressed after the restart (phase 2), to see it listed the same way there.
    await press(workerItem, 'clear-blocker', 'the key is in')
    await press(itemOf('SOURCES', 'sources'), 'confirm-sources')
    // One press on the Feishu card itself.
    const pauseItem = itemOf('PAUSE', 'session-pause')
    const card = pauseItem === undefined ? undefined : fake.liveCards(known).get(pauseItem.key)
    const button = card?.card.body.elements.find(element => element.behaviors?.[0]?.value?.act === 'resume')
    check(button !== undefined, 'PAUSE: its Feishu card has a 继续 button')
    if (button !== undefined) {
      const toast = await fake.press(card.id, button.behaviors[0].value)
      log('feishu press', toast)
      check(toast?.toast?.type === 'success', 'PAUSE: pressing 继续 on the Feishu card is taken', toast)
      equal(statusOf('PAUSE'), 'active', 'PAUSE: the chain runs again')
      check(!(await kit.panel('listChains')).inbox.some(item => item.key === pauseItem.key), 'PAUSE: gone from the panel after the Feishu press')
    }
    kit.save({ chainIds, known: [...known.values()], posts: fake.posts, cards: [...fake.cards] })
  },
  async (kit) => {
    const { log, check } = kit
    kit.model.fallback = () => HANG
    const saved = kit.load()
    const { chainIds, known: before } = saved
    const fake = await fakeServices(kit, saved)
    const client = loadClient(['rpBuildItems', 'attentionStateOf'])
    const { attentionItems } = await import(new URL('../../../lib/notify-watch.js', import.meta.url).href)
    const known = new Map(before.map(item => [item.key, item]))
    await kit.panel('listChains')
    for (const [key, at] of kit.engine.inboxSince ?? new Map()) kit.engine.inboxSince.set(key, at - 3 * 60_000)
    const seen = await agree(kit, fake, client, attentionItems, known, 'phase 2')
    // H05: after the restart the plugin loads the heads itself (sessionController.resolveAgent), so none waits for a
    // person's 「打开链头」 (test/unit/u01.test.mjs lists and presses head-gone on a head left unloaded).
    const gone = seen.listed.inbox.filter(item => item.kind === 'head-gone')
    check(gone.length === 0, 'after the restart no head is listed as not loaded', seen.keys)
    const blockerHead = chainOf(kit, chainIds.BLOCKER)?.currentSessionId
    check(await kit.waitFor(() => blockerHead !== undefined && kit.ctx.agents.get(blockerHead) !== undefined, 'the BLOCKER head loaded', 30000), 'after the restart the plugin loaded the head itself', blockerHead)
    const missing = seen.listed.inbox.find(item => item.chainId === chainIds.GONE && item.action?.type === 'delete-chain')
    check(missing !== undefined, 'GONE: after the restart the chain whose directory went is listed with its delete button', seen.listed.inbox.filter(item => item.chainId === chainIds.GONE))
    const pressHere = async (item, act) => {
      let answer
      try { answer = await kit.panel('inboxAct', item.key, act) } catch (error) { answer = { error: error.message } }
      log(`pressed ${act} on ${item.key}`, answer)
      check(answer?.error === undefined, `${item.key}: ${act} is taken`, answer)
      check(!(await kit.panel('listChains')).inbox.some(entry => entry.key === item.key), `${item.key}: gone from the panel after ${act}`)
      check(await kit.waitFor(() => !fake.liveCards(known).has(item.key), `${item.key}'s card settled`, 30000), `${item.key}: its Feishu card no longer asks`)
    }
    if (missing !== undefined) await pressHere(missing, 'delete-chain')
    writeFileSync(join(kit.run, 'attention-matrix.json'), JSON.stringify({ chainIds, phase2: seen.keys }, null, 1))
  },
]
