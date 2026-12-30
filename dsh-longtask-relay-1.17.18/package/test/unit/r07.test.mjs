// R07: prompts and skill. The skill ships with the package, the panel names the prompts give are the panel's own, and
// the prompts say one thing about who accepts partial coverage. Cases are named by the review item they cover.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'
import { RelayEngine, relayMessage } from '../../lib/engine.js'
import { handleApprovalRequest } from '../../lib/head-approval.js'
import { PANEL_ACTION_RULE, renderDelegationPrompt } from '../../lib/prompts.js'
import { tmpdir } from '../tmp.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n')
const SKILL = 'skills/relay-chain/SKILL.md'
const DEEP_PROMPT = 'prompts/aftercare-deep-review.md'

// ---- L24: the relay-chain skill the prompts point to ships with the plugin ------------------------------------------

test('L24 the package carries skills/relay-chain/SKILL.md with a name, a description and DSH wording', () => {
  assert.ok(existsSync(join(root, SKILL)), `${SKILL} is missing`)
  const text = read(SKILL)
  const head = /^---\nname: relay-chain\ndescription: (.+)\n---\n/.exec(text)
  assert.ok(head, 'front matter has name: relay-chain and a description')
  assert.ok(head[1].length > 20)
  for (const tool of ['relay_start', 'relay_checkpoint', 'relay_finish', 'relay_propose', 'exit_plan_mode']) assert.ok(text.includes(tool), `${tool} is named`)
  for (const foreign of ['relayd', 'ExitPlanMode', 'Shift+Tab', 'claude --resume', 'CLAUDE.md', 'bypassPermissions']) assert.ok(!text.includes(foreign), `${foreign} is not DSH`)
})

test('L24 package.json files lists skills and prompts and npm pack carries them', () => {
  const listed = JSON.parse(read('package.json')).files
  assert.ok(listed.includes('skills'))
  assert.ok(listed.includes('prompts'))
  assert.ok(existsSync(join(root, DEEP_PROMPT)), `${DEEP_PROMPT} is missing`)
  assert.ok(read(DEEP_PROMPT).includes('多维度'), 'the built-in deep review prompt names its multi-dimensional review')
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
  const packed = JSON.parse(out)[0].files.map(file => file.path)
  assert.ok(packed.includes(SKILL), `npm pack lists ${SKILL}`)
  assert.ok(packed.includes(DEEP_PROMPT), `npm pack lists ${DEEP_PROMPT}`)
})

test('L24 the relay-chain skill names the chain verify shell instead of always sh/Git Bash', () => {
  const text = read(SKILL)
  assert.ok(!text.includes('It runs through sh (on Windows through Git Bash)'), 'the skill no longer says every chain runs verify through sh/Git Bash')
  assert.ok(text.includes('PowerShell'), 'the skill names PowerShell for Windows chains')
  assert.ok(text.includes('Git Bash'), 'the skill names Git Bash for older Windows chains')
})

test('L24 the plugin registers the skill with the host skill registry, content and source as strings', () => {
  const registered = []
  const host = createHost({ plugin, services: { skills: { register: (skill) => { registered.push(skill); return () => {} } } } })
  const skill = registered.find(entry => entry.name === 'relay-chain')
  assert.ok(skill, 'relay-chain is registered')
  assert.equal(typeof skill.source, 'string')
  assert.equal(skill.content.trim(), read(SKILL).replace(/^---\n[\s\S]*?\n---\n/, '').trim())
  assert.ok(skill.description.length > 20)
  host.dispose()
})

// ---- L25: the panel names the prompts quote exist in the panel -------------------------------------------------------

const panelText = () => read('client.js') + readdirSync(join(root, 'locale')).map(name => read(`locale/${name}`)).join('\n')
const modelFacing = () => ['lib/prompts.js', 'lib/tools.js', 'lib/rules.js', ...readdirSync(join(root, 'lib')).filter(name => /^engine.*\.js$/.test(name)).map(name => `lib/${name}`)]

test('L25 every 「name」 a prompt, tool description or engine message quotes is in client.js or locale/', () => {
  const panel = panelText()
  const seen = []
  const missing = []
  for (const file of new Set(modelFacing())) {
    for (const line of read(file).split('\n')) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
      for (const match of line.matchAll(/「([^」$]+)」/g)) { // 「${title}」 is a chain title, not a panel name
        seen.push(match[1])
        if (!panel.includes(match[1])) missing.push(`${file}: 「${match[1]}」`)
      }
    }
  }
  assert.ok(seen.length >= 5, `found the quoted panel names (${seen.length})`)
  assert.deepEqual(missing, [])
})

test('L25 the prompts name no page the panel does not have', () => {
  const text = ['lib/prompts.js', 'lib/tools.js', 'lib/engine.js'].map(read).join('\n')
  for (const stale of ['sessions tab', '功能 page', '会话 page', '部分验证待接受', '「豁免整体验证一次」', '重开组', 'verify 命令超时']) assert.ok(!text.includes(stale), `${stale} is gone`)
})

test('L25 prompts name the host\'s own tools: ask_user_question only, and subagent / subagent_fork for a cluster worker', () => {
  assert.ok(!PANEL_ACTION_RULE.includes('AskUserQuestion'), 'AskUserQuestion is the Claude edition\'s tool')
  assert.ok(PANEL_ACTION_RULE.includes('ask_user_question'))
  const input = { chain: { chainId: 'chain-1', objective: 'o' }, truthDir: '/t', parentSessionId: 'p', features: [{ id: 'F1', title: 't', verify: 'true' }], note: '' }
  const cluster = renderDelegationPrompt({ ...input, cluster: true })
  assert.match(cluster, /subagent \/ subagent_fork/)
  assert.ok(!/DSH subagent tools/.test(cluster), 'no made-up tool family name')
  assert.ok(!/AskUserQuestion|Codex(Question|Launch|Plan)/.test(cluster + renderDelegationPrompt(input)))
})

test('L25 head approval leaves the host\'s human-only tools (ask_user_question, exit_plan_mode) to a human', async () => {
  const told = []
  const engine = {
    config: { headApprovesWorkers: true },
    locate: () => ({ chain: { chainId: 'c', sessions: [{ sessionId: 'w', role: 'worker' }] }, store: {} }),
    isWorker: () => true,
    tellHeadOfApproval: entry => { told.push(entry.tool); return false },
  }
  for (const toolName of ['ask_user_question', 'exit_plan_mode', 'bash']) {
    assert.equal(await handleApprovalRequest({}, engine, { toolName, agent: { session: { id: 'w', snapshotEvents: () => [] } } }, async () => 'human'), 'human')
  }
  assert.deepEqual(told, ['bash'], 'only the ordinary tool call reaches the head')
  const cluster = { config: { headApprovesWorkers: true }, membershipForSession: () => undefined }
  for (const tool of ['ask_user_question', 'exit_plan_mode']) {
    let looked = false
    assert.equal(RelayEngine.prototype.tellHeadOfApproval.call({ ...cluster, membershipForSession: () => { looked = true } }, { purpose: 'worker', tool }), false)
    assert.equal(looked, false, `${tool} is never offered to the head`)
  }
})

// ---- L26: who accepts partial coverage, said once --------------------------------------------------------------------

test('L26 no prompt says only a human accepts partial coverage; the feature review that finds a match accepts it', () => {
  const prompts = read('lib/prompts.js')
  const tools = read('lib/tools.js')
  assert.ok(!/only a human can accept partial coverage/i.test(prompts + tools))
  assert.ok(!/a human has accepted any partial coverage/i.test(prompts))
  assert.ok(!/Partial coverage and verify commands are approved by a human/.test(tools))
  const rule = read('lib/rules.js')
  assert.match(rule, /export const COVERAGE_ACCEPT_RULE = /)
  // the three places the review named (opening prompt, handoff prompt, relay_checkpoint description) use the one rule
  assert.ok((prompts.match(/COVERAGE_ACCEPT_RULE/g) ?? []).length >= 3, 'both prompts use it (import plus two uses)')
  assert.ok(tools.includes('COVERAGE_ACCEPT_RULE'))
})

// ---- N11: code and wording that only existed in the Claude edition ------------------------------------------------------

const allLib = () => readdirSync(join(root, 'lib')).filter(name => name.endsWith('.js')).map(name => [`lib/${name}`, read(`lib/${name}`)])

test('N11 budgetLeft and coverageUnderReview are gone (nothing read them, by name or by string)', () => {
  for (const [file, text] of [...allLib(), ['client.js', read('client.js')], ['index.js', read('index.js')], ...readdirSync(join(root, 'locale')).map(name => [`locale/${name}`, read(`locale/${name}`)])]) {
    assert.ok(!text.includes('budgetLeft'), `${file} has no budgetLeft`)
    assert.ok(!text.includes('coverageUnderReview'), `${file} has no coverageUnderReview`)
  }
})

test('N11 lib/engine-review.js no longer reads the Claude edition\'s maxChainCostUsd (depends on R01 rewriting lookAfterReviewer)', () => {
  assert.ok(!read('lib/engine-review.js').includes('maxChainCostUsd'))
})

/** A final reviewer on a chain whose estimated cost is 100 USD of legacy estimates, under `config`. */
async function cappedReviewer(config) {
  const host = createHost({ plugin, config: { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false, ...config } })
  const cwd = mkdtempSync(join(tmpdir(), 'relay-r07-'))
  execFileSync('git', ['init', '-q'], { cwd })
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { chainId } = started
  const { store } = host.engine.findChain(chainId)
  store.update(chainId, (record) => {
    record.estimates = { spent: 100 }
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

test('N11 a reviewer on a chain past maxChainCostCny is not asked again, and the stop says to raise the cap', async (t) => {
  const { host, store, chainId, reviewer } = await cappedReviewer({ maxChainCostCny: 1 })
  t.after(() => host.dispose())
  assert.equal(host.engine.config.maxChainCostCny, 1)
  assert.deepEqual(await reviewer.endTurn(), { continued: false }, 'no extra step is spent past the cap')
  const chain = store.readChain(chainId)
  assert.equal(chain.pausedBy, 'review-failed')
  assert.match(chain.lastError, /maxChainCostCny 上限已用完，先在面板设置里调高/)
})

test('N11 the Claude edition setting maxChainCostUsd reaches the reviewer as maxChainCostCny', async (t) => {
  const { host, store, chainId, reviewer } = await cappedReviewer({ maxChainCostUsd: 1 })
  t.after(() => host.dispose())
  assert.deepEqual(await reviewer.endTurn(), { continued: false })
  assert.match(store.readChain(chainId).lastError, /maxChainCostCny 上限已用完/)
})

test('N11 under the cap the reviewer is still asked once', async (t) => {
  const { host, reviewer } = await cappedReviewer({ maxChainCostCny: 1e6 })
  t.after(() => host.dispose())
  assert.deepEqual(await reviewer.endTurn(), { continued: true })
})

test('N11 strings that reach the model or a person do not name relayd', () => {
  const offenders = []
  // Comments are skipped only in .js files; a Markdown document is read in full (a line opening with ** is text).
  const docs = readdirSync(join(root, 'docs')).filter(name => name.endsWith('.md')).map(name => [`docs/${name}`, read(`docs/${name}`)])
  assert.ok(docs.length > 0, 'docs/*.md are checked')
  for (const [file, text] of [...allLib(), ['client.js', read('client.js')], ['README.md', read('README.md')], ...docs]) {
    const isJs = file.endsWith('.js')
    text.split('\n').forEach((line, index) => {
      if (isJs && /^\s*(\/\/|\*|\/\*)/.test(line)) return
      const code = isJs ? line.replace(/\s\/\/.*$/, '') : line
      if (/relayd/i.test(code)) offenders.push(`${file}:${index + 1}`)
    })
  }
  for (const name of readdirSync(join(root, 'locale'))) assert.ok(!/relayd/i.test(read(`locale/${name}`)), `locale/${name}`)
  assert.deepEqual(offenders, [])
})
