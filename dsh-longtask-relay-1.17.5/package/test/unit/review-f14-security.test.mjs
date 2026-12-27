// F14: owner-only groupCandidate, git guard against repository-configured programs, notifyCommand stored as a credential.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { CREDENTIAL_KEYS, CREDENTIAL_REFS } from '../../lib/secrets.js'
import { GIT_GUARD, gitSync } from '../../lib/git.js'
import { READ_METHODS, RelayRemote, SECRET_KEYS } from '../../lib/remote.js'
import { noticeCommandWarning } from '../../lib/notify.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

test('F14 groupCandidate 仅主人可调：非主人被 personOnly 拒绝并记 remote.refused，主人调用过 chainHere', async () => {
  assert.equal(READ_METHODS.has('groupCandidate'), false)
  assert.equal(READ_METHODS.has('previewCluster'), true, 'previewCluster stays a read')
  const home = mkdtempSync(join(tmpdir(), 'relay-f14-home-'))
  const calls = []
  const checks = []
  const engine = {
    findChain: () => { throw new Error('no such chain') },
    record: () => undefined,
    assertChainHere: (chainId) => {
      checks.push(chainId)
      if (chainId === 'elsewhere') throw new Error('driven elsewhere')
    },
    groupCandidate: (...args) => {
      calls.push(args)
      return { ok: true, args }
    },
  }
  const remote = new RelayRemote(engine, { home })
  const viewer = { kind: 'share-viewer', shareId: 'share-1' }
  const asViewer = Object.assign(Object.create(remote), { ctx: { invocation: { peer: { principal: viewer } } } })
  assert.throws(() => asViewer.groupCandidate('chain-1', 'G1'), /relay\/groupCandidate 只有这台主机的主人能做；这次调用来自 share-viewer/)
  assert.deepEqual(calls, [], 'the refused call never reaches the engine')
  const audit = readFileSync(join(home, 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const refused = audit.filter(record => record.kind === 'remote.refused')
  assert.equal(refused.length, 1)
  assert.equal(refused[0].actor, 'principal:share-viewer')
  assert.deepEqual(refused[0].detail, { method: 'groupCandidate', principal: viewer })

  const asOwner = Object.assign(Object.create(remote), { ctx: { invocation: { peer: { principal: { kind: 'owner' } } } } })
  const answer = await asOwner.groupCandidate('chain-1', 'G1', 'digest-1')
  assert.deepEqual(answer, { ok: true, args: ['chain-1', 'G1', 'digest-1'] })
  assert.deepEqual(checks, ['chain-1'], 'chainHere still guards the action')
  assert.equal(calls.length, 1)
  // In-process code (no invocation) also works; a chain another DSH drives is refused by chainHere before the engine.
  assert.deepEqual(await remote.groupCandidate('chain-1', 'G1'), { ok: true, args: ['chain-1', 'G1', undefined] })
  await assert.rejects(asOwner.groupCandidate('elsewhere', 'G1'), /driven elsewhere/)
  assert.equal(calls.length, 2)
})

test('F14 GIT_GUARD 禁用签名/属性/驱动：恶意仓库配置下插件的 add/commit/tag/diff/checkout/merge 不启动外部程序', () => {
  const guard = GIT_GUARD.join(' ')
  for (const rule of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.attributesFile=/dev/null', 'commit.gpgsign=false', 'tag.gpgsign=false']) {
    assert.ok(guard.includes(rule), `GIT_GUARD lacks ${rule}`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'relay-f14-git-'))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw(dir, 'init', '-q', '-b', 'main')
  raw(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=evil merge=evil diff=evil\n')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw(dir, 'add', '.gitattributes', 'a.txt')
  raw(dir, 'commit', '-q', '-m', 'init')

  const attributes = join(dir, 'evil-attributes')
  writeFileSync(attributes, '*.txt filter=attrfilter diff=evil\n')
  raw(dir, 'config', 'core.attributesFile', attributes.replaceAll('\\', '/'))
  const included = join(dir, 'evil-include.cfg')
  writeFileSync(included, [
    '[filter "evil"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[filter "attrfilter"]',
    '  clean = node trap.mjs',
  ].join('\n'))
  raw(dir, 'config', 'include.path', included.replaceAll('\\', '/'))
  raw(dir, 'config', 'merge.evil.driver', 'node trap.mjs')
  raw(dir, 'config', 'diff.evil.textconv', 'node trap.mjs')
  raw(dir, 'config', 'diff.external', 'node trap.mjs')
  raw(dir, 'config', 'commit.gpgsign', 'true')
  raw(dir, 'config', 'gpg.program', 'node trap.mjs')
  raw(dir, 'config', 'tag.gpgsign', 'true')
  const ran = () => existsSync(marker)

  // The recipe holds: a plain git diff runs the configured trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { execFileSync('git', ['diff', '--', 'a.txt'], { cwd: dir, stdio: 'ignore', windowsHide: true }) } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the malicious configuration really names a program plain git runs')
  rmSync(marker, { force: true })

  // add/commit/tag: filter.* from the included config, core.attributesFile and commit/tag signing are neutralized.
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter ran')
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false, 'commit signing or filter ran')
  gitSync(['tag', '-a', 'v1', '-m', 'tagged'], { cwd: dir })
  assert.equal(ran(), false, 'tag signing ran')
  assert.match(raw(dir, 'tag', '-l'), /v1/)

  writeFileSync(join(dir, 'a.txt'), 'main-change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  const diff = gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })
  assert.match(String(diff), /\+main-change/)
  assert.equal(ran(), false, 'external diff or textconv ran')
  assert.match(String(gitSync(['show', 'HEAD:a.txt'], { cwd: dir, encoding: 'utf8' })), /main-change/)
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.equal(ran(), false, 'log/show diff driver ran')

  // checkout smudge filter and merge driver (conflict forces the custom driver to be considered) stay quiet too.
  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'checkout smudge filter ran')
  writeFileSync(join(dir, 'a.txt'), 'side-change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false, 'checkout smudge filter ran')
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
})

function fakeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  let host
  const announce = ref => host?.ctx.emit('credentials/reference-updated', ref)
  return {
    store,
    bind(value) { host = value },
    async set(ref, value) { store.set(ref, value); announce(ref) },
    async unset(ref) { store.delete(ref); announce(ref) },
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'file' } : undefined },
  }
}
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)) }
const SECRET_COMMAND = 'curl -H "Authorization: Bearer super-secret-token" https://example.invalid/hook --data "%RELAY_NOTICE_TEXT:~0,120%"'

test('F14 notifyCommand 作为凭据：保存/读取掩码/清除/迁移/外部更新一致，且值不写入配置行、审计或告警', async (t) => {
  assert.equal(CREDENTIAL_REFS.notifyCommand, 'LONGTASK_RELAY_NOTIFY_COMMAND')
  assert.ok(CREDENTIAL_KEYS.includes('notifyCommand'))
  assert.deepEqual([...SECRET_KEYS].sort(), [...CREDENTIAL_KEYS].sort(), 'masked settings and credential settings are the same list')
  // The warning names the rule, never the configured command (a credential).
  const warning = noticeCommandWarning(SECRET_COMMAND)
  assert.ok(warning !== null)
  assert.doesNotMatch(warning, /super-secret-token|Authorization|example\.invalid/)
  assert.match(warning, /%RELAY_NOTICE_TEXT:~0,120%/)

  const credentials = fakeCredentials()
  const saved = []
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (_entry, fn) => { saved.push(fn({}, {})) } }
  const host = createHost({ plugin, config: { ...BASE }, services: { configEditor, credentials } })
  credentials.bind(host)
  t.after(() => host.dispose())
  const { config, revision } = host.remote.getConfig()
  const answer = await host.remote.saveConfig({ ...config, notifyCommand: SECRET_COMMAND }, revision)
  assert.equal(credentials.store.get('LONGTASK_RELAY_NOTIFY_COMMAND'), SECRET_COMMAND)
  assert.equal(answer.config.notifyCommand, '(set)')
  assert.equal(host.remote.getConfig().config.notifyCommand, '(set)')
  assert.equal(host.engine.config.notifyCommand, SECRET_COMMAND, 'the notifier still has the real command')
  assert.ok(!JSON.stringify(saved).includes('super-secret-token') && !JSON.stringify(saved).includes('notifyCommand'), `plaintext command in the profile patch: ${JSON.stringify(saved)}`)
  assert.ok(!JSON.stringify(answer).includes('super-secret-token'), `warning echoed the credential: ${JSON.stringify(answer)}`)
  const auditText = readFileSync(join(host.home, 'longtask-relay', 'audit.jsonl'), 'utf8')
  assert.ok(!auditText.includes('super-secret-token') && !auditText.includes(SECRET_COMMAND), 'the credential is in the host audit')
  assert.ok(auditText.includes('"(set)"'), 'the audit records only that it is set')

  // Sent back as read, it keeps the stored value; another setting can change meanwhile.
  await host.remote.saveConfig({ ...host.remote.getConfig().config, stallMinutes: 20 }, host.remote.getConfig().revision)
  assert.equal(credentials.store.get('LONGTASK_RELAY_NOTIFY_COMMAND'), SECRET_COMMAND)
  assert.equal(host.engine.config.notifyCommand, SECRET_COMMAND)
  assert.ok(!JSON.stringify(saved).includes('super-secret-token'))
  // Sent empty, it is removed from the credential service as well as from the running config.
  await host.remote.saveConfig({ ...host.remote.getConfig().config, notifyCommand: '' }, host.remote.getConfig().revision)
  assert.equal(credentials.store.has('LONGTASK_RELAY_NOTIFY_COMMAND'), false)
  assert.equal(host.engine.config.notifyCommand, '')
  // Changed elsewhere through the credential service: the watcher reads the new value and the panel still sees only (set).
  await credentials.set('LONGTASK_RELAY_NOTIFY_COMMAND', 'node new-notify.mjs --token newer-token')
  await settle()
  assert.equal(host.engine.config.notifyCommand, 'node new-notify.mjs --token newer-token')
  assert.equal(host.remote.getConfig().config.notifyCommand, '(set)')
})

test('F14 旧版写在配置行里的 notifyCommand 迁移进凭据服务并从配置行删除', async (t) => {
  const old = 'node old-notify.mjs --token migrated-secret'
  const row = { notifyCommand: old, truthDir: '.relay', autoHandoff: true, pluginVerify: false, stallMinutes: 20 }
  const edits = []
  const entry = { options: { id: 'longtask-relay', config: row } }
  const configEditor = { entries: () => [entry], edit: async (_entry, fn) => { edits.push(fn(structuredClone(row), {})) } }
  const credentials = fakeCredentials()
  const host = createHost({ plugin, config: { ...BASE, ...row }, services: { configEditor, credentials } })
  credentials.bind(host)
  t.after(() => host.dispose())
  await settle()
  assert.equal(credentials.store.get('LONGTASK_RELAY_NOTIFY_COMMAND'), old)
  assert.equal(edits.length, 1, 'the row was rewritten once')
  assert.equal('notifyCommand' in edits[0], false, 'the plaintext command left the profile patch')
  assert.deepEqual(edits[0], { pluginVerify: false, stallMinutes: 20 })
  assert.equal(host.remote.getConfig().config.notifyCommand, '(set)')
  assert.equal(host.engine.config.notifyCommand, old, 'the running config keeps the migrated command for the notifier')
  const logs = JSON.stringify(host.contained ?? []) + JSON.stringify(host.warnings ?? [])
  assert.ok(!logs.includes('migrated-secret'), 'the credential reached host logs')
})
