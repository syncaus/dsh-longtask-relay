// DSH #6 S3 / M3: what holds up the check after a merge. A file that lay there before the chain began, one the head says
// stays uncommitted, and one the commands write themselves do not; a feature nothing can be run for is not waited for.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cluster, commit, feature, file, git, group, repository, until } from './group-world.mjs'

const NOTE = `const fs = require('node:fs')
fs.appendFileSync('runs.log', process.argv[2] + '\\n')
if (process.argv[3] === 'stamp') fs.writeFileSync('build-info.json', JSON.stringify({ at: process.hrtime.bigint().toString() }))
`

async function launched(verifies, { config = {}, prepare = () => {} } = {}) {
  const cwd = repository()
  commit(cwd, 'check.cjs', NOTE)
  commit(cwd, 'build-info.json', '{}')
  prepare(cwd)
  const features = verifies.map((verify, at) => feature(`F${at + 1}`, file(`F${at + 1}.js`, { verify })))
  const ids = features.map(item => item.id)
  const w = cluster({ cwd, features, groups: [group('one', ...ids)], config })
  await w.launch()
  for (const id of ids) commit(w.results()[0].worktree.path, `${id}.js`, `${id}\n`)
  w.pass(...ids)
  w.engine.fingerprints.set(w.chainId, features.map(({ id, title }) => ({ id, title })))
  return {
    ...w, cwd,
    ran: () => { try { return readFileSync(join(cwd, 'runs.log'), 'utf8').trim().split('\n') } catch { return [] } },
    merge: () => w.engine.mergeGroup({ chainId: w.chainId, groupId: 'G1' }),
    finish: more => w.engine.finishVerified({ agent: w.agent, chainId: w.chainId, evidence: 'x', bySession: true, ...more }),
    over: () => until(() => w.chain().mergeCheck === undefined),
    settled: () => until(() => !w.engine.mergeChecks.has(w.chainId)),
    held: () => until(() => w.chain().mergeCheck?.held?.length > 0),
    heard: tag => w.told.filter(text => text.includes(`<${tag}>`)),
  }
}

test('#6 S3 开链前就有、之后没动过的文件不挡合并后复验；动过就算', async () => {
  const w = await launched(['node check.cjs one'], { prepare: cwd => writeFileSync(join(cwd, 'my-notes.json'), 'mine\n') })
  try {
    assert.ok(w.chain().looseAtStart['my-notes.json'], 'noted as the chain began')
    await w.merge()
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.equal(w.heard('relay_merge_held').length, 0)
    assert.equal(w.feature('F1').verification.exitCode, 0)
    writeFileSync(join(w.cwd, 'my-notes.json'), 'changed since\n')
    assert.deepEqual(await w.engine.looseWork(w.chain(), w.store), ['my-notes.json'])
  } finally { w.engine.dispose() }
})

test('#6 S3 链头说明文件要留着不提交：复验带着它重跑并算数，之后不再为它停下', async () => {
  const w = await launched(['node check.cjs one'])
  try {
    writeFileSync(join(w.cwd, 'my-notes.json'), 'mine\n')
    await w.merge()
    assert.ok(await w.held())
    assert.ok(await w.settled())
    assert.match(w.heard('relay_merge_held')[0], /leave alone.*relay_finish with uncommitted/)
    const refused = await w.finish()
    assert.match(refused.message, /my-notes\.json.*relay_finish with uncommitted/)
    assert.deepEqual(w.ran(), ['one'], 'without a reason nothing is run again')
    const again = await w.finish({ uncommitted: 'the user\'s own notes' })
    assert.equal(again.ok, false)
    assert.match(again.message, /still running/)
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.deepEqual(w.ran(), ['one', 'one'])
    assert.equal(w.feature('F1').verification.exitCode, 0)
    const said = w.audit('chain.uncommitted-delivery')[0].detail
    assert.deepEqual([said.files, said.reason], [['my-notes.json'], 'the user\'s own notes'])
    assert.equal(git(w.cwd, 'status', '--porcelain', 'my-notes.json').trim(), '?? my-notes.json', 'the file is left alone')
  } finally { w.engine.dispose() }
})

test('#6 S3 两条验证命令每次都改写同一个已跟踪文件：收拾干净一次之后复验结束，不再循环', async () => {
  const w = await launched(['node check.cjs one stamp', 'node check.cjs two stamp'])
  try {
    await w.merge()
    assert.ok(await until(() => w.chain().mergeCheck?.held?.length === 2), JSON.stringify(w.chain().mergeCheck))
    assert.ok(await w.settled())
    git(w.cwd, 'checkout', '-q', '--', 'build-info.json')
    await w.engine.runMergeCheck(w.chainId)
    assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
    assert.deepEqual(w.ran(), ['one', 'two', 'one', 'two'])
    assert.deepEqual(['F1', 'F2'].map(id => w.feature(id).verification?.exitCode), [0, 0])
    assert.equal(w.heard('relay_merge_held').length, 1)
  } finally { w.engine.dispose() }
})

test('#6 M3 关掉插件执行验证，或功能没有验证命令：合并后不停在等批准，也不跑命令', async () => {
  for (const [verify, config] of [['node check.cjs one', { pluginVerify: false, requireCommandApproval: true }], ['', { requireCommandApproval: true }]]) {
    const w = await launched([verify], { config })
    try {
      await w.merge()
      assert.ok(await w.over(), JSON.stringify(w.chain().mergeCheck))
      assert.deepEqual(w.ran(), [])
      assert.equal(w.feature('F1').passes, true)
    } finally { w.engine.dispose() }
  }
})
