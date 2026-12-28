// V04 (review of 1.15.0): approvals, seals and script reads hold up (L05, L07, L10, L11, M30, M31).
import { gitWorld, tmp } from './verify-world.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ChainStore } from '../../lib/chain-store.js'
import { SealStore } from '../../lib/seals.js'
import { ChainFingerprints } from '../../lib/fingerprints.js'
import { dshHome } from '../../lib/home.js'

const CHAIN = 'chain-11111111-2222-4333-8444-555555555555'

test('L05: a corrupt seal is not sealed again silently: the tamper record and approvals stay, the chain waits for a human', () => {
  const seals = new SealStore(tmp('relay-seals-'))
  seals.update(CHAIN, (entry) => {
    entry.approvedCommands = { 'npm test': ['F1'] }
    entry.tamper = { detectedAt: '2026-12-01T00:00:00.000Z', files: ['features.json'] }
  })
  writeFileSync(seals.file(CHAIN), '{"version":1,"chainId":"chain-1111')
  seals.cache.clear()
  const entry = seals.get(CHAIN)
  assert.ok(entry !== undefined, 'the seal is not read as missing')
  assert.deepEqual(entry.approvedCommands, { 'npm test': ['F1'] }, 'approvals are kept')
  assert.deepEqual(entry.tamper.files, ['features.json'], 'the tamper record is kept')
  assert.equal(entry.tamper.sealDamaged.restored, true)
  assert.ok(existsSync(entry.tamper.sealDamaged.kept), 'the damaged file is kept aside for a look')
  assert.ok(readdirSync(seals.dir).some(name => name.includes('.corrupt-')))
})

test('L05: a corrupt seal with no good copy still holds the chain for a human', () => {
  const seals = new SealStore(tmp('relay-seals-'))
  fs.mkdirSync(seals.dir, { recursive: true })
  writeFileSync(seals.file(CHAIN), 'not json')
  const entry = seals.get(CHAIN)
  assert.ok(entry?.tamper?.sealDamaged !== undefined, JSON.stringify(entry))
  assert.equal(entry.tamper.sealDamaged.restored, false)
})

test('L05: a corrupt fingerprint list does not lose the other chains\' entries at the next write', () => {
  const prints = new ChainFingerprints(tmp('relay-prints-'))
  prints.set('chain-a', [{ id: 'F1', title: 'one' }])
  prints.set('chain-b', [{ id: 'F2', title: 'two' }])
  writeFileSync(prints.file, '{"version":1,"chains":{"chain-a"')
  prints.set('chain-c', [{ id: 'F3', title: 'three' }])
  assert.deepEqual(Object.keys(prints.read().chains).sort(), ['chain-a', 'chain-b', 'chain-c'])
})

test('L07: a verify script another program holds (EBUSY): the chain stays in relay_status and says why', async () => {
  const world = gitWorld({
    files: { 'check.mjs': '// runs the tests\nprocess.exit(0)\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: 'node check.mjs', files: ['src'] }] },
    config: { requireCommandApproval: true },
  })
  world.approveAll()
  const real = fs.readFileSync
  const held = resolve(world.cwd, 'check.mjs')
  fs.readFileSync = (path, ...rest) => {
    if (typeof path === 'string' && resolve(path) === held) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), { code: 'EBUSY', path })
    return real(path, ...rest)
  }
  syncBuiltinESMExports()
  try {
    const status = await world.call('relay_status', {})
    const chains = status.chains ?? []
    const listed = chains.find(chain => chain.chainId === world.chainId)
    assert.ok(listed !== undefined, `the chain is listed: ${JSON.stringify(status).slice(0, 400)}`)
    assert.equal(listed.scriptsUnreadable?.[0]?.command, 'node check.mjs')
    assert.match(listed.scriptsUnreadable[0].reason, /EBUSY/)
    // Its command does not run while the seal cannot be checked, and says why.
    assert.match(world.engine.unapprovedNow(world.local.readChain(world.chainId), 'node check.mjs') ?? '', /cannot be read now/)
  } finally {
    fs.readFileSync = real
    syncBuiltinESMExports()
  }
})

test('L10: DSH_HOME with ~ resolves as the host\'s resolveDshHome does', () => {
  const before = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '~/dsh-work'
    assert.equal(dshHome(), join(homedir(), 'dsh-work'))
    process.env.DSH_HOME = '~\\dsh-work'
    assert.equal(dshHome(), join(homedir(), 'dsh-work'))
    process.env.DSH_HOME = '~'
    assert.equal(dshHome(), homedir())
    process.env.DSH_HOME = '   '
    assert.equal(dshHome(), join(homedir(), '.dsh'))
    process.env.DSH_HOME = 'rel/home'
    assert.equal(dshHome(), resolve('rel/home'))
  } finally {
    process.env.DSH_HOME = before
  }
})

test('M31: a verify command that only reads file text is capped at smoke and the result says why', async () => {
  const world = gitWorld({
    files: { 'src/a.txt': 'hello\n' },
    document: { features: [{ id: 'F1', title: 'one', verify: `node -e "process.exit(require('fs').readFileSync('src/a.txt','utf8').includes('hello')?0:1)"`, files: ['src'] }] },
  })
  world.approveAll()
  const result = await world.call('relay_checkpoint', { features: [{ id: 'F1', passes: true, evidence: 'read it' }] })
  assert.equal(world.feature('F1').passes, true, JSON.stringify(result))
  assert.equal(world.feature('F1').coverage, 'smoke')
  assert.deepEqual(result.coverageCapped, [{ id: 'F1', reason: 'text-only' }])
  assert.match(result.coverageCappedNote, /^text-only: /)
})

test('L11: the CI gap check reads every line of a multi-line run: and each part of a line', async () => {
  const { ciGaps } = await import('../../lib/verify.js')
  const cwd = tmp('relay-ci-')
  fs.mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), [
    'on: push',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - name: lint after install',
    '        run: |',
    '          npm ci',
    '          npm run lint',
    '      - name: types',
    '        run: npm ci && npm run typecheck',
    '      - name: tests',
    '        run: npm test',
    '',
  ].join('\n'))
  const gaps = ciGaps(cwd, ['npm test'])
  assert.deepEqual(gaps.map(gap => gap.step), ['lint after install', 'types'])
})

test('M30: relay_start with a relative cwd builds the chain under the session\'s folder', async () => {
  const world = gitWorld({ files: { 'apps/web/index.js': '1\n' } })
  const { registerTools } = await import('../../lib/tools.js')
  const registered = new Map()
  registerTools({ tools: { include: registry => { for (const definition of registry.getAll()) registered.set(definition.name, definition); return () => {} } } }, world.engine)
  const agent = {
    id: 'session-m30',
    session: { id: 'session-m30', header: { cwd: world.root }, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup() {}, inject() {}, steer() {},
  }
  const started = await registered.get('relay_start').execute({ objective: 'web work', cwd: 'apps/web' }, { agent })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chain = world.engine.chainIndex.entries().map(entry => world.engine.storeFor(entry.truthDir).readChain(started.chainId)).find(Boolean)
  assert.equal(fs.realpathSync(chain.cwd), fs.realpathSync(join(world.root, 'apps', 'web')))
  assert.ok(existsSync(join(world.root, 'apps', 'web', '.relay', started.chainId)), 'the truth directory is under the session\'s folder')
  assert.ok(!existsSync(join(process.cwd(), 'apps', 'web')), 'nothing is built under the host process\'s folder')
})

test('L05 (P10): a seal another program holds for a moment is not taken as damaged: nothing renamed, nothing held', () => {
  const seals = new SealStore(tmp('relay-seals-'))
  seals.update(CHAIN, (entry) => { entry.approvedCommands = { 'npm test': ['F1'] } })
  const real = fs.readFileSync
  const held = resolve(seals.file(CHAIN))
  fs.readFileSync = (path, ...rest) => {
    if (typeof path === 'string' && resolve(path) === held) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', path })
    return real(path, ...rest)
  }
  syncBuiltinESMExports()
  try {
    // Written again by another instance meanwhile (a new stamp), then held while this one reads it.
    writeFileSync(seals.file(CHAIN), `${real(seals.file(CHAIN), 'utf8')} `)
    const warm = seals.get(CHAIN)
    assert.deepEqual(warm.approvedCommands, { 'npm test': ['F1'] }, 'what was read before stands')
    seals.cache.clear()
    const cold = seals.get(CHAIN)
    assert.deepEqual(cold.approvedCommands, { 'npm test': ['F1'] }, 'the last good copy, read only')
    assert.equal(cold.tamper, null, 'the chain is not held')
    assert.ok(!readdirSync(seals.dir).some(name => name.includes('.corrupt-')), 'nothing is moved aside')
  } finally {
    fs.readFileSync = real
    syncBuiltinESMExports()
  }
})

test('L05 (P10): a damaged seal that cannot be copied aside still keeps the approvals of its last good copy and holds the chain', () => {
  const seals = new SealStore(tmp('relay-seals-'))
  seals.update(CHAIN, (entry) => { entry.approvedCommands = { 'npm test': ['F1'] } })
  writeFileSync(seals.file(CHAIN), '{"broken')
  seals.cache.clear()
  const real = fs.copyFileSync
  fs.copyFileSync = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) }
  syncBuiltinESMExports()
  try {
    const entry = seals.get(CHAIN)
    assert.deepEqual(entry.approvedCommands, { 'npm test': ['F1'] })
    assert.equal(entry.tamper?.sealDamaged?.restored, true)
    assert.equal(entry.tamper.sealDamaged.kept, null)
  } finally {
    fs.copyFileSync = real
    syncBuiltinESMExports()
  }
})

test('L05 (P11): a damaged seal is audited as tampering once, and the tamper detail says where the bad file is', async () => {
  const world = gitWorld({ document: { features: [{ id: 'F1', title: 'one', verify: 'node -e "process.exit(0)"', files: ['src'] }] } })
  world.approveAll()
  const seals = world.engine.seals
  writeFileSync(seals.file(world.chainId), 'garbage')
  seals.cache.clear()
  world.local.readChain(world.chainId)
  world.local.readChain(world.chainId)
  const told = world.audit('truth.tampered')
  assert.equal(told.length, 1, JSON.stringify(told))
  assert.deepEqual(told[0].detail.files, ['seal'])
  assert.ok(told[0].detail.sealDamaged?.kept, JSON.stringify(told[0].detail))
  const detail = world.engine.guard.tamperDetail(world.chainId, world.local)
  assert.equal(detail.sealDamaged.restored, true)
  assert.ok(existsSync(detail.sealDamaged.kept))
  assert.throws(() => world.engine.guard.assertWritable(world.chainId), /seal of .* could not be read/)
})

test('P61: an inline read-only check whose text holds a URL is still text-only; real network calls are not', async () => {
  const { textOnlyCommand } = await import('../../lib/verify.js')
  assert.equal(textOnlyCommand(`node -e "const t=require('fs').readFileSync('README.md','utf8');process.exit(t.includes('https://example.com/docs')?0:1)"`), true, 'a URL in the text does not make it run anything')
  assert.equal(textOnlyCommand(`node -e "const t=require('fs').readFileSync('a.txt','utf8');require('https').get('https://x')"`), false, 'require https')
  assert.equal(textOnlyCommand(`node -e "const t=require('fs').readFileSync('a.txt','utf8');http.get(t)"`), false, 'http.get')
  assert.equal(textOnlyCommand(`node -e "const t=require('fs').readFileSync('a.txt','utf8');net.connect(80)"`), false, 'net.connect')
})

test('Y02: temporary files a killed write left are removed by the next process, one a live process may be writing stays', () => {
  const root = tmp('relay-y02-')
  const store = new ChainStore(join(root, '.relay'))
  const id = 'chain-00000000-0000-4000-8000-000000000002'
  const dir = store.paths(id).dir
  mkdirSync(dir, { recursive: true })
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  const now = Date.now()
  const dead = `relay.json.tmp-${gone}-${now}`
  const old = `features.json.tmp-${process.pid}-${now - 3600_000}`
  const live = `relay.json.tmp-${process.pid}-${now}`
  for (const name of [dead, old, live, 'notes.tmp-1']) writeFileSync(join(dir, name), 'x')
  store.ensureGitignore(id)
  assert.deepEqual(readdirSync(dir).sort(), ['.gitignore', live, 'notes.tmp-1'].sort())
  assert.ok(readFileSync(join(dir, '.gitignore'), 'utf8').split('\n').includes('*.tmp-*'))
})
