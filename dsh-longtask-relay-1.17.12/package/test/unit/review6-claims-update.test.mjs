// DSH #6 E1 / M7 / U1 / L14: a claim this relayd holds is confirmed by one read; a lock candidate this process left
// behind does not shut it out; an update that does not run on this DSH is not pulled; a failed check is asked again.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { ChainClaims, CLAIM_LOCK } from '../../lib/owner.js'
import { applyPluginUpdate, checkPluginUpdate, HOST } from '../../lib/update.js'
import { loadClient } from './client-kit.mjs'

test('#6 E1 自己持有的认领只读一次文件，不再加锁；别人接手过的仍然认得出', () => {
  const claims = new ChainClaims(mkdtempSync(join(tmpdir(), 'relay-6-claim-')))
  assert.equal(claims.claim('chain-1'), true)
  const names = ['readFileSync', 'writeFileSync', 'linkSync', 'readdirSync', 'statSync', 'mkdirSync', 'unlinkSync', 'rmSync']
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]))
  let calls = 0
  for (const name of names) fs[name] = (...args) => { calls += 1; return originals[name](...args) }
  syncBuiltinESMExports()
  try {
    assert.equal(claims.claim('chain-1'), true)
  } finally {
    Object.assign(fs, originals)
    syncBuiltinESMExports()
  }
  assert.equal(calls, 1)
  const other = new ChainClaims(claims.dir)
  writeFileSync(claims.path('chain-1'), other.record)
  assert.equal(claims.claim('chain-1'), false)
  claims.releaseAll()
  other.releaseAll()
})

test('#6 M7 本进程没清掉的锁文件不把自己挡在外面，也被清掉；别的进程正拿着的仍然要等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-6-lock-'))
  const claims = new ChainClaims(dir)
  const lock = `${claims.path('chain-1')}.lock`
  const left = (pid) => { writeFileSync(lock, `${pid}\n`); for (const kind of ['choosing-', 'gen-00000001-']) writeFileSync(`${lock}.${kind}${String(pid).padStart(8, '0')}-deadbeef`, `${pid}\n`) }
  const wait = CLAIM_LOCK.waitMs
  CLAIM_LOCK.waitMs = 300
  try {
    left(process.pid)
    assert.equal(claims.claim('chain-1'), true)
    assert.deepEqual(readdirSync(dir), ['chain-1.json'])
    claims.release('chain-1')
    left(process.ppid)
    assert.equal(claims.claim('chain-1'), false)
  } finally {
    CLAIM_LOCK.waitMs = wait
    claims.releaseAll()
  }
})

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim()
/** An installed plugin whose upstream is one version ahead and asks for DSH `dsh`. */
function installed(dsh) {
  const base = mkdtempSync(join(tmpdir(), 'relay-6-update-'))
  const [origin, work, peer] = ['origin.git', 'work', 'peer'].map(name => join(base, name))
  const manifest = (version, range) => JSON.stringify({ name: 'dsh-longtask-relay', version, engines: { dsh: range } })
  mkdirSync(origin)
  mkdirSync(work)
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(work, 'init', '-q', '-b', 'main')
  writeFileSync(join(work, 'package.json'), manifest('1.0.0', '^0.3.0'))
  git(work, 'add', 'package.json')
  git(work, 'commit', '-q', '-m', 'one')
  git(work, 'remote', 'add', 'origin', origin)
  git(work, 'push', '-q', '-u', 'origin', 'main')
  git(base, 'clone', '-q', origin, peer)
  writeFileSync(join(peer, 'package.json'), manifest('2.0.0', dsh))
  git(peer, 'commit', '-q', '-am', 'two')
  git(peer, 'push', '-q')
  return { work, version: () => JSON.parse(readFileSync(join(work, 'package.json'), 'utf8')).version, done: () => rmSync(base, { recursive: true, force: true }) }
}

test('#6 U1 新版本不支持当前 DSH：不提示可更新、不拉代码，并说明要先升级 DSH；支持的照常更新', async (t) => {
  const evaluate = HOST.evaluate
  t.after(() => { HOST.evaluate = evaluate })
  // As the host answers (dsh-app-boot evaluatePluginCompatibility) on DSH 0.3.0.
  HOST.evaluate = async manifest => (manifest.engines.dsh === '^0.3.0' ? undefined : { requirements: { 'engines.dsh': manifest.engines.dsh }, runtimeVersion: '0.3.0', exempted: false })
  const newer = installed('^0.4.0-rc.1')
  const check = await checkPluginUpdate(newer.work, { wait: true })
  assert.deepEqual([check.available, check.behind, check.latestVersion, check.incompatible], [false, 1, '2.0.0', { requires: '^0.4.0-rc.1', runtimeVersion: '0.3.0' }])
  const refused = await applyPluginUpdate(newer.work)
  assert.deepEqual([refused.ok, refused.reason, newer.version()], [false, 'incompatible', '1.0.0'])
  const { rpApplyUpdate } = loadClient(['rpApplyUpdate'], { rpc: async () => ({ ok: true, value: refused }), lookup: () => undefined })
  const said = await rpApplyUpdate()
  assert.equal(said.reload, false)
  assert.match(said.note, /2\.0\.0.*\^0\.4\.0-rc\.1.*0\.3\.0.*升级 DSH/)
  newer.done()

  const fits = installed('^0.3.0')
  assert.equal((await checkPluginUpdate(fits.work, { wait: true })).available, true)
  const applied = await applyPluginUpdate(fits.work)
  assert.deepEqual([applied.ok, applied.reloadRequired, fits.version()], [true, true, '2.0.0'])
  fits.done()

  // A host without that check: the update goes on as before.
  HOST.evaluate = evaluate
  const unknown = installed('^9.0.0')
  assert.equal((await applyPluginUpdate(unknown.work)).ok, true)
  unknown.done()
})

test('#6 L14 更新检查失败不缓存：下一次打开面板重新检查', async () => {
  const answers = [{ available: false, reason: 'git-error' }, { available: true, reason: 'ok' }]
  let asked = 0
  const { rpCheckUpdate } = loadClient(['rpCheckUpdate'], { rpc: async () => ({ ok: true, value: answers[asked++] }), lookup: () => undefined })
  assert.equal((await rpCheckUpdate()).reason, 'git-error')
  assert.equal((await rpCheckUpdate()).available, true)
  await rpCheckUpdate()
  assert.equal(asked, 2)
})
