// U02: questions and approvals reach someone who can answer them (H14 of .relay/sets/review-1.15.0.md).
// Each case is named after the source item and the H14 point it proves.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { inboxScan } from '../../lib/inbox.js'
import { buttonsOf } from '../../lib/feishu.js'
import { startFeishuWatch } from '../../lib/feishu-service.js'
import { HEAD_APPROVAL_TIMEOUT_MS, handleApprovalRequest, settledText } from '../../lib/head-approval.js'
import { handleQuestionRequest } from '../../lib/head-questions.js'
import { ASK_TOOL, REVIEWER_ASK_REFUSAL, WORKER_ASK_REFUSAL } from '../../lib/dsh-tool-policy.js'
import { loadClient } from './client-kit.mjs'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-u02-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const tick = () => new Promise(resolve => setImmediate(resolve))

/** A host with the plugin, DSH's ask_user_question tool, a chain headed by s1, a worker w1 and a reviewer r1. */
async function chainHost(t, config = {}) {
  const host = createHost({ plugin, config: { ...BASE, ...config } })
  t.after(() => host.dispose())
  host.services.tools.register({ name: ASK_TOOL, execute: async () => ({ answers: [] }) })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  await drive.endTurn()
  const { store } = host.engine.findChain(chainId)
  const change = (fn) => { store.update(chainId, fn); host.engine.statusCache = null }
  change((record) => {
    record.status = 'active'
    record.sessions.push({ sessionId: 'w1', role: 'worker', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: 's1' })
    record.sessions.push({ sessionId: 'r1', role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  const worker = host.open({ id: 'w1', cwd })
  const reviewer = host.open({ id: 'r1', cwd })
  return { host, drive, worker, reviewer, cwd, chainId, store, change }
}

const questionItems = (host, chainId) => inboxScan(host.engine).filter(item => item.chainId === chainId && item.kind === 'question')

test('H14 工作会话调 ask_user_question 被守卫拒掉，提示改提带选项的阻塞；评审员没有提问工具；链头照常能问', async (t) => {
  const { host } = await chainHost(t)
  const worker = await host.callTool('w1', ASK_TOOL, { questions: [{ id: 'q', question: 'which?' }] })
  assert.equal(worker.denied, WORKER_ASK_REFUSAL)
  assert.match(worker.denied, /relay_checkpoint blocker/)
  assert.match(worker.denied, /options/)
  const reviewer = await host.callTool('r1', ASK_TOOL, { questions: [{ id: 'q', question: 'which?' }] })
  assert.ok(reviewer.denied !== undefined, 'the reviewer is refused')
  assert.equal(host.drive('r1').tools.admitted(ASK_TOOL), false, 'the reviewer is not offered the question tool')
  assert.equal(host.drive('r1').tools.checkGuards({ name: ASK_TOOL }), REVIEWER_ASK_REFUSAL, 'and its guard says what to do instead')
  const head = await host.callTool('s1', ASK_TOOL, { questions: [{ id: 'q', question: 'which?' }] })
  assert.equal(head.denied, undefined, 'the head still asks')
})

test('H14 工作会话按提示提的带选项阻塞：链头收到、人在待办里看得到按钮，选了答案回到工作会话', async (t) => {
  const { host, chainId } = await chainHost(t)
  const blocked = await host.callTool('w1', 'relay_checkpoint', { blocked: true, blocker: { kind: 'decision', who: 'model', action: 'use plan A or B?', options: ['A', 'B'], recommend: { option: 1, why: 'smaller' } } })
  assert.ok(blocked.ok !== false, JSON.stringify(blocked))
  // The head is told now, or as soon as it is free (its first turn's prompt still waits in its inbox here).
  const headSees = JSON.stringify([host.stored.get('s1').events, host.engine.pendingNotices.get('s1') ?? []])
  assert.match(headSees, /relay_worker_blocked/, 'the head is told')
  assert.match(headSees, /relay_control action=continue sessionId=w1/, 'and how to answer it')
  const item = inboxScan(host.engine).find(entry => entry.chainId === chainId && entry.kind === 'blocker' && entry.action?.sessionId === 'w1')
  assert.ok(item, 'the worker\'s question is a to-do')
  assert.equal(item.action.type, 'answer-blocker')
  await host.remote.inboxAct(item.key, 'choose:1')
  const said = JSON.stringify(host.stored.get('w1').events)
  assert.match(said, /relay_blocker_answer/, 'the answer reaches the worker')
  assert.match(said, /option 2 \u2014 B|option 2 — B/)
})

test('H14 链头的提问进待办（面板、飞书按钮），在待办里选一项：答案回到链头的提问，网页卡被收回，待办消失', async (t) => {
  const { host, drive, chainId } = await chainHost(t)
  let webSignal
  const request = { agent: drive.agent, questions: [{ id: 'mode', question: 'Which mode?', options: [{ label: 'fast' }, { label: 'safe', description: 'slower' }] }], signal: new AbortController().signal }
  const answered = handleQuestionRequest(host.engine, request, () => {
    webSignal = request.signal
    return new Promise(() => {})
  })
  await tick()
  const [item] = questionItems(host, chainId)
  assert.ok(item, 'the head\'s question is a to-do')
  assert.match(item.text, /Which mode\?/)
  assert.match(item.text, /safe — slower/)
  const listed = host.remote.listChains().inbox.find(entry => entry.key === item.key)
  assert.deepEqual(listed.buttons.map(button => button.act), ['choose:0', 'choose:1', 'answer'], 'a button per option and an answer in words')
  await host.remote.inboxAct(item.key, 'choose:1')
  assert.deepEqual(await answered, { answers: [{ id: 'mode', selected: ['safe'] }] })
  assert.equal(webSignal.aborted, true, 'DSH\'s own card is taken back')
  assert.equal(questionItems(host, chainId).length, 0)
  assert.ok(host.engine.audit(chainId).some(record => record.kind === 'question.answered'))
})

test('H14 插件在宿主的 user-questions/request 上挂了链头提问：宿主发出的提问进待办，待办里答了网页卡收回', async (t) => {
  const { host, drive, chainId } = await chainHost(t)
  let webSignal
  const request = { agent: drive.agent, questions: [{ id: 'mode', question: 'Which mode?', options: [{ label: 'fast' }, { label: 'safe' }] }], signal: new AbortController().signal }
  host.ctx.emit('user-questions/request', request, () => {
    webSignal = request.signal
    return new Promise(() => {})
  })
  await tick()
  const [item] = questionItems(host, chainId)
  assert.ok(item, 'the question the host sent through its waterfall is a to-do')
  await host.remote.inboxAct(item.key, 'choose:0')
  assert.equal(webSignal?.aborted, true, 'DSH\'s own card is taken back')
})

test('H14 链头的提问在网页先答了：待办消失，再在待办答会说已回答', async (t) => {
  const { host, drive, chainId } = await chainHost(t)
  let answerWeb
  const request = { agent: drive.agent, questions: [{ id: 'a', question: 'Name?' }, { id: 'b', question: 'Port?' }] }
  const answered = handleQuestionRequest(host.engine, request, () => new Promise(resolve => { answerWeb = resolve }))
  await tick()
  const [item] = questionItems(host, chainId)
  assert.ok(item)
  assert.deepEqual(item.buttons ?? buttonsOf(item).map(button => button.act), ['answer'], 'several questions are answered in words')
  answerWeb({ answers: [{ id: 'a', selected: [], custom: 'x' }, { id: 'b', selected: [], custom: '1' }] })
  assert.equal((await answered).answers.length, 2)
  assert.equal(questionItems(host, chainId).length, 0)
  assert.throws(() => host.remote.answerQuestion(chainId, item.action.id, null, 'late'), /已经回答过/)
})

test('H14 链头的提问没有网页客户端（NO_PROVIDER）时仍在待办等，写的回答回到每个问题', async (t) => {
  const { host, drive, chainId } = await chainHost(t)
  const request = { agent: drive.agent, questions: [{ id: 'a', question: 'Name?' }, { id: 'b', question: 'Port?' }] }
  const answered = handleQuestionRequest(host.engine, request, () => Promise.reject(Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' })))
  await tick()
  const [item] = questionItems(host, chainId)
  assert.ok(item, 'still a to-do')
  await host.remote.inboxAct(item.key, 'answer', 'relay, 8080')
  assert.deepEqual(await answered, { answers: [{ id: 'a', selected: [], custom: 'relay, 8080' }, { id: 'b', selected: [], custom: 'relay, 8080' }] })
})

test('H14 工作会话的提问不进链头的待办（守卫没装上时交给宿主）', async (t) => {
  const { host, worker, chainId } = await chainHost(t)
  const answered = await handleQuestionRequest(host.engine, { agent: worker.agent, questions: [{ id: 'a', question: '?' }] }, () => Promise.resolve('host'))
  assert.equal(answered, 'host')
  assert.equal(questionItems(host, chainId).length, 0)
})

// ---- approvals ----

/** A worker's approval request; `next` stands for the rest of the waterfall (DSH's web card). */
const approvalRequest = (worker, extra = {}) => ({ agent: worker.agent, toolName: 'bash', callId: `call-${Math.random().toString(36).slice(2)}`, reason: 'run the tests', signal: new AbortController().signal, ...extra })

/** The two layers as the host composes them: the Feishu sidecar's listener first, then the relay's (head) listener, then the web card. */
function waterfall(ctx, engine, request, remote, web) {
  return handleApprovalRequest(ctx, engine, request, () => handleApprovalRequest(ctx, engine, request, web), { remote })
}

test('H14 配了飞书审批后网页仍出审批卡：网页先批算网页，飞书卡收回并写明已由网页处理', async (t) => {
  const { host, worker } = await chainHost(t)
  let feishuTaken
  let webCalled = false
  const request = approvalRequest(worker)
  const outcome = waterfall(host.ctx, host.engine, request,
    (_request, signal) => { feishuTaken = signal; return new Promise(() => {}) },
    () => { webCalled = true; return Promise.resolve('allowed-once') })
  assert.equal(await outcome, 'allowed-once')
  assert.equal(webCalled, true, 'the web card is asked while the Feishu card waits')
  assert.equal(feishuTaken.aborted, true, 'the Feishu card is taken back')
  assert.equal(settledText(feishuTaken.reason), '已由网页（DSH 会话里的审批卡）处理：允许本次')
})

test('H14 飞书先答算飞书，网页卡被收回', async (t) => {
  const { host, worker } = await chainHost(t)
  let webSignal
  const request = approvalRequest(worker)
  let answerFeishu
  const outcome = waterfall(host.ctx, host.engine, request,
    () => new Promise(resolve => { answerFeishu = resolve }),
    () => { webSignal = request.signal; return new Promise(() => {}) })
  await tick()
  assert.ok(webSignal !== undefined && !webSignal.aborted, 'the web card waits beside the Feishu one')
  answerFeishu('rejected')
  assert.equal(await outcome, 'rejected')
  assert.equal(webSignal.aborted, true, 'the web card is taken back')
})

test('H14 飞书断线（答不了）时网页能批', async (t) => {
  const { host, worker } = await chainHost(t)
  const outcome = waterfall(host.ctx, host.engine, approvalRequest(worker), async () => undefined, () => Promise.resolve('allowed-once'))
  assert.equal(await outcome, 'allowed-once')
})

test('H14 谁都答不了时是 unavailable，不是永不结束的 Promise（head-approval 109 行旧写法）', async (t) => {
  const { host, worker } = await chainHost(t, { headApprovesWorkers: true })
  // The head is not loaded: it cannot be told, so it is no answerer.
  host.unload('s1')
  const outcome = waterfall(host.ctx, host.engine, approvalRequest(worker), async () => undefined, () => Promise.resolve('unavailable'))
  assert.equal(await Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve('hung'), 500))]), 'unavailable')
})

test('H14 链头被告知了而网页、飞书都答不了：链头答了算；链头一直不答，到时限后 unavailable', async (t) => {
  const { host, worker } = await chainHost(t, { headApprovesWorkers: true })
  const first = waterfall(host.ctx, host.engine, approvalRequest(worker), async () => undefined, () => Promise.resolve('unavailable'))
  await tick()
  const [waiting] = host.engine.workerApprovals.pending()
  assert.ok(waiting, 'the head is told')
  host.engine.workerApprovals.decide(waiting.id, true)
  assert.equal(await first, 'allowed-once')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const second = waterfall(host.ctx, host.engine, approvalRequest(worker), async () => undefined, () => Promise.resolve('unavailable'))
  for (let i = 0; i < 5; i += 1) await tick()
  assert.equal(host.engine.workerApprovals.pending().length, 1)
  t.mock.timers.tick(HEAD_APPROVAL_TIMEOUT_MS + 1)
  t.mock.timers.reset()
  assert.equal(await second, 'unavailable')
  assert.equal(host.engine.workerApprovals.pending().length, 0)
})

// ---- the Feishu card itself ----

function fakeFeishu() {
  const cards = []
  const patches = []
  let trigger
  let state = 'connected'
  const sdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            create: async ({ data }) => { cards.push(JSON.parse(data.content)); return { data: { message_id: `om_${cards.length}` } } },
            patch: async ({ path, data }) => { patches.push({ messageId: path.message_id, card: JSON.parse(data.content) }); return { data: {} } },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class { register(handlers) { trigger = handlers['card.action.trigger']; return this } },
    WSClient: class { start() { return Promise.resolve() } close() {} getConnectionStatus() { return { state } } },
  }
  return { sdk, cards, patches, press: data => trigger(data), setState: (next) => { state = next } }
}

async function feishuWorld(t, config = {}) {
  const world = await chainHost(t, config)
  world.host.engine.config = { ...world.host.engine.config, feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }
  const feishu = fakeFeishu()
  const home = mkdtempSync(join(tmpdir(), 'relay-u02-feishu-'))
  const service = startFeishuWatch(world.host.ctx, world.host.engine, world.host.remote, home, { loadSdk: async () => feishu.sdk })
  t.after(() => { service.dispose(); rmSync(home, { recursive: true, force: true }) })
  await service.sync()
  await tick()
  return { ...world, feishu, service }
}
const button = (card, label) => card.body.elements.flatMap(element => element.tag === 'form' ? element.elements : [element]).find(element => element.tag === 'button' && element.text?.content === label)
/** The sidecar answers presses once its first scan ran (1.8 s after it starts). */
const firstScan = () => new Promise(resolve => setTimeout(resolve, 2000))
const waitFor = async (check) => {
  for (let i = 0; i < 50 && !check(); i += 1) await tick()
  assert.ok(check())
}

test('H14 飞书长连接断着（重连中）时 feishu.ready 为假，卡不发，网页照样能批', async (t) => {
  const { host, worker, feishu, service } = await feishuWorld(t)
  assert.equal(service.ready(), true)
  feishu.setState('reconnecting')
  assert.equal(service.ready(), false, 'ready follows the long connection')
  const outcome = waterfall(host.ctx, host.engine, approvalRequest(worker), (request, signal) => service.authorize(request, signal), () => Promise.resolve('allowed-once'))
  assert.equal(await outcome, 'allowed-once')
  assert.equal(feishu.cards.length, 0, 'no card that nobody could press')
})

test('H14 飞书审批卡参数被截断时没有「允许本次」，写明去网页看全文；硬按也不允许', async (t) => {
  const { host, worker, feishu, service } = await feishuWorld(t)
  const call = { type: 'tool/call', data: { callId: 'call-long', arguments: 'x'.repeat(5000) } }
  const agent = { ...worker.agent, session: Object.assign(Object.create(worker.agent.session), { snapshotEvents: () => [call] }) }
  agent.session.id = worker.agent.session.id
  agent.session.header = worker.agent.session.header
  const pending = service.authorize({ agent, toolName: 'bash', callId: 'call-long', reason: 'long', signal: new AbortController().signal })
  await waitFor(() => feishu.cards.length === 1)
  const card = feishu.cards[0]
  assert.equal(button(card, '允许本次'), undefined, 'no allow on a cut card')
  assert.ok(button(card, '拒绝'), 'it can still be refused')
  assert.match(JSON.stringify(card), /去网页/)
  const value = { ...button(card, '拒绝').behaviors[0].value, act: 'allow' }
  const forced = await feishu.press({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_1' }, action: { value, form_value: {} } })
  assert.equal(forced.toast.type, 'error')
  assert.equal(host.engine.audit(host.engine.status()[0].chainId).filter(record => record.kind === 'approval.remote').length, 0)
  const deny = await feishu.press({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_1' }, action: { value: button(card, '拒绝').behaviors[0].value, form_value: {} } })
  assert.equal(deny.toast.type, 'success')
  assert.equal(await pending, 'rejected')
})

test('H14 链头先拒绝后飞书卡收回写明已由链头处理；人再按提示已处理，审计不记成允许（notify-11）', async (t) => {
  const { host, worker, chainId, feishu, service } = await feishuWorld(t, { headApprovesWorkers: true })
  const outcome = waterfall(host.ctx, host.engine, approvalRequest(worker), (request, signal) => service.authorize(request, signal), () => new Promise(() => {}))
  await waitFor(() => feishu.cards.length === 1 && host.engine.workerApprovals?.pending().length === 1)
  const allow = button(feishu.cards[0], '允许本次')
  assert.ok(allow)
  const [waiting] = host.engine.workerApprovals.pending()
  assert.equal(host.engine.decideWorkerApproval({ agent: host.drive('s1').agent, approvalId: waiting.id, allow: false, note: 'not needed' }).decided, true)
  assert.equal(await outcome, 'rejected')
  await waitFor(() => feishu.patches.some(patch => /已由链头处理：拒绝/.test(JSON.stringify(patch.card))))
  await firstScan()
  const late = await feishu.press({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_1' }, action: { value: allow.behaviors[0].value, form_value: {} } })
  assert.equal(late.toast.type, 'info')
  assert.match(late.toast.content, /不在等待/)
  assert.doesNotMatch(JSON.stringify(late), /已允许/)
  const remote = host.engine.audit(chainId).filter(record => record.kind === 'approval.remote')
  assert.equal(remote.length, 0, 'the late press is not recorded as an allow')
})

test('H14 网页先批后飞书卡收回；再按飞书卡提示已处理', async (t) => {
  const { host, worker, chainId, feishu, service } = await feishuWorld(t)
  let answerWeb
  const outcome = waterfall(host.ctx, host.engine, approvalRequest(worker), (request, signal) => service.authorize(request, signal), () => new Promise(resolve => { answerWeb = resolve }))
  await waitFor(() => feishu.cards.length === 1 && answerWeb !== undefined)
  answerWeb('allowed-once')
  assert.equal(await outcome, 'allowed-once')
  await waitFor(() => feishu.patches.some(patch => /已由网页/.test(JSON.stringify(patch.card))))
  await firstScan()
  const allow = button(feishu.cards[0], '允许本次')
  const late = await feishu.press({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_1' }, action: { value: allow.behaviors[0].value, form_value: {} } })
  assert.match(late.toast.content, /不在等待/)
  assert.equal(host.engine.audit(chainId).filter(record => record.kind === 'approval.remote').length, 0)
})

/** One tool call the host asked approval for in w1's current turn, answered with `outcome` (dsh-user-approval's audit pair). */
function hostApproval(worker, { callId, tool, args, outcome }) {
  const session = worker.agent.session
  session.append({ type: 'tool/call', data: { turn: 1, step: 1, callId, name: tool, arguments: args } })
  session.append({ type: 'approval/asked', data: { id: `ap-${callId}`, toolName: tool, callId, reason: `run ${tool}` } })
  session.append({ type: 'approval/decided', data: { id: `ap-${callId}`, outcome } })
}

test('H14 工作会话被宿主拒绝（rejected / unavailable）的操作，回合结束时记到链上；允许的不记（native-11）', async (t) => {
  const { host, worker, chainId } = await chainHost(t)
  host.say('w1', 'do the work')
  worker.step()
  hostApproval(worker, { callId: 'c1', tool: 'pwsh', args: '{"command":"rm -r build"}', outcome: 'rejected' })
  hostApproval(worker, { callId: 'c2', tool: 'write', args: '{"path":"a.txt"}', outcome: 'allowed-once' })
  hostApproval(worker, { callId: 'c3', tool: 'pwsh', args: '{"command":"git push"}', outcome: 'unavailable' })
  assert.equal(host.engine.audit(chainId).filter(record => record.kind === 'session.permission-denied').length, 0, 'recorded at the end of the turn')
  await worker.endTurn()
  const denied = host.engine.audit(chainId).filter(record => record.kind === 'session.permission-denied')
  assert.equal(denied.length, 1)
  assert.equal(denied[0].detail.sessionId, 'w1')
  assert.deepEqual(denied[0].detail.tools.map(item => item.tool), ['pwsh', 'pwsh'])
  assert.match(denied[0].detail.tools[0].input, /rm -r build/)
  assert.match(denied[0].detail.tools[1].input, /git push/)
  // The next turn without a refusal adds nothing.
  host.say('w1', 'go on')
  worker.step()
  hostApproval(worker, { callId: 'c4', tool: 'pwsh', args: '{"command":"ls"}', outcome: 'allowed-once' })
  await worker.endTurn()
  assert.equal(host.engine.audit(chainId).filter(record => record.kind === 'session.permission-denied').length, 1)
})

test('H14 工作会话在被拒的同一回合提的阻塞记为要人在会话里说的话（README：被拒的操作记为阻塞）（native-11）', async (t) => {
  const { host, worker, chainId, store } = await chainHost(t)
  host.say('w1', 'do the work')
  worker.step()
  hostApproval(worker, { callId: 'c1', tool: 'pwsh', args: '{"command":"git push origin main"}', outcome: 'rejected' })
  const raised = await host.callTool('w1', 'relay_checkpoint', { blocked: true, blocker: { kind: 'decision', action: 'push to main?', options: ['push', 'wait'], recommend: { option: 2, why: 'needs the user' } } })
  assert.equal(raised.ok, true, JSON.stringify(raised))
  await worker.endTurn()
  const own = store.readChain(chainId).sessions.find(session => session.sessionId === 'w1')
  assert.equal(own.blocker.options, undefined)
  assert.deepEqual(own.blocker.denied, ['pwsh'])
  assert.ok(host.engine.audit(chainId).some(record => record.kind === 'blocker.needs-user-words'))
})

test('H14 链详情的审计页显示被拒的操作（工具和参数），归在「问题」里（native-11）', () => {
  const { auditDetail, auditTone } = loadClient(['auditDetail', 'auditTone'])
  const line = auditDetail({ kind: 'session.permission-denied', detail: { sessionId: 'relay-w1', tools: [{ tool: 'pwsh', input: '{"command":"git push"}' }, { tool: 'write', input: '{"path":"a.txt"}' }] } })
  assert.match(line, /pwsh/)
  assert.match(line, /git push/)
  assert.match(line, /write/)
  assert.equal(auditTone('session.permission-denied'), 'is-warn')
})
