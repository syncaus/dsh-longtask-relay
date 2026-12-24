// R07: prompts and skill. The skill ships with the package, the panel names the prompts give are the panel's own, and
// the prompts say one thing about who accepts partial coverage. Cases are named by the review item they cover.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n')
const SKILL = 'skills/relay-chain/SKILL.md'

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

test('L24 package.json files lists skills and npm pack carries the skill', () => {
  assert.ok(JSON.parse(read('package.json')).files.includes('skills'))
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
  const packed = JSON.parse(out)[0].files.map(file => file.path)
  assert.ok(packed.includes(SKILL), `npm pack lists ${SKILL}`)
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

test('N11 strings that reach the model or a person do not name relayd', () => {
  const offenders = []
  for (const [file, text] of [...allLib(), ['client.js', read('client.js')], ['README.md', read('README.md')]]) {
    text.split('\n').forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      const code = line.replace(/\s\/\/.*$/, '')
      if (/relayd/i.test(code)) offenders.push(`${file}:${index + 1}`)
    })
  }
  for (const name of readdirSync(join(root, 'locale'))) assert.ok(!/relayd/i.test(read(`locale/${name}`)), `locale/${name}`)
  assert.deepEqual(offenders, [])
})
