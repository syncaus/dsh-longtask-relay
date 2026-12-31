// DSH #6 M1 / L10 / L11: a feature review of a feature that names no files ends while others go on working; a commit that
// changes no content, or a git that could not answer, makes no verdict stale; a feature reopened meanwhile is left alone.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { codeFingerprintAsync, scopedFingerprintAsync } from '../../lib/verify.js'
import { chainWorld, feature } from './relay-world.mjs'

const MATCH = { verdicts: [{ id: 'F001', verdict: 'match', evidence: 'src/F001.js:1', setup: { data: 'real', peer: 'real' } }], summary: 'looks fine', requirementsCheck: 'checked' }
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true })
const until = async (holds, what, ms = 20_000) => {
  for (let t = 0; !holds(); t += 20) {
    if (t > ms) assert.fail(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A chain whose F001 passes; each feature reviewer the engine opens is a session of the fake host. */
async function reviewWorld(t, extra) {
  const world = await chainWorld({
    config: { pluginVerify: false, featureReview: true, independentReview: true, requireHumanFinish: false, requireAcceptance: false },
    features: [feature('F001', extra), feature('F002')],
    idle: true,
  })
  t.after(() => world.host.dispose())
  world.store.patchFeatures(world.chainId, [{ id: 'F001', passes: true, evidence: 'ran it: exit 0', coverage: 'full' }])
  let opened = 0
  world.engine.startReviewerSession = async ({ register }) => {
    const sessionId = `fr${opened += 1}`
    await register(sessionId)
    world.host.open({ id: sessionId, cwd: world.cwd })
    return { sessionId, native: false }
  }
  world.review = async (at) => { await until(() => world.engine.featureReviewWaits.has(`fr${at}`), `reviewer ${at}`) }
  world.verdict = at => world.host.callTool(`fr${at}`, 'relay_review', MATCH)
  world.audit = kind => world.engine.audit(world.chainId, 1000).filter(record => record.kind === kind && record.detail?.id === 'F001')
  void world.engine.queueFeatureReview(world.chainId, 'F001')
  await world.review(1)
  return world
}

test('#6 M1 没写 files 的功能：工作区一直有人改代码时，评审只作废一次，第二次的结论记下并注明代码有变', async (t) => {
  const world = await reviewWorld(t, { files: [] })
  writeFileSync(join(world.cwd, 'one.js'), '1\n')
  assert.equal((await world.verdict(1)).outcome, 'stale')
  await world.review(2)
  writeFileSync(join(world.cwd, 'two.js'), '2\n')
  assert.equal((await world.verdict(2)).outcome, 'match')
  const [passed] = world.audit('feature-review.passed')
  assert.equal(passed.detail.codeChanged, true)
  assert.notEqual(passed.detail.code, await codeFingerprintAsync(world.cwd, world.store.truthDir), 'recorded with the code it read, not the code of now')
})

test('#6 M1 评审期间只提交、内容没变：两种功能的结论都算数', async (t) => {
  for (const files of [[], ['src']]) {
    const world = await reviewWorld(t, { files })
    mkdirSync(join(world.cwd, 'src'), { recursive: true })
    const entry = world.store.readChain(world.chainId).sessions.find(session => session.sessionId === 'fr1')
    writeFileSync(join(world.cwd, 'src', 'late.js'), 'late\n')
    // The review opened on this content, not committed yet.
    const code = await codeFingerprintAsync(world.cwd, world.store.truthDir)
    const scope = files.length === 0 ? undefined : await scopedFingerprintAsync(world.cwd, files)
    world.store.update(world.chainId, (chain) => { Object.assign(chain.sessions.find(session => session.sessionId === entry.sessionId), { reviewCode: code, ...(scope === undefined ? {} : { reviewScope: scope }) }) })
    git(world.cwd, 'add', 'src/late.js')
    git(world.cwd, 'commit', '-q', '-m', 'the same content')
    assert.equal((await world.verdict(1)).outcome, 'match', JSON.stringify(files))
    assert.equal(world.audit('feature-review.stale').length, 0)
  }
})

test('#6 L11 算指纹时 git 偶发失败：不当成代码变了', async (t) => {
  const world = await reviewWorld(t, { files: [] })
  const path = process.env.PATH
  process.env.PATH = ''
  let result
  try { result = await world.verdict(1) } finally { process.env.PATH = path }
  assert.equal(result.outcome, 'match', JSON.stringify(result))
  assert.equal(world.audit('feature-review.stale').length, 0)
})

test('#6 L10 算指纹期间功能被重开：结论只记为已过时，不记通过', async (t) => {
  const world = await reviewWorld(t, { files: [] })
  const pending = world.verdict(1)
  world.store.patchFeatures(world.chainId, [{ id: 'F001', passes: false }])
  assert.equal((await pending).outcome, 'superseded')
  assert.equal(world.audit('feature-review.passed').length, 0)
})
