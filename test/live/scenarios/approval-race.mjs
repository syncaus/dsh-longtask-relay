// H14 on the real host, headApprovesWorkers on. A worker's tool call that needs approval waits at once on the Feishu card,
// on the chain head (told as <relay_worker_approval>) and on DSH's own web card at the gateway; the first answer counts
// and the others are taken back with a note of who answered.
//   A  Feishu allows first: the command runs, the web card at the gateway is gone.
//   B  the head denies first (relay_control): the Feishu card says 已由链头处理：拒绝, a late press there is told the call
//      no longer waits and is not recorded as an allow, the web card is gone.
//   C  the Feishu long connection is reconnecting: no card is sent, the web card waits, the head approves, the command runs.
//   D  a command longer than the card shows: the card has no 「允许本次」, says to read it in full on the web; 拒绝 works.
// (1.15.0: with Feishu approvers set the web card never showed, a dropped Feishu connection hung the request for good,
// and a cut card could still allow the whole command.)
// The Feishu SDK is a fake (no network); the sidecar's own startFeishuWatch and listener run as feishu/index.js mounts them.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFeishuWatch } from '../../../lib/feishu-service.js'
import { handleApprovalRequest } from '../../../lib/head-approval.js'
import { auditLines, feature, firstText, mark, startChain } from '../lib.mjs'

export const sources = ['H14']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, headApprovesWorkers: true, workerApproval: 'ask' }
export const timeout = 240

const FEISHU = { feishuEnabled: true, feishuAppId: 'cli_0123456789abcdef', feishuAppSecret: 'secret_live', feishuChatId: 'oc_live', feishuApprovers: 'ou_owner' }

function fakeFeishu() {
  const box = { cards: [], patches: [], trigger: undefined, state: 'connected' }
  box.sdk = {
    Client: class {
      constructor() {
        this.im = {
          message: {
            create: async ({ data }) => { box.cards.push(JSON.parse(data.content)); return { data: { message_id: `om_${box.cards.length}` } } },
            patch: async ({ path, data }) => { box.patches.push({ messageId: path.message_id, card: JSON.parse(data.content) }); return { data: {} } },
          },
          chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_live', name: 'relay' }] } }) },
        }
      }
    },
    EventDispatcher: class { register(handlers) { box.trigger = handlers['card.action.trigger']; return this } },
    WSClient: class { start() { return Promise.resolve() } close() {} getConnectionStatus() { return { state: box.state } } },
  }
  const buttons = card => card.body.elements.flatMap(element => element.tag === 'form' ? element.elements : [element]).filter(element => element.tag === 'button')
  box.button = (index, label) => (box.cards[index] === undefined ? undefined : buttons(box.cards[index]).find(element => element.text?.content === label))
  box.cardOf = marker => box.cards.findIndex(card => JSON.stringify(card).includes(marker) && buttons(card).some(element => element.text?.content === '拒绝'))
  box.press = (index, label) => {
    const button = box.button(index, label)
    if (button === undefined) return Promise.resolve({ missing: label })
    return box.trigger({ operator: { open_id: 'ou_owner' }, context: { open_message_id: `om_${index + 1}` }, action: { value: button.behaviors[0].value, form_value: {} } })
  }
  return box
}

export default async (kit) => {
  const { model, check, waitFor, log, ctx, engine } = kit
  const results = {}
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const keep = (name, body) => { results[name] = sinceStep(body); log(name, results[name].replace(/\s+/g, ' ').slice(0, 300)) }
  const isWorker = body => /<relay_delegation>/.test(firstText(kit, body))
  const done = { text: 'done for this turn' }
  const pendingApprovals = () => (ctx.get('typertGateway')?.getPendingRemoteEvents?.() ?? []).filter(event => event.event === 'approval/request')
  const remoteAllows = chainId => auditLines(kit, chainId).filter(line => line.startsWith('approval.remote')).length

  // The sidecar as feishu/index.js mounts it, with a fake SDK and Feishu approvers configured.
  const feishu = fakeFeishu()
  const home = mkdtempSync(join(tmpdir(), 'relay-live-feishu-'))
  const feishuEngine = Object.create(engine)
  feishuEngine.config = { ...engine.config, ...FEISHU }
  const service = startFeishuWatch(ctx, feishuEngine, kit.relay, home, { loadSdk: async () => feishu.sdk })
  const offApproval = ctx.on('approval/request', (request, next) => handleApprovalRequest(ctx, engine, request, next, { remote: (pending, signal) => service.authorize(pending, signal) }), { prepend: true })
  try {
    await service.sync()
    check(service.ready() === true, 'the fake Feishu long connection is up')

    const { agent, chainId } = await startChain(kit, [feature('F001'), feature('F002')])
    const isHead = body => mark('HEAD-SESSION')(body) && !isWorker(body)

    // The worker asks for four commands that need wider access, one after another in one turn.
    const pwsh = (round, extra = '') => ({ tool: 'pwsh', input: { command: `Write-Output ('ran-' + '${round}') # race-${round}${extra}`, description: `race ${round}`, sandbox_permissions: 'danger-full-access', justification: 'the build writes outside the workspace' } })
    let stage = 0
    let round
    const headPlan = { A: 'wait', B: 'deny', C: 'approve', D: 'wait' }
    const told = {}
    const gates = {}
    const gate = which => { gates[which] ??= {}; gates[which].promise ??= new Promise(resolve => { gates[which].open = resolve }); return gates[which] }
    model.fallback = (body) => {
      if (isWorker(body)) {
        switch (stage) {
          case 0: stage = 1; round = 'A'; return pwsh('A')
          case 1: keep('A', body); stage = 2; round = 'B'; return pwsh('B')
          case 2: keep('B', body); stage = 3; round = 'C'; feishu.state = 'reconnecting'; return pwsh('C')
          case 3: keep('C', body); stage = 4; round = 'D'; feishu.state = 'connected'; return pwsh('D', ` ${'x'.repeat(2400)}`)
          case 4: keep('D', body); stage = 5; return { text: 'worker done' }
          default: return done
        }
      }
      if (!isHead(body)) return done
      const said = sinceStep(body)
      const approvalId = /<relay_worker_approval>[\s\S]*approvalId=(ap-[0-9a-f]+)/.exec(said)?.[1]
      if (approvalId === undefined) return done
      const which = /race-([ABCD])/.exec(said)?.[1] ?? round
      told[which] = approvalId
      log('head told of', which, approvalId)
      // The head answers once the scenario has seen every other answerer wait.
      if (headPlan[which] === 'deny') return async () => (await gate(which).promise, { tool: 'relay_control', input: { action: 'deny', approvalId, note: 'not needed for F002' } })
      if (headPlan[which] === 'approve') return async () => (await gate(which).promise, { tool: 'relay_control', input: { action: 'approve', approvalId } })
      return { text: 'leaving it to a human' }
    }
    model.delay = 50

    const head = model.play(isHead, [
      { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
      body => (keep('freeze', body), { tool: 'relay_spawn', input: { features: ['F002'] } }),
      body => (keep('spawned', body), { text: 'the worker is on F002' }),
    ])
    await kit.say(agent.id, 'HEAD-SESSION: freeze the list, then delegate F002')
    await waitFor(() => head.steps.length === 0, 'the head froze and delegated', 60000)
    check(/"ok":\s*true/.test(results.freeze ?? ''), 'the checkpoint froze the list', results.freeze)

    // A: all three wait; Feishu allows first.
    await waitFor(() => stage >= 1 && feishu.cardOf('race-A') >= 0 && pendingApprovals().length === 1 && told.A !== undefined, 'round A: the Feishu card, the web card and the head all wait', 60000)
    const cardA = feishu.cardOf('race-A')
    log('gateway in A', pendingApprovals())
    check(cardA >= 0, 'A: a Feishu approval card is sent')
    check(pendingApprovals().length === 1, 'A: DSH\'s web approval card waits at the gateway beside it (Feishu approvers set)', pendingApprovals())
    check(told.A !== undefined, 'A: the head is told of the call too')
    const allowA = await feishu.press(cardA, '允许本次')
    log('press A', allowA)
    await waitFor(() => stage >= 2, 'round A answered', 30000)
    check(/ran-A/.test(results.A ?? ''), 'A: allowed in Feishu, the command ran', results.A)
    await waitFor(() => pendingApprovals().length === 0, 'A: the web card taken back', 10000)
    check(pendingApprovals().length === 0, 'A: the web card at the gateway is taken back', pendingApprovals())
    check((engine.workerApprovals?.pending() ?? []).length === 0, 'A: the head\'s offer is taken back')
    const allowsAfterA = remoteAllows(chainId)

    // B: the head denies first.
    await waitFor(() => stage >= 2 && feishu.cardOf('race-B') >= 0 && pendingApprovals().length === 1 && told.B !== undefined, 'round B: the Feishu card, the web card and the head all wait', 60000)
    const cardB = feishu.cardOf('race-B')
    check(cardB >= 0, 'B: a Feishu card was sent')
    check(pendingApprovals().length === 1, 'B: the web card waits', pendingApprovals())
    gate('B').open()
    await waitFor(() => results.B !== undefined, 'round B: the head denied', 60000)
    check(!/ran-B/.test(results.B ?? ''), 'B: denied by the head, the command did not run', results.B)
    const patchB = () => feishu.patches.find(patch => patch.messageId === `om_${cardB + 1}` && /已由链头处理：拒绝/.test(JSON.stringify(patch.card)))
    await waitFor(patchB, 'B: the Feishu card says the head refused it', 10000)
    check(patchB() !== undefined, 'B: the Feishu card is changed to 已由链头处理：拒绝', feishu.patches.filter(patch => patch.messageId === `om_${cardB + 1}`))
    const late = await feishu.press(cardB, '允许本次')
    log('late press B', late)
    check(/不在等待/.test(late?.toast?.content ?? '') && late?.toast?.type !== 'success', 'B: a late press in Feishu is told the call no longer waits', late)
    check(remoteAllows(chainId) === allowsAfterA, 'B: the late press is not recorded as a Feishu answer', auditLines(kit, chainId).filter(line => line.startsWith('approval.')))

    // C: the long connection is reconnecting: no card, the web card waits, the head approves.
    await waitFor(() => stage >= 3 && told.C !== undefined && pendingApprovals().length === 1, 'round C: the web card and the head wait', 60000)
    check(service.ready() === false, 'C: feishu.ready follows the long connection (reconnecting)')
    check(feishu.cardOf('race-C') === -1, 'C: no Feishu card is sent while the long connection is down', feishu.cards.length)
    check(pendingApprovals().length === 1, 'C: the web card waits while Feishu is down', pendingApprovals())
    gate('C').open()
    await waitFor(() => results.C !== undefined, 'round C: the head approved', 60000)
    check(/ran-C/.test(results.C ?? ''), 'C: approved by the head, the command ran', results.C)
    await waitFor(() => pendingApprovals().length === 0 || stage >= 4, 'C: web card gone', 10000)

    // D: a cut card has no allow.
    await waitFor(() => stage >= 4 && feishu.cardOf('race-D') >= 0 && pendingApprovals().length === 1, 'round D: the cut card and the web card', 60000)
    const cardD = feishu.cardOf('race-D')
    check(cardD >= 0 && feishu.button(cardD, '允许本次') === undefined, 'D: a card whose input is cut has no 「允许本次」', cardD >= 0 ? JSON.stringify(feishu.cards[cardD]).slice(0, 400) : 'no card')
    check(cardD >= 0 && /去网页/.test(JSON.stringify(feishu.cards[cardD])), 'D: the cut card says to read it in full on the web')
    check(pendingApprovals().length === 1, 'D: the web card waits beside it', pendingApprovals())
    log('press D', await feishu.press(cardD, '拒绝'))
    await waitFor(() => stage >= 5, 'round D answered', 30000)
    check(!/ran-D/.test(results.D ?? ''), 'D: refused in Feishu, the command did not run', results.D)
    await waitFor(() => pendingApprovals().length === 0, 'D: the web card taken back', 10000)
    check(pendingApprovals().length === 0, 'D: the web card at the gateway is taken back', pendingApprovals())
    log('approval audit', auditLines(kit, chainId).filter(line => line.startsWith('approval.')))

    // native-11: when the worker's turn ends, the calls the host refused (B by the head, D in Feishu) are on the chain.
    const refused = () => [kit.engine.audit(chainId, 500)].flatMap(got => Array.isArray(got) ? got : got.records ?? []).filter(record => record.kind === 'session.permission-denied')
    await waitFor(() => refused().length > 0, 'the refused calls noted on the chain at the end of the worker\'s turn', 60000)
    const inputs = refused().flatMap(record => record.detail.tools.map(item => `${item.tool} ${item.input}`)).join('\n')
    check(/pwsh[^\n]*race-B/.test(inputs) && /pwsh[^\n]*race-D/.test(inputs), 'native-11: the chain records the refused calls B and D with their input', inputs)
    check(!/race-A|race-C/.test(inputs), 'native-11: the allowed calls A and C are not recorded as refused', inputs)
  } finally {
    offApproval()
    service.dispose()
    rmSync(home, { recursive: true, force: true })
  }
}
