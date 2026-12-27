// Z01: the docs say what the code does, and every source item H01-H18 has a live scenario that names it.
// The README config table against lib/config.js is checked by u03.test.mjs (X10); this file does not repeat it.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DEFAULT_CONFIG } from '../../lib/config.js'
import { HEAD_APPROVAL_TIMEOUT_MS } from '../../lib/head-approval.js'
import { CLAIM_WATCH } from '../../lib/owner.js'

const repoFile = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8')
const SECTION = '## 1.15.0 审查修复后用户看得到的变化'
const HIGH = Array.from({ length: 18 }, (_, index) => `H${String(index + 1).padStart(2, '0')}`)

/** Names of the docs that mention the design file the package does not ship. */
function mentionsMissingDesign(files) {
  return Object.entries(files).filter(([, text]) => text.includes('GATES-DESIGN')).map(([name]) => name)
}

/** The source ids each scenario file names in `export const sources = [...]`. */
function scenarioSources(files) {
  const found = new Map()
  for (const [name, text] of Object.entries(files)) {
    const match = /export const sources = \[([^\]]*)\]/.exec(text)
    found.set(name, match === null ? [] : [...match[1].matchAll(/'([A-Z]\d+)'/g)].map(item => item[1]))
  }
  return found
}

/** The ids of `wanted` that no scenario names. */
function uncovered(wanted, files) {
  const named = new Set([...scenarioSources(files).values()].flat())
  return wanted.filter(id => !named.has(id))
}

const scenarioDir = new URL('../live/scenarios/', import.meta.url)
const scenarios = Object.fromEntries(readdirSync(scenarioDir).filter(name => name.endsWith('.mjs')).map(name => [name, readFileSync(new URL(name, scenarioDir), 'utf8')]))

test('README 和 DETAIL 不再引用包里没有的 GATES-DESIGN.md', () => {
  const docs = { 'README.md': repoFile('README.md'), 'docs/DETAIL.md': repoFile('docs/DETAIL.md') }
  assert.ok(Object.values(docs).every(text => text.length > 1000), 'both docs were read')
  assert.deepEqual(mentionsMissingDesign(docs), [])
  // The check bites: a doc that still names it is caught.
  assert.deepEqual(mentionsMissingDesign({ ...docs, 'README.md': `${docs['README.md']}\n详见 GATES-DESIGN.md 第 4 节。` }), ['README.md'])
})

test('README 有一节写明这一版改变了哪些用户看得到的行为', () => {
  const readme = repoFile('README.md')
  const start = readme.indexOf(SECTION)
  assert.ok(start >= 0, `the README has the section ${SECTION}`)
  const body = readme.slice(start, readme.indexOf('\n## ', start + 1))
  const lines = body.split(/\r?\n/).filter(line => line.startsWith('- '))
  assert.ok(lines.length >= 5, 'the section lists the changes')
  for (const line of lines) assert.match(line, /（[A-Z]\d+(、[A-Z]\d+)*）。?$/, `each change names its source item: ${line.slice(0, 40)}`)
  assert.equal(readme.replace(SECTION, '## 别的标题').includes(SECTION), false, 'the heading check bites: without the heading it is not found')
})

test('H01-H18 每一条在 test/live/scenarios 至少有一个场景，场景文件里标明来源编号', () => {
  assert.ok(Object.keys(scenarios).length > 0, 'the scenarios were found')
  assert.ok([...scenarioSources(scenarios).values()].some(ids => ids.length > 0), 'scenarios declare their sources')
  assert.deepEqual(uncovered(HIGH, scenarios), [])
  // The check bites: a scenario set that lost one id is reported.
  const without = Object.fromEntries(Object.entries(scenarios).map(([name, text]) => [name, text.replace(/'H07'/g, "'X99'")]))
  assert.deepEqual(uncovered(HIGH, without), ['H07'])
})

test('CI 工作流跑全部真宿主场景', () => {
  const workflow = repoFile('.github/workflows/test.yml')
  const runs = workflow.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('run:'))
  assert.ok(runs.length > 0, 'the workflow has run steps')
  assert.ok(runs.includes('run: node test/live/run.mjs --all'), 'a step runs every scenario')
  assert.equal(workflow.replace('node test/live/run.mjs --all', 'node test/live/run.mjs h01-host-exit').includes('run: node test/live/run.mjs --all'), false, 'the check bites')
})

test('飞书默认值：README 写的和 lib/config.js 一致，notifyEnabled 不管飞书', () => {
  const readme = repoFile('README.md')
  assert.equal(DEFAULT_CONFIG.feishuEnabled, true)
  assert.equal(DEFAULT_CONFIG.feishuApprovers, '')
  const row = readme.split(/\r?\n/).find(line => line.startsWith('| `feishuEnabled`'))
  assert.ok(row !== undefined, 'the table has the Feishu row')
  assert.ok(row.split(' | ')[1].startsWith('`true` / 空'), 'the row gives feishuEnabled as true and the rest empty')
  assert.ok(row.includes('没填 App ID / Secret 时不连接'), 'the row says what an unset app does')
  assert.ok(readme.includes('`notifyEnabled` 只管 Webhook 和本机命令，不管飞书'))
  for (const file of ['lib/feishu.js', 'lib/feishu-service.js', 'lib/feishu-actions.js']) assert.equal(repoFile(file).includes('notifyEnabled'), false, `${file} does not read notifyEnabled`)
})

test('先到先算与重启接手：README 的时间和代码常量一致', () => {
  const readme = repoFile('README.md')
  assert.equal(HEAD_APPROVAL_TIMEOUT_MS, 15 * 60_000)
  assert.ok(readme.includes('链头 15 分钟没答就退出这场比赛'))
  assert.equal(CLAIM_WATCH.ms, 15_000)
  assert.ok(readme.includes('15 秒一次的巡检'))
  assert.ok(readme.includes('先答的算，其余的卡被收回'))
})
