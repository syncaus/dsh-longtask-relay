// Review of 1.15.0, H15: the desktop app and `dsh web` open on the same data. Host 1 drives a chain to its final run;
// host 2 starts while that run is under way. Host 2 does not run the final run again and only shows the chain (its panel
// says the chain is driven in another DSH); a waiting item of host 1's second chain is told once and carded once, and the
// card's press and a tool approval of host 1's session are done by host 1 though Feishu reaches host 2; relay_lock is one
// lock across both; 40 writes each lose no index entry or fingerprint; once host 1 is gone, host 2 takes its chains over
// within 60 s.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { auditLines, chainOf, feature, featuresOf, mark, playChain, startChain } from '../lib.mjs'

export const sources = ['H15']
export const hosts = 2
export const startAfter = { 2: 'finishing' }
export const timeout = 300
export const config = {
  requireCommandApproval: false,
  featureReview: false,
  independentReview: false,
  // The notice command runs in the workspace; it writes one line per notice, with the host that sent it.
  notifyCommand: 'node notice.js',
}
// Feishu is set only on the sidecar each host starts below, with a fake SDK; the bundle's own sidecar stays unconfigured.
const FEISHU = { feishuEnabled: true, feishuAppId: 'cli_live', feishuAppSecret: 'secret_live', feishuChatId: 'oc_live', feishuApprovers: 'ou_owner' }

const REASON = '等需求方部署'
const lines = path => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [])
const pluginLib = (kit, file) => pathToFileURL(join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay', 'lib', file)).href

/** A Feishu SDK in this host process: cards it sends go to cards.log as well, so both hosts' cards can be counted. */
function fakeFeishu(kit) {
  const sdk = { cards: [], triggers: [], started: 0 }
  sdk.Client = class {
    constructor() {
      this.im = {
        message: {
          create: async ({ data }) => {
            sdk.cards.push(JSON.parse(data.content))
            appendFileSync(join(kit.run, 'cards.log'), `${kit.hostIndex} ${data.content}\n`)
            return { data: { message_id: `om_${kit.hostIndex}_${sdk.cards.length}` } }
          },
          patch: async () => ({ data: {} }),
        },
        chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_live', name: 'relay' }] } }) },
      }
    }
  }
  sdk.EventDispatcher = class {
    register(handlers) {
      sdk.triggers.push(handlers['card.action.trigger'])
      return this
    }
  }
  sdk.WSClient = class {
    start() { sdk.started += 1; return Promise.resolve() }
    close() {}
    getConnectionStatus() { return { state: 'connected' } }
  }
  return sdk
}
const buttonsOf = (card) => {
  const found = []
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk)
    else if (node !== null && typeof node === 'object') {
      if (node.tag === 'button') found.push(node)
      Object.values(node).forEach(walk)
    }
  }
  walk(card)
  return found
}
/** Press a card's button as the approver, over this host's connection: what Feishu does when it reaches this host. */
const press = (kit, sdk, at, button) => sdk.triggers.at(-1)({ operator: { open_id: 'ou_owner' }, context: { open_message_id: `om_${kit.hostIndex}_${at + 1}` }, action: { value: button.behaviors[0].value, form_value: {} } })

async function startFeishu(kit) {
  const { startFeishuWatch } = await import(pluginLib(kit, 'feishu-service.js'))
  const sdk = fakeFeishu(kit)
  // Its own home (shared by both hosts, as the relay home is): its duty claim and mail boxes are apart from the bundle's
  // sidecar, which runs in each host too, on the same relayd.
  const engine = Object.create(kit.engine)
  engine.config = { ...kit.engine.config, ...FEISHU }
  const service = startFeishuWatch(kit.ctx, engine, kit.relay, join(kit.run, 'feishu-home'), { loadSdk: async () => sdk })
  await service.sync()
  return { sdk, service }
}

/** Each host writes 40 index entries and fingerprints at the same moment. */
async function writeForty(kit) {
  const { sharedFilesSettled } = await import(pluginLib(kit, 'shared-file.js'))
  const startAt = Number(await kit.waitFor(() => existsSync(join(kit.run, 'write-at')) && readFileSync(join(kit.run, 'write-at'), 'utf8'), 'the write time', 60000))
  while (Date.now() < startAt) await kit.sleep(5)
  const tag = `h${kit.hostIndex}`
  for (let i = 0; i < 40; i += 1) {
    kit.engine.chainIndex.remember({ chainId: `chain-${tag}-${i}`, truthDir: join(kit.run, 'nowhere', tag, String(i)), cwd: kit.ws, title: `${tag} ${i}` })
    kit.engine.fingerprints.set(`chain-${tag}-${i}`, [{ id: 'F001', title: `${tag} ${i}` }])
    await sharedFilesSettled()
  }
  kit.signal(`wrote-${kit.hostIndex}`)
  const other = kit.hostIndex === 1 ? 2 : 1
  kit.check(await kit.waitSignal(`wrote-${other}`, 60000), `host ${kit.hostIndex} sees host ${other}'s writes done`)
  const home = join(kit.run, 'home', 'longtask-relay')
  const index = JSON.parse(readFileSync(join(home, 'index.json'), 'utf8')).chains.map(entry => entry.chainId)
  const prints = JSON.parse(readFileSync(join(home, 'fingerprints.json'), 'utf8')).chains
  const ids = ['h1', 'h2'].flatMap(one => Array.from({ length: 40 }, (_, i) => `chain-${one}-${i}`))
  kit.equal(ids.filter(id => !index.includes(id)), [], `host ${kit.hostIndex}: every index entry of both hosts is there`)
  kit.equal(ids.filter(id => prints[id]?.features?.[0]?.title !== id.slice(6).replace('-', ' ')), [], `host ${kit.hostIndex}: every fingerprint of both hosts is there, as its writer froze it`)
  const { chain1, chain2 } = JSON.parse(readFileSync(join(kit.run, 'ids.json'), 'utf8'))
  kit.check(index.includes(chain1) && index.includes(chain2), `host ${kit.hostIndex}: the real chains are still in the index`)
  kit.check(prints[chain1] !== undefined, `host ${kit.hostIndex}: the frozen chain keeps its fingerprint`)
  kit.equal([chain1, chain2].map(id => kit.engine.guard.tamperOf(id) ?? null), [null, null], `host ${kit.hostIndex}: no chain looks tampered`)
}

async function hostOne(kit) {
  const { model, log, waitFor, check, equal } = kit
  writeFileSync(join(kit.ws, 'slow.js'), "require('fs').appendFileSync('../final-runs.log', `${process.pid}\\n`)\nsetTimeout(() => {}, 15000)\n")
  writeFileSync(join(kit.ws, 'notice.js'), "require('fs').appendFileSync('../notices.log', `${process.env.LIVE_HOST_INDEX} ${process.env.RELAY_NOTICE_KIND} ${process.env.RELAY_NOTICE_CHAIN}\\n`)\n")
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'add', 'slow.js', 'notice.js'], { cwd: kit.ws, stdio: 'pipe' })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'live helpers'], { cwd: kit.ws, stdio: 'pipe' })

  // Chain 1: freeze, pass F001, finish; the final run takes 15 s.
  let chainId
  playChain(kit, () => ({ chainId }))
  model.delay = 200
  const one = await startChain(kit, [feature('F001')], { root: { verifyFull: 'node slow.js' } })
  chainId = one.chainId
  writeFileSync(join(kit.run, 'ids.json'), JSON.stringify({ chain1: chainId }))
  check(await waitFor(() => kit.engine.finishingChains.has(chainId), 'the final run', 120000), 'host 1 is in its final run')
  kit.signal('finishing')
  const ended = await waitFor(() => ['done', 'awaiting_acceptance'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the final run end', 90000)
  check(ended !== undefined, 'host 1 finished its chain', chainOf(kit, chainId)?.status)
  equal(lines(join(kit.run, 'final-runs.log')).length, 1, 'the final run ran once')
  kit.signal('finished')

  // Chain 2: its head pauses it, a waiting item for the person.
  check(await kit.waitSignal('b-feishu', 60000), 'host 2 is on the Feishu connection')
  const feishu = await startFeishu(kit)
  equal(feishu.sdk.started, 0, 'host 1 opens no second Feishu connection')
  const two = await startChain(kit, [feature('F001')], { tag: 'SECOND-HEAD' })
  writeFileSync(join(kit.run, 'ids.json'), JSON.stringify({ chain1: chainId, chain2: two.chainId }))
  model.play(mark('SECOND-HEAD'), [{ tool: 'relay_control', input: { action: 'pause', reason: REASON } }, { text: 'paused' }])
  await kit.say(two.agent.id, 'pause until the deploy')
  check(await waitFor(() => chainOf(kit, two.chainId)?.status === 'paused', 'the pause', 20000), 'chain 2 is paused by its head')
  // The notice goes out before the press takes the item away (a notice scan runs at least every 15 s).
  check(await waitFor(() => lines(join(kit.run, 'notices.log')).some(line => line.endsWith(` ${two.chainId}`) && / resume /.test(line)), 'the notice', 40000), 'the pause was told')
  kit.signal('paused')
  check(await waitFor(() => chainOf(kit, two.chainId)?.status !== 'paused', 'the resume', 60000), 'the press on host 2\'s card resumed chain 2 here')
  await kit.sleep(4000) // both hosts' notice scans ran
  const told = lines(join(kit.run, 'notices.log')).filter(line => line.endsWith(` ${two.chainId}`))
  log('notices', told)
  equal(told.filter(line => / resume /.test(line)).length, 1, 'the paused chain was told once')
  equal(lines(join(kit.run, 'cards.log')).filter(line => line.includes(REASON)).length, 1, 'the paused chain was carded once')

  // A tool approval asked by host 1's session: carded by host 2, answered here.
  const answer = await feishu.service.authorize({ agent: two.agent, toolName: 'bash', callId: 'live-1', reason: 'run a live check' })
  equal(answer, 'allowed-once', 'the press on host 2 answered host 1\'s approval')
  check(auditLines(kit, two.chainId).some(line => line.startsWith('approval.remote') && line.includes('feishu:ou_owner')), 'the grant is in chain 2\'s audit, written by host 1')

  // relay_lock: one machine lock across both hosts (not `heavy`: that one has a holder per free place, 1.17.0).
  const lock = { sessionId: one.agent.id, chainId, name: 'e2e', scope: 'machine' }
  equal((await kit.engine.locks.acquire(lock)).held, true, 'host 1 holds the lock')
  kit.signal('a-locked')
  check(await kit.waitSignal('b-queued', 30000), 'host 2 queued for the lock')
  equal((await kit.engine.locks.release(lock)).released, true, 'host 1 releases it')
  check(await kit.waitSignal('lock-done', 30000), 'host 2 got the lock')

  writeFileSync(join(kit.run, 'write-at'), String(Date.now() + 1500))
  await writeForty(kit)
  // Host 1 goes away as a crash does: no unload, its claim files stay behind.
  kit.signal('a-exiting')
  log('host 1 exits')
}

async function hostTwo(kit) {
  const { log, waitFor, check, equal } = kit
  const { chain1 } = JSON.parse(readFileSync(join(kit.run, 'ids.json'), 'utf8'))
  // Started during host 1's final run: shows the chain, says where it is driven, acts on nothing.
  const detail = kit.panel('chainDetail', chain1)
  check(Number.isInteger(detail.drivenElsewhere?.pid) && detail.drivenElsewhere.pid !== process.pid, 'host 2\'s panel says the chain is driven by another DSH', detail.drivenElsewhere)
  let refused
  try { kit.panel('setPaused', chain1, true) } catch (error) { refused = error }
  check(refused?.code === 'chain_elsewhere' && /another DSH/.test(refused.message), 'an action in host 2\'s panel says the chain is in another DSH', refused?.message)
  equal(kit.engine.claims.holds(chain1), false, 'host 2 does not take the chain')

  const feishu = await startFeishu(kit)
  equal(feishu.sdk.started, 1, 'host 2 runs the Feishu connection')
  kit.signal('b-feishu')

  check(await kit.waitSignal('finished', 120000), 'host 1 finished')
  equal(lines(join(kit.run, 'final-runs.log')).length, 1, 'host 2 did not run the final run again')
  const status = chainOf(kit, chain1)?.status
  check(['done', 'awaiting_acceptance'].includes(status), 'host 1\'s result stands', status)
  equal(featuresOf(kit, chain1)?.features.filter(item => item.passes !== true).map(item => item.id), [], 'no feature was reopened')

  // The card of chain 2's pause, pressed here: host 1 resumes the chain.
  check(await kit.waitSignal('paused', 120000), 'chain 2 is paused')
  const cardAt = () => feishu.sdk.cards.findIndex(card => JSON.stringify(card).includes(REASON))
  check(await waitFor(() => cardAt() >= 0, 'the card', 60000) !== undefined, 'host 2 cards the paused chain')
  const resume = buttonsOf(feishu.sdk.cards[cardAt()]).find(button => button.behaviors?.[0]?.value?.act !== 'refresh')
  const pressed = await press(kit, feishu.sdk, cardAt(), resume)
  check(pressed?.toast?.type === 'success', 'the press on chain 2\'s card was done', pressed)
  const approvalAt = () => feishu.sdk.cards.findIndex(card => buttonsOf(card).some(button => button.text?.content === '允许本次'))
  check(await waitFor(() => approvalAt() >= 0, 'the approval card', 60000) !== undefined, 'host 2 cards host 1\'s approval')
  const allow = buttonsOf(feishu.sdk.cards[approvalAt()]).find(button => button.text?.content === '允许本次')
  const allowed = await press(kit, feishu.sdk, approvalAt(), allow)
  check(allowed?.toast?.type === 'success', 'the approval press was done', allowed)

  // relay_lock.
  check(await kit.waitSignal('a-locked', 60000), 'host 1 holds the lock')
  const mine = await kit.open()
  const lock = { sessionId: mine.id, chainId: chain1, name: 'e2e', scope: 'machine' }
  const queued = await kit.engine.locks.acquire(lock)
  check(queued.held === false && queued.position === 1, 'host 2 waits in line for host 1\'s lock', queued)
  kit.signal('b-queued')
  const got = await waitFor(() => kit.engine.locks.status(chain1).find(entry => entry.name === 'e2e')?.holder === mine.id, 'the lock passed on', 20000)
  check(got !== undefined, 'host 1\'s release passed the lock to host 2', kit.engine.locks.status(chain1))
  await kit.engine.locks.release(lock)
  kit.signal('lock-done')

  await writeForty(kit)

  // Host 1 is gone without giving its chains up: host 2 takes them over within 60 s.
  check(await kit.waitSignal('a-exiting', 60000), 'host 1 is exiting')
  const { chain2 } = JSON.parse(readFileSync(join(kit.run, 'ids.json'), 'utf8'))
  const since = Date.now()
  const taken = await waitFor(() => kit.engine.claims.holds(chain1) && kit.engine.claims.holds(chain2), 'the takeover', 75000)
  const seconds = (Date.now() - since) / 1000
  log('takeover after', seconds)
  check(taken !== undefined && seconds <= 60, 'host 2 took host 1\'s chains over within 60 s', { seconds })
  equal(kit.panel('chainDetail', chain2).drivenElsewhere, null, 'host 2\'s panel now drives chain 2')
  let acted
  try { kit.panel('setPaused', chain2, true); acted = true } catch (error) { acted = error.message }
  equal(acted, true, 'an action in host 2\'s panel now acts')
  equal(lines(join(kit.run, 'final-runs.log')).length, 1, 'the takeover did not run chain 1\'s final run again')
  equal(featuresOf(kit, chain1)?.features.filter(item => item.passes !== true).map(item => item.id), [], 'no feature was reopened after the takeover')
}

export default async (kit) => {
  if (kit.hostIndex === 1) await hostOne(kit)
  else await hostTwo(kit)
}
