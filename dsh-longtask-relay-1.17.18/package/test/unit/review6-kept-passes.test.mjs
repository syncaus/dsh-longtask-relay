// DSH #6 S2 / S4 / M2: which passes a checkpoint and a final run keep. A tracked snapshot counts as code; what a command
// writes into an ignored folder does not void what passed; one command changed leaves the passes of the others.
import { gitWorld, tmp } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const slash = path => path.split('\\').join('/')
const script = body => `node -e "${body}"`
const finish = world => world.engine.finishVerified({ agent: world.head, chainId: world.chainId, evidence: 'all done' })
const countOf = (world, command) => world.ran.filter(item => item === command).length

/** A chain whose features all pass and whose verifyFull fails: the final run keeps what passed. */
function finalWorld({ verifyFull, features, files = {}, config = {} }) {
  const world = gitWorld({
    files: { '.gitignore': '.relay/\ndist/\n.env\n', 'src/a.js': 'one\n', ...files },
    document: { verifyFull, features },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false, finishCopies: 1, ...config },
  })
  world.engine.fingerprints.set(world.chainId, features.map(({ id, title }) => ({ id, title })))
  world.local.patchFeatures(world.chainId, features.map(({ id }) => ({ id, passes: true, evidence: 'ran', coverage: 'full' })))
  return world
}

const readsSnapshot = script("process.exit(require('fs').readFileSync('src/__snapshots__/a.snap','utf8')==='good'?0:1)")

test('#6 S2 checkpoint：已跟踪的快照改坏后，验证命令重跑，不沿用旧的通过', async () => {
  const world = gitWorld({
    files: { '.gitignore': '.relay/\n', 'src/__snapshots__/a.snap': 'good', 'logo.svg': '<svg/>' },
    document: { features: [{ id: 'F1', title: 'one', verify: readsSnapshot, files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false },
  })
  await world.engine.verifyIdle(world.chainId)
  const chain = world.local.readChain(world.chainId)
  const run = async () => (await world.engine.runCommands(chain, [readsSnapshot], world.cwd)).get(readsSnapshot)
  assert.equal((await run()).exitCode, 0)
  assert.equal((await run()).reused, true, 'the same code: the pass is reused')
  writeFileSync(join(world.root, 'src/__snapshots__/a.snap'), 'broken')
  const after = await run()
  assert.equal(after.reused, undefined)
  assert.equal(after.exitCode, 1)
})

test('#6 S2 收尾：已跟踪的快照在两次收尾之间改坏，读它的功能重新验证，不带过旧的通过', async () => {
  const world = finalWorld({ verifyFull: script('process.exit(1)'), features: [{ id: 'F1', title: 'one', verify: readsSnapshot, files: ['src'] }], files: { 'src/__snapshots__/a.snap': 'good' } })
  assert.equal((await finish(world)).code, 'verify_failed')
  assert.equal(countOf(world, readsSnapshot), 1)
  writeFileSync(join(world.root, 'src/__snapshots__/a.snap'), 'broken')
  await finish(world)
  assert.ok(countOf(world, readsSnapshot) > 1, 'F1 ran again')
  assert.equal(world.local.readFeatures(world.chainId).features[0].passes, false, 'and is reopened')
})

test('#6 S4 / F45 同一次报告里共用的检查：它自己写的忽略文件不让它重跑，别处改了 .env 才重跑', async () => {
  const world = gitWorld({
    files: { '.gitignore': '.relay/\n*.tsbuildinfo\n.env\n', 'src/a.js': 'one\n', '.env': 'A=1\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: 'node -v', files: ['src'] }] },
    config: { requireHumanAcceptedCoverage: false, requireCommandApproval: false },
  })
  await world.engine.verifyIdle(world.chainId)
  const chain = world.local.readChain(world.chainId)
  const types = script("require('fs').writeFileSync('x.tsbuildinfo',String(Date.now())+process.pid)")
  const commands = [1, 2, 3].map(at => `${types} && ${script(`process.exit(${at}-${at})`)}`)
  const reuse = world.engine.sharedParts(world.cwd, world.local)
  const run = async command => (await world.engine.runCommands(chain, [command], world.cwd, undefined, reuse, { fresh: true })).get(command)
  assert.equal((await run(commands[0])).reusedParts, undefined)
  assert.deepEqual((await run(commands[1])).reusedParts, [types], 'what the check wrote is its own')
  writeFileSync(join(world.root, '.env'), 'A=2 and longer\n')
  const third = await run(commands[2])
  assert.equal(third.exitCode, 0)
  assert.equal(third.reusedParts, undefined, 'an input somebody changed: the check runs again')
})

const writesDist = script("const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/out.js',String(Date.now())+process.pid)")

test('#6 S4 验证命令写被忽略的 dist/：代码没变时下一次收尾沿用已有的通过；之后有人改了被忽略的 .env 则全部重跑', async () => {
  const keep = script('process.exit(0)')
  const world = finalWorld({ verifyFull: script('process.exit(1)'), features: [{ id: 'F1', title: 'one', verify: keep }, { id: 'F2', title: 'two', verify: writesDist }] })
  writeFileSync(join(world.root, '.env'), 'A=1\n')
  assert.equal((await finish(world)).code, 'verify_failed')
  assert.equal((await finish(world)).code, 'verify_failed')
  assert.deepEqual([countOf(world, keep), countOf(world, writesDist)], [1, 1], 'both passes are kept')
  writeFileSync(join(world.root, '.env'), 'A=two\n')
  await finish(world)
  assert.deepEqual([countOf(world, keep), countOf(world, writesDist)], [2, 2], 'an ignored input someone changed voids them')
})

test('#6 S4 后面的命令正在跑时有人改了被忽略的 .env：先前的通过不沿用，下一次收尾重跑', async () => {
  const reads = script("process.exit(require('fs').readFileSync('.env','utf8').startsWith('A=1')?0:1)")
  const slow = script("const fs=require('fs');fs.writeFileSync('started.log','x');const t=setInterval(()=>{if(fs.existsSync('go.log'))clearInterval(t)},20)")
  const world = finalWorld({ verifyFull: script('process.exit(1)'), features: [{ id: 'F1', title: 'one', verify: reads }, { id: 'F2', title: 'two', verify: slow }], files: { '.gitignore': '.relay/\n.env\n*.log\n' } })
  writeFileSync(join(world.root, '.env'), 'A=1\n')
  const running = finish(world)
  while (!existsSync(join(world.root, 'started.log'))) await new Promise(done => setTimeout(done, 20))
  writeFileSync(join(world.root, '.env'), 'BROKEN\n')
  writeFileSync(join(world.root, 'go.log'), 'x')
  await running
  await finish(world)
  assert.equal(world.local.readFeatures(world.chainId).features[0].passes, false, 'F1 was run again on the .env there is now')
})

test('#6 S4 verifyFull 写了 dist/ 后失败：代码没变时这次失败仍然算数，不再催链头去收尾重等一遍', async () => {
  const full = `${writesDist.slice(0, -1)};process.exit(1)"`
  const world = finalWorld({ verifyFull: full, features: [{ id: 'F1', title: 'one', verify: script('process.exit(0)') }] })
  await finish(world)
  assert.equal(existsSync(join(world.root, 'dist/out.js')), true)
  const stands = () => world.engine.fullFailureStandsAsync(world.local.readChain(world.chainId), world.local)
  assert.equal((await stands())?.command, full)
  writeFileSync(join(world.root, 'src/a.js'), 'two\n')
  assert.equal(await stands(), null, 'changed code: the failure is of the past')
})

test('#6 M2 换掉 verifyFull、换个终端启动宿主，都不作废其他命令已有的通过', async (t) => {
  const keep = script('process.exit(0)')
  const flag = join(tmp('relay-6-m2-'), 'flag')
  writeFileSync(flag, 'x')
  const full = script(`process.exit(require('fs').existsSync('${slash(flag)}')?1:0)`)
  const world = finalWorld({ verifyFull: full, features: [{ id: 'F1', title: 'one', verify: keep }] })
  const before = process.env.WT_SESSION
  t.after(() => { if (before === undefined) delete process.env.WT_SESSION; else process.env.WT_SESSION = before })
  assert.equal((await finish(world)).code, 'verify_failed')
  world.engine.setVerify({ chainId: world.chainId, featureId: '@full', command: `${full} again` })
  process.env.WT_SESSION = 'another terminal'
  assert.equal((await finish(world)).code, 'verify_failed')
  assert.equal(countOf(world, keep), 1, 'F1 keeps its pass')
  rmSync(flag)
})
