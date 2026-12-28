// R08: what the plugin reaches for on the Host is what DSH 0.3.0-rc.4 has (L28, native-21, drive-28), the projection
// nobody read is gone (L29, drive-29), the Codex/Claude dead paths are gone (X08, notify-40), and a review stopped
// by the token cap says so (P20). Each case is named after the review item it covers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHost } from '../host.mjs'
import { ABSENT, AGENT_FIELDS, AGENT_METHODS, GOAL_METHODS, SESSION_CONTROLLER_METHODS } from '../host-surface.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { RELAY_CODES } from '../../lib/chain-store.js'
import { RelayEngine, relayMessage } from '../../lib/engine.js'
import { waitingItems } from '../../lib/inbox.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n')
const libFiles = () => readdirSync(join(root, 'lib')).filter(name => name.endsWith('.js')).map(name => `lib/${name}`)
const baseConfig = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r08-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}

// ---- L28: the Host surface ----------------------------------------------------------------------------------------

/** Members older plugin code read on a live session that rc.4 does not have, besides ABSENT.agent. */
const OLD_AGENT_FIELDS = ['codexSuspended', 'dispatchError', 'foregroundRunning']
const AGENT_NAMES = '(?:agent|live|oldAgent|newAgent|worker|child|current|opened|head|reviewer|created)'
const ABSENT_AGENT = [...ABSENT.agent, ...OLD_AGENT_FIELDS].filter(name => !AGENT_METHODS.includes(name) && !AGENT_FIELDS.includes(name))

/**
 * Where code calls the goals service or the session controller for a method rc.4 does not have, or reads a member a
 * live Agent does not have. Comment lines are skipped.
 * @param {Array<[string, string]>} files - [path, text].
 * @returns {{ seen: { goals: number, controller: number }, violations: Array<{ file: string, line: number, text: string, full: string, what: string }> }}
 */
function scanHostSurface(files) {
  const seen = { goals: 0, controller: 0 }
  const violations = []
  const rules = [
    { kind: 'goals', allowed: GOAL_METHODS, patterns: [/(?<![\w.'"])(?:goals|driver|goalsForBackfill|goalsService)\??\.(\w+)/g, /ctx\.get\('goals'\)\??\.(\w+)/g] },
    { kind: 'controller', allowed: SESSION_CONTROLLER_METHODS, patterns: [/(?<![\w.])(?:controller|sessionController)\??\.(\w+)/g, /ctx\.get\('sessionController'\)\??\.(\w+)/g] },
  ]
  const agentMember = new RegExp(`(?<![\\w.])${AGENT_NAMES}\\??\\.(${ABSENT_AGENT.join('|')})\\b`, 'g')
  const anywhere = new RegExp(`\\.(${['hasWork', 'lingeringTasks', ...OLD_AGENT_FIELDS].join('|')})\\b`, 'g')
  for (const [file, text] of files) {
    text.split('\n').forEach((line, index) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
      const add = what => violations.push({ file, line: index + 1, text: trimmed.slice(0, 160), full: trimmed, what })
      for (const rule of rules) {
        for (const pattern of rule.patterns) {
          for (const match of line.matchAll(pattern)) {
            seen[rule.kind] += 1
            if (!rule.allowed.includes(match[1])) add(`${rule.kind}.${match[1]}`)
          }
        }
      }
      for (const match of line.matchAll(agentMember)) add(`agent.${match[1]}`)
      for (const match of line.matchAll(anywhere)) {
        if (!violations.some(item => item.file === file && item.line === index + 1)) add(`agent.${match[1]}`)
      }
    })
  }
  return { seen, violations }
}

/** The sites G1 rewrites (E03b 2ee7a88 drops goals.reserve; E06 the handoff's lingeringTasks and discard). */
const G1_SITES = ["this.ctx.get('goals')?.reserve", 'goals.reserve ?', 'agent.lingeringTasks', "this.ctx.get('sessionController')?.discard?.(sessionId)", '!lingering && !agent.hasWork']
const ownedByG1 = item => item.file === 'lib/engine.js' && G1_SITES.some(site => item.full.includes(site))
const sources = () => [...libFiles(), 'index.js'].map(file => [file, read(file)])

test('L28 the scan reports every kind of call rc.4 does not have (so its patterns are not empty)', () => {
  const samples = [
    'if (live.hasWork === true) return',
    'if (agent.waiting > 0 || agent.codexSuspended || agent.dispatchError) return',
    "if (this.ctx.get('goals')?.reserve) return",
    'controller.discard?.(createdSessionId)',
    "this.ctx.get('sessionController')?.busy?.(id)",
    'const full = this.capacityRefusal?.() ?? controller.capacityRefusal?.() ?? null',
    'agent.retire()',
    'if (live.background === true && typeof live.say === "function") live.say(words)',
    'if (reason !== "takeover" && controller.foreground?.(oldAgent.id)) return',
    'oldAgent.waiting > 0 || oldAgent.foregroundRunning',
  ]
  const { violations } = scanHostSurface(samples.map((text, index) => [`sample-${index}`, text]))
  for (let index = 0; index < samples.length; index += 1) {
    assert.ok(violations.some(item => item.file === `sample-${index}`), `not reported: ${samples[index]}`)
  }
  const clean = scanHostSurface([['ok', "const view = goals.get(agent); controller.create({}); if (agent.status !== 'idle' || agent.inbox?.nextTurn?.length > 0) return; result.waiting === true"]])
  assert.deepEqual(clean.violations, [])
})

test('L28 lib/ and index.js call only what rc.4 offers on goals, the session controller and an Agent (test/host-surface.mjs), G1\'s sites aside', () => {
  const files = sources()
  assert.ok(files.length > 10, `${files.length} files scanned`)
  const { seen, violations } = scanHostSurface(files)
  assert.ok(seen.goals > 10 && seen.controller > 3, `goals and controller calls were found: ${JSON.stringify(seen)}`)
  const left = violations.filter(item => !ownedByG1(item))
  assert.deepEqual(left, [], left.map(item => `${item.file}:${item.line} ${item.what}: ${item.text}`).join('\n'))
})

test('L28 G1\'s sites (goals.reserve, the handoff\'s lingeringTasks and discard) are gone too once G1 is merged', () => {
  const { violations } = scanHostSurface(sources())
  assert.deepEqual(violations, [], violations.map(item => `${item.file}:${item.line} ${item.what}: ${item.text}`).join('\n'))
})

// ---- R08a / P30: what R08 left once G1 and G3 were merged -----------------------------------------------------------

/** Names of the plugin's own continue loop and of handoff paths rc.4 gives no input for (R08a). */
const R08A_GONE = ['hostedRefused', 'created.hosted', "'handoff.takeover'", 'handoff.takeover', 'maybeContinueWorker', 'maybeAutoContinue', 'liftContinueLimit', 'CONTINUE_LIMIT_BLOCKER_PREFIX', 'renderContinuePrompt', 'lingeringTasks', 'relay_worker_stalled']

test('P30 R08a: lib/ and index.js keep no hosted-head result, handoff.takeover, old continue loop or say() comment', () => {
  const files = sources()
  assert.ok(files.length > 10 && files.some(([file]) => file === 'lib/engine.js'), `${files.length} files scanned`)
  const found = []
  for (const [file, text] of files) {
    for (const name of R08A_GONE) if (text.includes(name)) found.push(`${file}: ${name}`)
    // P30: sayToSession delivers with agent.followup; rc.4 has no say().
    if (/\bsay\(\)/.test(text)) found.push(`${file}: say()`)
    // The old settings are read only by the config migration (DEPRECATED_SETTINGS drops them).
    text.split('\n').forEach((line, index) => {
      if (/\b(autoContinue|maxAutoContinues|autoContinues)\b/.test(line) && !(file === 'lib/config.js' && line.includes('DEPRECATED_SETTINGS'))) found.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`)
    })
  }
  assert.deepEqual(found, [])
  const client = read('client.js')
  assert.ok(!/autoContinue|maxAutoContinues/.test(client), 'the settings page shows no old continue settings')
  assert.ok(client.includes("key: 'stallMinutes'"), 'the settings page itself was read')
})

test('P30 R08a: a config written by an older version with autoContinue / maxAutoContinues still loads, and the keys are dropped', async () => {
  const { resolveConfig, DEFAULT_CONFIG } = await import('../../lib/config.js')
  const resolved = resolveConfig({ autoContinue: true, maxAutoContinues: 5 })
  assert.equal('autoContinue' in resolved, false)
  assert.equal('maxAutoContinues' in resolved, false)
  assert.equal('autoContinue' in DEFAULT_CONFIG, false)
  assert.throws(() => resolveConfig({ notASetting: 1 }), /not a recognised setting/)
})

test('L28 methods nothing called are gone: takeOver, withChainReads, truthDirFor, seedGoal, trackReply (by name and by string)', () => {
  // noteDenied is called again since H14 (index.js records what the host refused in a worker's turn).
  const names = ['takeOver', 'withChainReads', 'truthDirFor', 'seedGoal', 'trackReply']
  for (const name of names) assert.equal(RelayEngine.prototype[name], undefined, `RelayEngine.${name}`)
  for (const [file, text] of [...sources(), ['client.js', read('client.js')]]) {
    for (const name of names) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `${file} names ${name}`)
  }
})

/** A frozen two-feature chain started by s1, whose first turn has ended. */
async function frozenChain(config = {}, services = {}) {
  const host = createHost({ plugin, config: { ...baseConfig, ...config }, services })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  const doc = store.readFeatures(chainId)
  writeFileSync(join(store.truthDir, chainId, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node -e 0', features: ['F001', 'F002'].map(id => ({ id, title: id, priority: 1, passes: false, evidence: null, verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '' })) }, null, 2))
  writeFileSync(join(store.truthDir, chainId, 'PLAN.md'), '# Plan\n\nTwo features.\n')
  assert.equal((await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })).ok, true)
  return { host, drive, cwd, chainId, store }
}

test('L28 a worker whose first prompt fails is cancelled and archived, and its features go back (rc.4 has no sessionController.discard)', async (t) => {
  const archived = []
  const { host, chainId, store } = await frozenChain({}, { workspaceRegistry: { archiveSession: async (sessionId) => { archived.push(sessionId) } } })
  t.after(() => host.dispose())
  const opened = []
  const create = host.services.sessionController.create
  host.services.sessionController.create = async (request) => {
    const created = await create(request)
    opened.push(created.sessionId)
    return created
  }
  host.services.sessionController.prompt = async () => { throw new Error('prompt refused') }
  const spawned = await host.callTool('s1', 'relay_spawn', { features: ['F001'] })
  assert.notEqual(spawned.ok, true, JSON.stringify(spawned))
  assert.equal(opened.length, 1, 'the worker session was opened')
  await new Promise(done => setTimeout(done, 20))
  assert.deepEqual(archived, opened, 'the opened session leaves the sidebar with its work stopped')
  assert.equal(store.readFeatures(chainId).features.find(feature => feature.id === 'F001').assignedSessionId, null)
  assert.equal(store.readChain(chainId).sessions.some(session => session.sessionId === opened[0]), false)
})

test('L28 a head with a message queued for its next turn is not handed off (rc.4 has no hasWork / waiting / codexSuspended)', async (t) => {
  const { host, drive, chainId } = await frozenChain()
  t.after(() => host.dispose())
  // Let the head take up whatever the plugin queued for it, until it is idle.
  for (let turn = 0; turn < 5 && drive.agent.status !== 'idle'; turn += 1) {
    if (!drive.turnActive) drive.step()
    await drive.endTurn()
  }
  assert.equal(drive.agent.status, 'idle')
  drive.agent.inbox.nextTurn.push({ id: 'queued', role: 'user', content: [{ type: 'text', text: 'one more thing' }], source: { kind: 'user' } })
  await assert.rejects(host.engine.handoffNow({ chainId }), error => error.code === RELAY_CODES.busy && /pending work in its queue/.test(error.message))
})

// ---- L29: the relaySession projection ------------------------------------------------------------------------------

test('L29 the plugin registers only the relayUsage projection; relaySession, which nothing read, is gone', () => {
  const registered = []
  const host = createHost({ plugin, config: baseConfig, services: { sessionProjections: { register: (definition) => { registered.push(definition.key); return { dispose() {} } } } } })
  host.dispose()
  assert.deepEqual(registered, ['relayUsage'])
  for (const [file, text] of [...sources(), ['client.js', read('client.js')]]) assert.ok(!text.includes('relaySession'), `${file} names relaySession`)
})

// ---- X08: Codex/Claude dead paths ------------------------------------------------------------------------------------

test('X08 the handoff has no controller.foreground path, and nothing tells a person to open a Codex conversation', () => {
  for (const [file, text] of sources()) {
    assert.ok(!/foreground/i.test(text), `${file} still has a foreground path`)
    assert.ok(!/Codex 对话/.test(text), `${file} tells a person to open a Codex conversation`)
  }
})

test('X08 chain.head-gone and session.continue-limit are no notice kinds, nothing in lib/ records them, and the panel keeps no words for them', async (t) => {
  const { host, chainId, store } = await frozenChain()
  t.after(() => host.dispose())
  const notices = []
  host.engine.onNotice = notice => notices.push(notice.kind)
  for (const kind of ['chain.head-gone', 'session.continue-limit', 'chain.awaiting-acceptance']) host.engine.record(store, chainId, { kind, actor: 'system', detail: {} })
  assert.deepEqual(notices, ['chain.awaiting-acceptance'])
  for (const [file, text] of sources()) {
    // H18 brought back a 'head-gone' to-do (the head not loaded: open it); the notice kinds and look.headGone stay gone.
    assert.ok(!/['"]chain\.head-gone['"]|['"]session\.continue-limit['"]|headGone/.test(text), `${file} still produces or reads a dead notice kind`)
  }
  const client = read('client.js')
  for (const word of ['chain.head-gone', 'session.continue-limit', 'chain_head_gone', 'session_continue_limit']) assert.ok(!client.includes(word), `client.js keeps ${word}`)
})

test('X08 waitingItems needs no headGone: a chain lists no head-gone item', async (t) => {
  const { host } = await frozenChain()
  t.after(() => host.dispose())
  const items = waitingItems(host.engine.status(), { detail: () => null })
  assert.equal(items.some(item => item.kind === 'head-gone'), false)
})

// ---- P20: the review stop knows the token cap ------------------------------------------------------------------------

/** A final reviewer on a chain that used 100 tokens, under `config`. */
async function reviewerOn(config) {
  const host = createHost({ plugin, config: { ...baseConfig, ...config } })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  store.update(chainId, (record) => {
    record.tokens = 100
    record.status = 'reviewing'
    record.review = { sessionId: 'r1', round: 1, startedAt: new Date().toISOString() }
    record.sessions.push({ sessionId: 'r1', role: 'reviewer', index: record.sessions.length, joinedAt: new Date().toISOString(), parentSessionId: null })
  })
  host.engine.statusCache = null
  const reviewer = host.open({ id: 'r1', cwd })
  reviewer.agent.followup(relayMessage('<relay_review>review it</relay_review>'))
  reviewer.step({ text: 'reading' })
  return { host, store, chainId, reviewer }
}

test('P20 maxChainTokens 到顶后评审一轮结束未交结论，不发 relay_review_due 追问、直接 review-failed 并提示调预算', async (t) => {
  const { host, store, chainId, reviewer } = await reviewerOn({ maxChainTokens: 50, maxChainCostCny: 0 })
  t.after(() => host.dispose())
  assert.deepEqual(await reviewer.endTurn(), { continued: false }, 'no extra step is spent past the token cap')
  assert.equal(reviewer.agent.inbox.nextStep.some(message => JSON.stringify(message).includes('relay_review_due')), false)
  const chain = store.readChain(chainId)
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError, /maxChainTokens 上限已用完，先在面板设置里调高/)
})

test('P20 under the token cap the reviewer is still asked once', async (t) => {
  const { host, reviewer } = await reviewerOn({ maxChainTokens: 1000, maxChainCostCny: 0 })
  t.after(() => host.dispose())
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
})

test('P20 lib/ reads costUsd / maxChainCostUsd only to migrate an old config or chain record', () => {
  const allowed = [
    ['lib/config.js', /maxChainCostUsd/],
    ['lib/engine.js', /chain\.costUsd !== undefined|delete record\.costUsd/],
  ]
  let found = 0
  for (const [file, text] of sources()) {
    for (const line of text.split('\n')) {
      if (!/costUsd|maxChainCostUsd/i.test(line) || /^\s*(\/\/|\*)/.test(line)) continue
      found += 1
      assert.ok(allowed.some(([where, pattern]) => where === file && pattern.test(line)), `${file}: ${line.trim()}`)
    }
  }
  assert.ok(found > 0, 'the migrations themselves were found')
})
