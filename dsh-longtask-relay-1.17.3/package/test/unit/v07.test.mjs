// claude-longtask-relay #128: what the first real run of a batched cluster showed, where this version had it too: a
// deliverable was never committed, a hint was false, and a new file nobody names undid another group's reviews.
import { git, repository, world, feature } from './group-world.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { changedFiles, changedFilesAsync, importedFiles, reviewedAt, scopedFingerprint } from '../../lib/verify.js'
import { waitingItems } from '../../lib/inbox.js'
import { registerTools } from '../../lib/tools.js'
import { loadClient } from './client-kit.mjs'

const put = (cwd, path, text) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text) }
const commit = (cwd, path, text) => { put(cwd, path, text); git(cwd, 'add', path); git(cwd, 'commit', '-q', '-m', path) }

test('relay_finish names the files of the delivery that are not committed, and goes on once they are', async () => {
  const cwd = repository()
  put(cwd, 'scratch.js', 'the user\'s own, there before\n')
  const w = world({ cwd, config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['bin/'], passes: true }), feature('F2', { files: ['a/'], passes: true })] })
  put(cwd, 'bin/tool.js', 'console.log(1)\n')
  put(cwd, 'b/x.js', 'not under any feature\n')
  const refused = await w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all' })
  assert.equal(refused.code, 'uncommitted_delivery', JSON.stringify(refused))
  assert.deepEqual(refused.files, ['bin/tool.js'])
  assert.equal(w.chain().status, 'active')
  git(cwd, 'add', 'bin/tool.js')
  git(cwd, 'commit', '-q', '-m', 'tool')
  const done = await w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all' })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(w.chain().uncommittedDelivery, undefined)
  w.engine.dispose()
})

test('a feature that names no files answers for any code file, but not for one loose since before the chain; a reason lets it through and the human reads it', async () => {
  const cwd = repository()
  put(cwd, 'scratch.js', 'there before\n')
  put(cwd, 'draft.js', 'there before\n')
  const w = world({ cwd, config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { passes: true })] })
  put(cwd, 'draft.js', 'and written on\n')
  put(cwd, 'new.js', 'new\n')
  put(cwd, 'notes.md', 'notes\n')
  const finish = extra => w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all', ...extra })
  assert.deepEqual((await finish()).files, ['draft.js', 'new.js'])
  assert.equal((await finish({ uncommitted: '  ' })).code, 'uncommitted_delivery', 'a blank reason is none')
  const done = await finish({ uncommitted: 'the user commits by hand' })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(w.audit('chain.uncommitted-delivery')[0].detail.reason, 'the user commits by hand')
  // The final run after a review asks again: the same files and reason are written down once.
  const document = w.store.readFeatures(w.chainId)
  assert.equal(await w.engine.holdUncommitted({ chain: w.chain(), store: w.store, document }, 'the user commits by hand', 'system'), undefined)
  assert.equal(w.audit('chain.uncommitted-delivery').length, 1)
  await w.engine.holdUncommitted({ chain: w.chain(), store: w.store, document }, 'another reason', 'system')
  assert.equal(w.audit('chain.uncommitted-delivery').length, 2)
  await w.engine.holdUncommitted({ chain: w.chain(), store: w.store, document }, 'the user commits by hand', 'system')
  assert.match(readFileSync(w.store.paths(w.chainId).progress, 'utf8'), /2 files of the delivery not committed \(draft\.js, new\.js\): the user commits by hand/)
  assert.equal(w.chain().status, 'awaiting_acceptance')
  w.engine.statusCache = null
  const card = waitingItems(w.engine.status(), { detail: id => w.engine.detail(id) }).find(item => item.kind === 'review')
  assert.match(card.text, /有 2 个交付文件没提交（不挡验收；链头的说明：the user commits by hand）：\n[^\n]*draft\.js/)
  // Committed meanwhile, and finished from the panel: the card says it no more.
  git(cwd, 'add', 'draft.js', 'new.js')
  git(cwd, 'commit', '-q', '-m', 'by hand')
  w.store.update(w.chainId, (record) => { record.status = 'active' })
  assert.equal((await w.engine.finishVerified({ chainId: w.chainId, evidence: 'panel' })).ok, true)
  assert.equal(w.chain().uncommittedDelivery, undefined)
  w.engine.dispose()
})

test('what is not committed inside a submodule is the submodule\'s, whatever it was before the chain', async () => {
  const cwd = repository(), sub = repository()
  git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib')
  git(cwd, 'commit', '-q', '-m', 'lib')
  put(cwd, 'lib/a/x.js', 'before\n')
  for (const files of [['lib/a/'], []]) {
    const w = world({ cwd, features: [feature('F1', { files, passes: true })] })
    assert.deepEqual(await w.engine.uncommittedDelivery(w.chain(), w.store, w.store.readFeatures(w.chainId)), ['lib'], JSON.stringify(files))
    w.engine.dispose()
  }
})

test('a finish pressed in the panel is not held for uncommitted files', async () => {
  const w = world({ config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['bin/'], passes: true })] })
  put(w.cwd, 'bin/tool.js', 'x\n')
  const done = await w.engine.finishVerified({ chainId: w.chainId, evidence: 'panel' })
  assert.equal(done.ok, true, JSON.stringify(done))
  w.engine.dispose()
})

test('relay_finish hands the reason on', async () => {
  const calls = []
  const tools = new Map()
  registerTools({ tools: { include: source => { for (const item of source.getAll()) tools.set(item.name, item) } } }, { finishForSession: async (input) => { calls.push(input); return { ok: true } } })
  const tool = tools.get('relay_finish')
  await tool.execute({ evidence: 'all', uncommitted: 'why' }, { agent: { id: 'x' } })
  assert.equal(calls[0]?.uncommitted, 'why')
})

test('a feature reopened while git was asked is not finished', async () => {
  const w = world({ config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['bin/'], passes: true })] })
  const ask = w.engine.uncommittedDelivery
  w.engine.uncommittedDelivery = async (...args) => {
    const files = await ask.apply(w.engine, args)
    w.store.patchFeatures(w.chainId, [{ id: 'F1', passes: false }])
    return files
  }
  const refused = await w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.equal(w.chain().status, 'active')
  w.engine.dispose()
})

test('what a command\'s test files import, however far, is exercised by it', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gh128-imports-'))
  put(cwd, 'test/a.test.mjs', "import assert from 'node:assert'\nimport { a } from '../src/a.js'\nconst c = require('../src/c')\nawait import('../src/lazy/index.js')\n")
  put(cwd, 'src/a.js', "export { b } from './deep/b.js'\nimport './a.js'\n")
  put(cwd, 'src/deep/b.ts', 'export const b = 1\n')
  put(cwd, 'src/c/index.js', '')
  put(cwd, 'src/lazy/index.js', '')
  put(cwd, 'src/other.js', '')
  const reached = importedFiles("node --test 'test/a.test.mjs' && node missing.js", cwd)
  assert.deepEqual([...reached].map(path => path.slice(cwd.length + 1).replaceAll('\\', '/')).sort(), ['src/a.js', 'src/c/index.js', 'src/deep/b.ts', 'src/lazy/index.js', 'test/a.test.mjs'])
  assert.equal(importedFiles('npm test', cwd).size, 0)
  put(cwd, 'src/page.vue', "<script setup>\nimport { a } from './a.js'\nimport rows from './rows.json'\n</script>\n")
  put(cwd, 'src/rows.json', '[]')
  put(cwd, 'test/page.test.js', "import Page from '../src/page.vue'\n// import '../src/other.js'\n/* import '../src/c/index.js'\n */\n")
  assert.deepEqual([...importedFiles('npx vitest run test/page.test.js', cwd)].map(path => path.slice(cwd.length + 1).replaceAll('\\', '/')).sort(), ['src/a.js', 'src/deep/b.ts', 'src/page.vue', 'src/rows.json', 'test/page.test.js'], 'what is commented out is not imported')
  assert.equal(importedFiles('node --check test/a.test.mjs', cwd).size, 0, 'a syntax check runs nothing')
})

test('a pass whose test imports the changed file is not told its verify leaves it out; one that imports nothing of it is', async () => {
  const cwd = repository()
  const test = (from) => `import { x } from '${from}'\nif (x !== 1) throw new Error('no')\n`
  commit(cwd, 'spec/first.mjs', test('../src/one.mjs'))
  commit(cwd, 'spec/second.mjs', "import '../b/x.js'\n")
  writeFileSync(join(cwd, 'b/x.js'), '\n'); git(cwd, 'add', 'b/x.js'); git(cwd, 'commit', '-q', '-m', 'b')
  const w = world({ cwd, features: [feature('F1', { files: ['src/one.mjs'], verify: 'node spec/first.mjs' }), feature('F2', { files: ['src/two.mjs'], verify: 'node spec/second.mjs' })] })
  commit(cwd, 'src/one.mjs', 'export const x = 1\n')
  commit(cwd, 'src/two.mjs', 'export const x = 1\n')
  const result = await w.checkpoint({ features: [{ id: 'F1', passes: true }, { id: 'F2', passes: true }] })
  assert.deepEqual(result.passed ?? w.store.readFeatures(w.chainId).features.filter(entry => entry.passes).map(entry => entry.id), ['F1', 'F2'], JSON.stringify(result))
  assert.deepEqual(w.engine.uncoveredChanges(w.chain(), w.store, w.store.readFeatures(w.chainId).features, w.store.readFeatures(w.chainId).features).map(item => item.id), ['F2'])
  w.engine.dispose()
})

test('a new file nobody names, away from a feature\'s own, leaves its review standing; a changed one, or a new one above it, does not', async () => {
  const cwd = repository()
  commit(cwd, 'lib/util.js', 'old\n')
  const w = world({ cwd, config: { featureReview: true, independentReview: true }, features: [feature('F1', { files: ['a/deep/x.js'], passes: true }), feature('F2', { files: ['b/'], passes: true })] })
  const moved = async (change) => {
    const { reviewHead: head, reviewLoose: loose, reviewLooseMany: looseUnknown } = reviewedAt(cwd, w.store.truthDir)
    change()
    return [...await w.engine.standsOnChanged(w.chain(), w.store, w.store.readFeatures(w.chainId), [{ feature: w.feature('F1'), head, loose, looseUnknown }])]
  }
  assert.deepEqual(await moved(() => commit(cwd, 'src/num/decimal.js', 'new\n')), [], 'another group\'s new helper')
  assert.deepEqual(await moved(() => put(cwd, 'src/num/loose.js', 'new\n')), [], 'not committed yet')
  assert.deepEqual(await moved(() => put(cwd, 'src/num/loose.js', 'changed since\n')), ['F1'], 'it was there, loose, when the review opened')
  assert.deepEqual(await moved(() => commit(cwd, 'lib/util.js', 'changed\n')), ['F1'], 'a shared file that was there')
  assert.deepEqual(await moved(() => commit(cwd, 'a/config.js', 'new\n')), ['F1'], 'a folder above the feature\'s own')
  assert.deepEqual(await moved(() => commit(cwd, 'root.config.js', 'new\n')), ['F1'], 'the root is above everything')
  assert.deepEqual(await moved(() => {}), [])
  for (let at = 0; at < 60; at += 1) put(cwd, `src/num/many${at}.js`, 'loose\n')
  assert.deepEqual(await moved(() => put(cwd, 'src/num/many1.js', 'changed since\n')), ['F1'], 'too many loose files to list: none is taken for new')
  assert.equal(typeof scopedFingerprint(cwd, ['a']), 'string')
  w.engine.dispose()
})

test('the acceptance page lists the files left uncommitted, and why', () => {
  const { rpAcceptanceTab } = loadClient(['rpAcceptanceTab'], { lookup: key => ({ uncommittedTitle: '{n} loose', uncommittedReason: 'because {reason}' })[key] ?? key })
  const ctx = {
    act: () => {}, busy: false, busyFor: () => false, chainsById: new Map(), details: {}, finishEvidence: '', modal: null,
    openSession: () => {}, openTab: () => {}, say: () => {}, setDrawer: () => {}, setFinishEvidence: () => {}, setModal: () => {},
    statusOf: () => ({ pill: 'act', label: 'awaiting' }),
  }
  const render = (status, uncommittedDelivery) => JSON.stringify(rpAcceptanceTab(ctx, { chainId: 'chain-x', status, featuresTotal: 1, featuresDone: 1, review: { round: 1, outcome: 'passed' } }, { features: [{ id: 'A', passes: true, coverage: 'full' }], uncommittedDelivery }))
  const left = { files: Array.from({ length: 12 }, (_, at) => `f${at}.js`), count: 12, reason: 'by $& hand' }
  const text = render('awaiting_acceptance', left)
  for (const part of ['12 loose', 'because by $& hand', 'f9.js…']) assert.ok(text.includes(part), part)
  assert.equal(text.includes('sepf10.js'), false)
  assert.ok(!render('awaiting_acceptance', null).includes('loose'))
})

test('a finish asked for while the final run works says so, whatever its commands have written', async () => {
  const cwd = repository()
  const w = world({ cwd, config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['a/'], passes: true })] })
  put(cwd, 'a/made.js', 'made by a verify command\n')
  w.engine.finishingChains.add(w.chainId)
  for (const extra of [{}, { uncommitted: 'because' }]) {
    await assert.rejects(w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all', ...extra }), /already finishing/)
  }
  assert.equal(w.chain().uncommittedDelivery, undefined)
  w.engine.finishingChains.delete(w.chainId)
  w.engine.dispose()
})

test('in a workspace that is a folder of its repository, the changed files are named from the workspace', async () => {
  const root = repository()
  const cwd = join(root, 'pkg')
  commit(root, 'pkg/spec/one.mjs', "import '../src/one.mjs'\n")
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  commit(root, 'pkg/src/one.mjs', 'export const x = 1\n')
  put(root, 'pkg/spec/one.mjs', "import '../src/one.mjs'\n\n")
  put(root, 'pkg/new.js', '\n')
  assert.deepEqual([...changedFiles(cwd, base)].sort(), ['new.js', 'spec/one.mjs', 'src/one.mjs'])
  assert.deepEqual([...await changedFilesAsync(cwd, base)].sort(), ['new.js', 'spec/one.mjs', 'src/one.mjs'])
})

test('the audit page says which files a finish left uncommitted, and why', () => {
  const { auditDetail } = loadClient(['auditDetail'])
  assert.equal(auditDetail({ kind: 'chain.uncommitted-delivery', detail: { files: ['a.js', 'b.js'], count: 2, reason: 'by hand' } }), '2 · a.js, b.js · by hand')
})

test('a document the features name is part of the delivery; a note, or what a verify writes, is not', async () => {
  const cwd = repository()
  commit(cwd, 'docs/old.md', 'old\n')
  put(cwd, 'docs/before.md', 'loose since before the chain\n')
  const w = world({ cwd, config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['docs/', 'README.md', 'reports/summary.md'], passes: true }), feature('F2', { passes: true })] })
  for (const path of ['docs/old.md', 'docs/guide.md', 'docs/reports/run.md', 'README.md', 'reports/summary.md', 'reports/run.md', 'notes.md', 'todo.txt']) put(cwd, path, 'written\n')
  const finish = extra => w.engine.finishForSession({ agent: w.agent, chainId: w.chainId, evidence: 'all', ...extra })
  const refused = await finish()
  assert.equal(refused.code, 'uncommitted_delivery', JSON.stringify(refused))
  assert.deepEqual([...refused.files].sort(), ['README.md', 'docs/guide.md', 'docs/old.md', 'reports/summary.md'])
  git(cwd, 'add', ...refused.files)
  git(cwd, 'commit', '-q', '-m', 'documents')
  const done = await finish()
  assert.equal(done.ok, true, JSON.stringify(done))
  w.engine.dispose()
})

test('many loose notes do not cost the record of the code that was loose before the chain', async () => {
  const cwd = repository()
  put(cwd, 'src/mine.js', 'loose since before the chain\n')
  for (let i = 0; i < 201; i += 1) put(cwd, `notes/${i}.md`, 'note\n')
  const w = world({ cwd, config: { requireAcceptance: true, requireHumanFinish: true }, features: [feature('F1', { files: ['src/'], passes: true })] })
  assert.deepEqual(Object.keys(w.chain().looseAtStart), ['src/mine.js'])
  w.engine.dispose()
})
