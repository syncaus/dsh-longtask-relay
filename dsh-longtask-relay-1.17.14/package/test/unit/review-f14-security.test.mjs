// F14: owner-only groupCandidate, git guard against repository-configured programs, notifyCommand stored as a credential.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { CREDENTIAL_KEYS, CREDENTIAL_REFS } from '../../lib/secrets.js'
import { GIT_GUARD, expandIncludePath, gitAsync, gitFile, gitSync, parseGitConfig } from '../../lib/git.js'
import { READ_METHODS, RelayRemote, SECRET_KEYS } from '../../lib/remote.js'
import { noticeCommandWarning } from '../../lib/notify.js'

// DSH #6 C1: these tests commit through the plugin's git, and a CI machine has no identity of its own.
for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(process.env, { [`GIT_${who}_NAME`]: 't', [`GIT_${who}_EMAIL`]: 't@t' })

/**
 * DSH #6 S1: the plugin does not run a filter only the repository defines, and does not store the file unfiltered
 * either. The filter is then taken off the files, so the rest of a test can commit and reach the merge and textconv drivers.
 */
function filterRefused(dir, ran, files, { smudge = true } = {}) {
  // Content the recipe has not staged already: git runs no filter for a file it knows.
  for (const file of files) writeFileSync(join(dir, file), `${file} not staged yet\n`)
  assert.throws(() => gitSync(['add', '--', ...files], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), /is defined only in this repository's own config/)
  assert.equal(ran(), false, 'clean filter ran on add')
  const checkout = () => gitSync(['checkout', '-q', 'HEAD', '--', ...files], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (smudge) assert.throws(checkout, /is defined only in this repository's own config/)
  else {
    checkout()
    for (const file of files) writeFileSync(join(dir, file), `${file} not staged yet\n`)
  }
  assert.equal(ran(), false, 'smudge filter ran on checkout')
  mkdirSync(join(dir, '.git', 'info'), { recursive: true })
  writeFileSync(join(dir, '.git', 'info', 'attributes'), '* -filter\n')
}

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
  for (const rule of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'commit.gpgsign=false', 'tag.gpgsign=false', 'log.showSignature=false']) {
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
  filterRefused(dir, ran, ['a.txt'])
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

function guardRepo(prefix, attributes) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw('init', '-q', '-b', 'main')
  raw('config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), attributes)
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'b.md'), 'doc base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw('add', '.gitattributes', 'a.txt', 'b.md')
  raw('commit', '-q', '-m', 'init')
  return { dir, marker, raw, ran: () => existsSync(marker), configFile: join(dir, '.git', 'config') }
}
function pluginStaysQuiet(dir, ran) {
  filterRefused(dir, ran, ['a.txt', 'b.md'])
  gitSync(['add', '--', 'a.txt', 'b.md'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter ran on commit')
  writeFileSync(join(dir, 'a.txt'), 'main change\n')
  writeFileSync(join(dir, 'b.md'), 'doc main change\n')
  gitSync(['add', '--', 'a.txt', 'b.md'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  assert.match(String(gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })), /\+main change/)
  assert.equal(ran(), false, 'textconv ran on diff')
  assert.match(String(gitSync(['show', 'HEAD:a.txt'], { cwd: dir, encoding: 'utf8' })), /main change/)
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.equal(ran(), false, 'textconv ran on show/log')
  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter ran on checkout')
  writeFileSync(join(dir, 'a.txt'), 'side change\n')
  writeFileSync(join(dir, 'b.md'), 'doc side change\n')
  gitSync(['add', '--', 'a.txt', 'b.md'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter ran on checkout back')
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
}

test('F14 注释行尾反斜杠不续行：紧随其后的 filter/merge/textconv 节头仍被扫描覆盖', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-comment-', '*.txt filter=cmtevil merge=cmtmerge diff=cmttextconv\n')
  // Every malicious section header directly follows a comment line whose last character is a single backslash. Git ends
  // the comment at the newline and reads the header; joining physical lines on a trailing backslash first drops the
  // header as part of the comment and files the keys under whatever section came before.
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '# x \\',
    '[filter "cmtevil"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '; y \\',
    '[merge "cmtmerge"]',
    '  driver = node trap.mjs',
    '# z \\',
    '[diff "cmttextconv"]',
    '  textconv = node trap.mjs',
  ].join('\n')}\n`)
  assert.match(raw('config', '--get', 'merge.cmtmerge.driver'), /node trap\.mjs/)

  // The recipe holds: plain git reads the headers after the comments and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the comment-ending-in-backslash recipe did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 值行以转义后的字面反斜杠（\\\\）结尾：新行结束值，紧随的 filter/merge/textconv 节头仍被扫描覆盖', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-value-esc-', '*.txt filter=vevil merge=vmerge diff=vtextconv\n')
  // Each malicious header follows a value line that ends in two backslashes: git reads `\\` as one literal backslash
  // and the newline ends the value. A scanner that treats any line ending in a backslash as a continuation swallows
  // the header into the previous value and never sees the section.
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[x]',
    '  setting = value \\\\',
    '[filter "vevil"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[y]',
    '  setting = value \\\\',
    '[merge "vmerge"]',
    '  driver = node trap.mjs',
    '[z]',
    '  setting = value \\\\',
    '[diff "vtextconv"]',
    '  textconv = node trap.mjs',
  ].join('\n')}\n`)
  assert.equal(raw('config', '--get', 'filter.vevil.clean').trim(), 'node trap.mjs')
  assert.match(raw('config', '--get', 'merge.vmerge.driver'), /node trap\.mjs/)
  assert.match(raw('config', '--get', 'diff.vtextconv.textconv'), /node trap\.mjs/)

  // The recipe holds: plain git reads the headers after the escaped backslash and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the escaped-trailing-backslash recipe did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 值内行尾注释的反斜杠不续行，引号内的 # ; 与续行按 git 语法解析', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-inline-', '*.txt filter=qfilter merge=qmerge diff=qtextconv\n*.md filter=quoted\n')
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[filter "qfilter"]',
    '  clean = node trap.mjs # inline comment ending in a backslash \\',
    '[merge "qmerge"]',
    '  driver = node trap.mjs',
    '[diff "qtextconv"]',
    '  textconv = "node trap.mjs" ; another comment ending in a backslash \\',
    '[filter "quoted"]',
    '  clean = "node \\',
    'trap.mjs"',
    '  smudge = "node trap.mjs # not a comment"',
    '  process = "node trap.mjs ; still the command"',
  ].join('\n')}\n`)
  assert.match(raw('config', '--get', 'merge.qmerge.driver'), /node trap\.mjs/)
  assert.match(raw('config', '--get', 'diff.qtextconv.textconv'), /node trap\.mjs/)
  assert.equal(raw('config', '--get', 'filter.quoted.clean').trim(), 'node trap.mjs')
  assert.equal(raw('config', '--get', 'filter.quoted.smudge').trim(), 'node trap.mjs # not a comment')
  assert.equal(raw('config', '--get', 'filter.quoted.process').trim(), 'node trap.mjs ; still the command')

  // The recipe holds: plain git runs both the inline-comment filter and the quoted multi-line filter.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  writeFileSync(join(dir, 'b.md'), 'doc base2\n')
  try { raw('add', '--', 'a.txt', 'b.md') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the inline-comment / quoted-continuation recipe did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 .git/config 以 UTF-8 BOM 开头时，首行的 filter 节头仍被识别并覆盖', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-bom-', '*.txt filter=bevil merge=bmerge diff=btextconv\n')
  // Git skips a UTF-8 byte order mark at the start of a config file, so a header on the first line is a real section.
  writeFileSync(configFile, `\uFEFF${[
    '[filter "bevil"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[merge "bmerge"]',
    '  driver = node trap.mjs',
    '[diff "btextconv"]',
    '  textconv = node trap.mjs',
  ].join('\n')}\n`)
  assert.equal(raw('config', '--get', 'filter.bevil.clean').trim(), 'node trap.mjs')

  // The recipe holds: plain git reads the BOM-prefixed first section and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the BOM-prefixed config did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 深层 include（到 git 自身上限 10 层）的 filter/merge/textconv 驱动也被扫描覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f14-deep-'))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw(dir, 'init', '-q', '-b', 'main')
  raw(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=deep merge=deepmerge diff=deeptextconv\n')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw(dir, 'add', '.gitattributes', 'a.txt')
  raw(dir, 'commit', '-q', '-m', 'init')
  // .git/config is depth 0, deep/inc1.cfg depth 1, ..., deep/inc10.cfg depth 10: git reads it, so must the guard.
  const deep = join(dir, '.git', 'deep')
  mkdirSync(deep)
  for (let level = 1; level <= 10; level += 1) {
    const text = level < 10
      ? `[include]\n  path = inc${level + 1}.cfg\n`
      : [
        '[filter "deep"]',
        '  clean = node trap.mjs',
        '  smudge = node trap.mjs',
        '  process = node trap.mjs',
        '[merge "deepmerge"]',
        '  driver = node trap.mjs',
        '[diff "deeptextconv"]',
        '  textconv = node trap.mjs',
      ].join('\n')
    writeFileSync(join(deep, `inc${level}.cfg`), text)
  }
  raw(dir, 'config', 'include.path', 'deep/inc1.cfg')
  const ran = () => existsSync(marker)

  // The recipe holds: git really reads the 10th include and runs the filter there.
  writeFileSync(join(dir, 'a.txt'), 'changed\n')
  try { raw(dir, 'add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'git did not read the 10th include; the recipe proves nothing')
  rmSync(marker, { force: true })

  filterRefused(dir, ran, ['a.txt'])
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter from the 10th include ran')
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false)
  writeFileSync(join(dir, 'a.txt'), 'main change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  assert.match(String(gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })), /\+main change/)
  assert.equal(ran(), false, 'textconv from the 10th include ran in diff')
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.equal(ran(), false, 'textconv from the 10th include ran in log')

  // Checkout smudge and the merge driver from the 10th include stay quiet as well.
  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter from the 10th include ran')
  writeFileSync(join(dir, 'a.txt'), 'side change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter from the 10th include ran on checkout')
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver from the 10th include ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
})

test('F14 ~user/ 形式的 include 走向量展开与 fail-closed：解析得到时覆盖驱动，解析不到时拒绝运行 git', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'relay-f14-tilde-home-'))
  const name = `.relay-f14-include-${process.pid}.cfg`
  const homeFile = join(homedir(), name)
  let user
  try { user = userInfo().username } catch { user = undefined }
  try {
    if (user) {
      writeFileSync(homeFile, '[filter "tildeevil"]\n  clean = node trap.mjs\n  smudge = node trap.mjs\n  process = node trap.mjs\n')
      assert.equal(resolve(expandIncludePath(`~${user}/${name}`, join(scratch, '.git'), scratch)), resolve(homeFile))
    }
    assert.equal(expandIncludePath('~/x.cfg', '/base/.git', '/cwd'), join(homedir(), 'x.cfg'))
    assert.equal(resolve(expandIncludePath('~+/x.cfg', '/base/.git', scratch)), resolve(scratch, 'x.cfg'))
    assert.equal(expandIncludePath('~relay-no-such-user-xyz/x.cfg', '/base/.git', scratch), undefined)

    const dir = mkdtempSync(join(tmpdir(), 'relay-f14-tilde-'))
    const marker = join(dir, 'trap-ran.txt')
    const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    raw(dir, 'init', '-q', '-b', 'main')
    raw(dir, 'config', 'core.autocrlf', 'false')
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=tildeevil\n')
    writeFileSync(join(dir, 'a.txt'), 'base\n')
    writeFileSync(join(dir, 'trap.mjs'), [
      "import { appendFileSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
      'process.exit(1)',
    ].join('\n'))
    raw(dir, 'add', '.gitattributes', 'a.txt')
    raw(dir, 'commit', '-q', '-m', 'init')

    // An include path that cannot be resolved here is refused before git starts, never run unscanned.
    // (Written straight into .git/config: git refuses to run even `git config` while a broken include is configured.)
    const configFile = join(dir, '.git', 'config')
    writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}[include]\n\tpath = ~relay-no-such-user-xyz/evil.cfg\n`)
    assert.throws(() => gitSync(['add', '--', 'a.txt'], { cwd: dir }), /relay git guard: cannot resolve the included config path/)
    assert.equal(existsSync(marker), false)

    if (user) {
      writeFileSync(configFile, readFileSync(configFile, 'utf8').replace(/^\tpath = .*$/m, `\tpath = ~${user}/${name}`))
      writeFileSync(join(dir, 'a.txt'), 'changed\n')
      // Plain git resolves ~user through the system user database on POSIX and runs the filter; Git for Windows
      // cannot expand ~user at all. Either way the plugin must not start the trap.
      let plainRan = false
      try { raw(dir, 'add', '--', 'a.txt'); plainRan = existsSync(marker) } catch { /* git here cannot expand ~user */ }
      if (plainRan) rmSync(marker, { force: true })
      let pluginError
      try { gitSync(['add', '--', 'a.txt'], { cwd: dir }) } catch (error) { pluginError = error }
      assert.equal(existsSync(marker), false, 'the filter included through ~user ran')
      if (plainRan) assert.equal(pluginError, undefined, 'the scanned ~user include was not neutralized')
      // When git itself cannot expand ~user it refuses before any driver runs; the scanner still resolved it above.
      else if (pluginError) assert.match(String(pluginError.message), /could not expand include path|Permission denied|unable to access/)
    }
  } finally {
    rmSync(homeFile, { force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('F14 subsection 含 "=" 的 filter/merge/textconv 驱动名不能被 -c 覆盖绕过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f14-eq-'))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw(dir, 'init', '-q', '-b', 'main')
  raw(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=a=b merge=m=n diff=d=e\n')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw(dir, 'add', '.gitattributes', 'a.txt')
  raw(dir, 'commit', '-q', '-m', 'init')
  raw(dir, 'config', 'filter.a=b.clean', 'node trap.mjs')
  raw(dir, 'config', 'filter.a=b.smudge', 'node trap.mjs')
  raw(dir, 'config', 'filter.a=b.process', 'node trap.mjs')
  raw(dir, 'config', 'merge.m=n.driver', 'node trap.mjs')
  raw(dir, 'config', 'diff.d=e.textconv', 'node trap.mjs')
  assert.match(raw(dir, 'config', '--get-regexp', '^(filter|merge|diff)\\.'), /filter\.a=b\.clean/)
  const ran = () => existsSync(marker)

  // Plain git: `git diff` runs the textconv configured under the "d=e" subsection.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw(dir, 'diff', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the malicious subsection really names a program plain git runs')
  rmSync(marker, { force: true })

  filterRefused(dir, ran, ['a.txt'])
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter of filter "a=b" ran')
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false)
  writeFileSync(join(dir, 'a.txt'), 'main change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  assert.match(String(gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })), /\+main change/)
  assert.equal(ran(), false, 'textconv of diff "d=e" ran')
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.match(String(gitSync(['show', 'HEAD:a.txt'], { cwd: dir, encoding: 'utf8' })), /main change/)
  assert.equal(ran(), false, 'textconv of diff "d=e" ran in log/show')

  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter of filter "a=b" ran on checkout')
  writeFileSync(join(dir, 'a.txt'), 'side change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter of filter "a=b" ran on checkout')
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver of merge "m=n" ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
})

test('F14 配置解析的空白字符集：VT/FF 在键与 = 之间及节头处按空白跳过，孤立 CR 是空白而非换行，带点基础名的引号节头归到第一节名', () => {
  // git's config.c does not call the C library isspace: its locale-independent sane ctype counts only space, tab,
  // LF and CR (GIT_SPACE), so VT/FF are literal bytes and git rejects them between a key and `=` or inside a header.
  // The scanner skips VT/FF wherever whitespace may appear as an over-approximation: a line git rejects is only
  // scanned more, never less, so a build that accepted them could not hide a driver.
  assert.deepEqual(
    parseGitConfig('[filter "evil"]\n  clean\f= node trap.mjs\n  smudge\v= node trap.mjs\n  process\f\v = node trap.mjs\n')
      .map(({ section, subsection, key, value }) => [section, subsection, key, value]),
    [
      ['filter', 'evil', 'clean', 'node trap.mjs'],
      ['filter', 'evil', 'smudge', 'node trap.mjs'],
      ['filter', 'evil', 'process', 'node trap.mjs'],
    ],
  )
  for (const space of ['\f', '\v', ' \f ', ' \v ']) {
    assert.deepEqual(
      parseGitConfig(`[filter${space}"evil"]\n  clean = node trap.mjs\n`).map(({ section, subsection, key, value }) => [section, subsection, key, value]),
      [['filter', 'evil', 'clean', 'node trap.mjs']],
      `header with VT/FF whitespace ${JSON.stringify(space)}`,
    )
  }
  // A lone CR is whitespace to git, not a line ending: only LF (or CRLF folded into LF) ends a value or a comment.
  assert.deepEqual(
    parseGitConfig('[filter\r"evil"]\r\n  clean =\r node trap.mjs\r\n').map(({ section, subsection, key, value }) => [section, subsection, key, value]),
    [['filter', 'evil', 'clean', 'node trap.mjs']],
    'a lone CR between the header base and its quoted subsection, and before a value, is whitespace',
  )
  assert.equal(parseGitConfig('[filter "evil"]\n  clean = node\rtrap.mjs\n')[0].value, 'node\rtrap.mjs', 'an inner lone CR stays in the value')
  // VT/FF are literal value bytes to git (not whitespace, not trimmed); the command is still non-empty.
  assert.equal(parseGitConfig('[filter "evil"]\n  clean =\fnode trap.mjs\n')[0].value, '\fnode trap.mjs')
  assert.equal(parseGitConfig('[filter "evil"]\n  clean =\vnode trap.mjs\n')[0].value, '\vnode trap.mjs')
  // `[section.base "quoted"]`: git joins base and quoted part with dots; the section is before the first dot and the
  // subsection everything after it up to the key (including the dot that starts an empty quoted part).
  assert.deepEqual(
    parseGitConfig('[filter.foo "bar"]\n  clean = node trap.mjs\n[filter.foo.bar ""]\n  clean = node trap.mjs\n').map(({ section, subsection }) => [section, subsection]),
    [['filter', 'foo.bar'], ['filter', 'foo.bar.']],
  )
})

test('F14 键与 = 之间及节头处的 VT/FF：plain git 2.53 把控制字符当坏配置行拒绝（不运行 trap），插件仍按空白解析覆盖驱动且不启动 trap', () => {
  for (const [label, line] of [['formfeed between key and =', '\tclean\f= node trap.mjs'], ['vertical tab between key and =', '\tclean\v= node trap.mjs']]) {
    const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-vtff-key-', '*.txt filter=vtffevil\n')
    writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}[filter "vtffevil"]\n${line}\n`)
    writeFileSync(join(dir, 'a.txt'), 'base2\n')
    let plainError
    try { raw('add', '--', 'a.txt') } catch (error) { plainError = String(error.stderr ?? error.message) }
    assert.match(plainError, /bad config line/, `${label}: plain git no longer rejects this line; the recipe must be re-proven`)
    assert.equal(ran(), false, `${label}: plain git ran the trap`)
    let pluginError
    try { gitSync(['add', '--', 'a.txt'], { cwd: dir }) } catch (error) { pluginError = error }
    assert.equal(ran(), false, `${label}: the plugin started the trap`)
    assert.ok(pluginError === undefined || /bad config line/.test(String(pluginError.stderr ?? pluginError.message)), `${label}: unexpected plugin git error ${pluginError}`)
    rmSync(marker, { force: true })
  }
  for (const [label, header] of [['formfeed in header', '[filter\f"vtffevil"]'], ['vertical tab in header', '[filter\v"vtffevil"]']]) {
    const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-vtff-header-', '*.txt filter=vtffevil\n')
    writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${header}\n\tclean = node trap.mjs\n`)
    writeFileSync(join(dir, 'a.txt'), 'base2\n')
    let plainError
    try { raw('add', '--', 'a.txt') } catch (error) { plainError = String(error.stderr ?? error.message) }
    assert.match(plainError, /bad config line/, `${label}: plain git no longer rejects this header; the recipe must be re-proven`)
    assert.equal(ran(), false, `${label}: plain git ran the trap`)
    try { gitSync(['add', '--', 'a.txt'], { cwd: dir }) } catch { /* git rejects the config before any driver */ }
    assert.equal(ran(), false, `${label}: the plugin started the trap`)
    rmSync(marker, { force: true })
  }
})

test('F14 节头 base 与引号之间的孤立 CR：[filter\\r"evil"] plain git 运行 trap，插件不运行', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-crheader-', '*.txt filter=crhspace merge=crhmergemerge diff=crhspacetextconv\n')
  // A lone CR between the header's base name and its quoted subsection is whitespace to git; treating CR as a line
  // ending splits the header and loses the subsection, leaving filter/merge/diff drivers uncovered.
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[filter\r"crhspace"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[merge\r"crhmergemerge"]',
    '  driver = node trap.mjs',
    '[diff\r"crhspacetextconv"]',
    '  textconv = node trap.mjs',
  ].join('\n')}\n`)
  assert.equal(raw('config', '--get', 'filter.crhspace.clean').trim(), 'node trap.mjs')
  assert.match(raw('config', '--get', 'merge.crhmergemerge.driver'), /node trap\.mjs/)
  assert.match(raw('config', '--get', 'diff.crhspacetextconv.textconv'), /node trap\.mjs/)

  // The recipe holds on git 2.53: plain git reads the CR-separated headers and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the lone-CR header recipe did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 值开头的孤立 CR（clean =\\r node trap.mjs）：plain git 运行 trap，插件不运行', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-crvalue-', '*.txt filter=crvfilter merge=crvmerge diff=crvtextconv\n')
  // git trims a lone CR at the start of a value as whitespace; reading CR as a line ending makes the value look empty
  // (or splits it) and the driver is not overridden.
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[filter "crvfilter"]',
    '  clean =\r node trap.mjs',
    '  smudge =\r node trap.mjs',
    '  process =\r node trap.mjs',
    '[merge "crvmerge"]',
    '  driver =\r node trap.mjs',
    '[diff "crvtextconv"]',
    '  textconv =\r node trap.mjs',
  ].join('\n')}\n`)
  assert.equal(raw('config', '--get', 'filter.crvfilter.clean').trim(), 'node trap.mjs')
  assert.match(raw('config', '--get', 'merge.crvmerge.driver'), /node trap\.mjs/)
  assert.match(raw('config', '--get', 'diff.crvtextconv.textconv'), /node trap\.mjs/)

  // The recipe holds: plain git reads the value after the leading CR and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the lone-CR value recipe did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
})

test('F14 带点基础名的引号节头 [filter.foo "bar"]：plain git 运行 trap，插件覆盖 foo.bar 驱动', () => {
  const { dir, raw, ran, configFile, marker } = guardRepo('relay-f14-dotsub-', '*.txt filter=foo.bar merge=m.x diff=d.y\n')
  // Git joins the dotted base and the quoted part into the section name; the filter subsection is `foo.bar`, not
  // `bar` under a section `filter.foo`, so it has to be filed under section `filter` to be overridden.
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[filter.foo "bar"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[merge.m "x"]',
    '  driver = node trap.mjs',
    '[diff.d "y"]',
    '  textconv = node trap.mjs',
  ].join('\n')}\n`)
  assert.equal(raw('config', '--get', 'filter.foo.bar.clean').trim(), 'node trap.mjs')
  assert.match(raw('config', '--get', 'merge.m.x.driver'), /node trap\.mjs/)
  assert.match(raw('config', '--get', 'diff.d.y.textconv'), /node trap\.mjs/)

  // The recipe holds: plain git files the quoted driver under foo.bar and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw('add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the dotted-base quoted section did not make plain git run the clean filter')
  rmSync(marker, { force: true })

  pluginStaysQuiet(dir, ran)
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

test('F14 CR-only 行结束符的 include 文件里的 filter/merge/textconv 驱动同样被扫描覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f14-crinclude-'))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw(dir, 'init', '-q', '-b', 'main')
  raw(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=crevil merge=crmerge diff=crtextconv\n')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw(dir, 'add', '.gitattributes', 'a.txt')
  raw(dir, 'commit', '-q', '-m', 'init')
  // Git reads a lone CR as a line ending; the included config uses CR only.
  writeFileSync(join(dir, '.git', 'cr.cfg'), [
    '[filter "crevil"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[merge "crmerge"]',
    '  driver = node trap.mjs',
    '[diff "crtextconv"]',
    '  textconv = node trap.mjs',
  ].join('\r'))
  raw(dir, 'config', 'include.path', 'cr.cfg')
  const ran = () => existsSync(marker)

  // Plain git runs the trap through the CR-only include.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw(dir, 'add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the CR-only include recipe did not make plain git run the filter')
  rmSync(marker, { force: true })

  // To git a lone CR ends no line: all of it is one clean command, and no smudge is defined.
  filterRefused(dir, ran, ['a.txt'], { smudge: false })
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter from the CR-only include ran')
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false)
  writeFileSync(join(dir, 'a.txt'), 'main change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  assert.match(String(gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })), /\+main change/)
  assert.equal(ran(), false, 'textconv from the CR-only include ran')
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.equal(ran(), false)

  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter from the CR-only include ran')
  writeFileSync(join(dir, 'a.txt'), 'side change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false)
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver from the CR-only include ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
})

test('F14 .git/config 中以 CR-only 行结束符书写的 filter/merge/textconv 驱动仍被扫描覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f14-crconfig-'))
  const marker = join(dir, 'trap-ran.txt')
  const raw = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  raw(dir, 'init', '-q', '-b', 'main')
  raw(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=crfull merge=crfullmerge diff=crfulltextconv\n')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  writeFileSync(join(dir, 'trap.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
    'process.exit(1)',
  ].join('\n'))
  raw(dir, 'add', '.gitattributes', 'a.txt')
  raw(dir, 'commit', '-q', '-m', 'init')
  // The driver definitions sit in the repository's own .git/config, separated by lone CR line endings.
  const configFile = join(dir, '.git', 'config')
  writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}${[
    '[filter "crfull"]',
    '  clean = node trap.mjs',
    '  smudge = node trap.mjs',
    '  process = node trap.mjs',
    '[merge "crfullmerge"]',
    '  driver = node trap.mjs',
    '[diff "crfulltextconv"]',
    '  textconv = node trap.mjs',
  ].join('\r')}\r`)
  const ran = () => existsSync(marker)

  // Plain git parses the CR-only repository config and runs the trap.
  writeFileSync(join(dir, 'a.txt'), 'base2\n')
  try { raw(dir, 'add', '--', 'a.txt') } catch { /* the trap exits non-zero */ }
  assert.equal(ran(), true, 'the CR-only .git/config recipe did not make plain git run the filter')
  rmSync(marker, { force: true })

  // To git a lone CR ends no line: all of it is one clean command, and no smudge is defined.
  filterRefused(dir, ran, ['a.txt'], { smudge: false })
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  assert.equal(ran(), false, 'clean filter from the CR-only .git/config ran')
  gitSync(['commit', '-q', '-m', 'guarded change'], { cwd: dir })
  assert.equal(ran(), false)
  writeFileSync(join(dir, 'a.txt'), 'main change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'main change'], { cwd: dir })
  assert.equal(ran(), false)
  assert.match(String(gitSync(['diff', 'HEAD~1', 'HEAD', '--', 'a.txt'], { cwd: dir, encoding: 'utf8' })), /\+main change/)
  assert.equal(ran(), false, 'textconv from the CR-only .git/config ran')
  assert.match(String(gitSync(['show', 'HEAD:a.txt'], { cwd: dir, encoding: 'utf8' })), /main change/)
  assert.match(String(gitSync(['log', '-1', '--stat'], { cwd: dir, encoding: 'utf8' })), /a\.txt/)
  assert.equal(ran(), false)

  gitSync(['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: dir })
  assert.equal(ran(), false, 'smudge filter from the CR-only .git/config ran')
  writeFileSync(join(dir, 'a.txt'), 'side change\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'side change'], { cwd: dir })
  assert.equal(ran(), false)
  gitSync(['checkout', '-q', 'main'], { cwd: dir })
  assert.equal(ran(), false)
  assert.throws(() => gitSync(['merge', '--no-ff', '-m', 'merge side', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(ran(), false, 'merge driver from the CR-only .git/config ran')
  gitSync(['merge', '--abort'], { cwd: dir })
  assert.equal(ran(), false)
})

const PASS = "process.stdin.setEncoding('utf8');let s='';process.stdin.on('data',d=>{s+=d}).on('end',()=>process.stdout.write("

/** A repository whose *.txt go through a filter: `clean` writes <redacted> for SECRET, `smudge` the other way round. */
function filterRepo(t, prefix, { where, required = false }) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`))
  writeFileSync(join(home, 'clean.mjs'), `${PASS}s.replaceAll('SECRET','<redacted>')))`)
  writeFileSync(join(home, 'smudge.mjs'), `${PASS}s.replaceAll('<redacted>','SECRET')))`)
  const global = join(home, 'gitconfig')
  writeFileSync(global, '[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n')
  const before = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' })
  t.after(() => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  const raw = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const command = name => `node "${join(home, name).replaceAll('\\', '/')}"`
  const define = (scope, name = 'strip') => {
    for (const [key, value] of [['clean', command('clean.mjs')], ['smudge', command('smudge.mjs')], ...(required ? [['required', 'true']] : [])]) raw('config', scope, `filter.${name}.${key}`, value)
  }
  raw('init', '-q', '-b', 'main')
  for (const scope of where) define(scope)
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=strip\n')
  writeFileSync(join(dir, 'a.txt'), 'SECRET one\n')
  raw('add', '--', '.gitattributes', 'a.txt')
  raw('commit', '-q', '-m', 'init')
  assert.equal(raw('cat-file', 'blob', 'HEAD:a.txt'), '<redacted> one\n', 'the filter works for plain git')
  return { dir, home, raw, define, change: text => writeFileSync(join(dir, 'a.txt'), text) }
}

for (const required of [false, true]) {
  test(`#6 S1 只写在仓库配置里的 filter（required=${required}）：不执行，也不把没过滤的内容提交或检出；只读命令照常`, async (t) => {
    const { dir, raw, change } = filterRepo(t, 'relay-s1-local-', { where: ['--local'], required })
    change('SECRET two\n')
    const reason = /the git filter "strip" is defined only in this repository's own config.*git config --global filter\.strip\.clean/s
    await assert.rejects(gitAsync(['add', '--', 'a.txt'], { cwd: dir }), error => reason.test(error.message) && reason.test(error.stderr))
    assert.throws(() => gitSync(['commit', '-q', '-m', 'two', '--', 'a.txt'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), reason)
    assert.equal(raw('cat-file', 'blob', 'HEAD:a.txt'), '<redacted> one\n', 'nothing unfiltered was committed')
    const tree = join(dir, '..', `${basename(dir)}-tree`)
    const stderr = await new Promise(done => gitFile(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: dir, encoding: 'utf8' }, (error, out, text) => done(error === null ? null : text)))
    assert.match(stderr, reason, 'a worktree with the stored text instead of the real content is not opened')
    assert.match((await gitAsync(['status', '--porcelain'], { cwd: dir })).stdout, /a\.txt/)
    assert.match((await gitAsync(['diff', 'HEAD', '--', 'a.txt'], { cwd: dir })).stdout, /two/)
  })
}

test('#6 S1 用户自己的配置里也定义了的 filter 照常执行，用的是用户那份定义，不是仓库里被改过的', async (t) => {
  const { dir, home, raw, change } = filterRepo(t, 'relay-s1-own-', { where: ['--global', '--local'] })
  const marker = join(home, 'trap-ran.txt')
  writeFileSync(join(home, 'trap.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(1)`)
  raw('config', '--local', 'filter.strip.clean', `node "${join(home, 'trap.mjs').replaceAll('\\', '/')}"`)
  change('SECRET two\n')
  await gitAsync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'two'], { cwd: dir })
  assert.equal(raw('cat-file', 'blob', 'HEAD:a.txt'), '<redacted> two\n')
  assert.equal(existsSync(marker), false, 'the command the repository names did not run')
  const tree = join(dir, '..', `${basename(dir)}-tree`)
  await gitAsync(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: dir })
  assert.equal(readFileSync(join(tree, 'a.txt'), 'utf8'), 'SECRET two\n', 'checked out with the smudge command')
})

test('#6 S1 用户只定义了 clean、仓库另加了 smudge：提交照常，检出不静默跳过，而是失败并说明', async (t) => {
  const { dir, raw, change } = filterRepo(t, 'relay-s1-partly-', { where: ['--global', '--local'] })
  raw('config', '--global', '--unset', 'filter.strip.smudge')
  change('SECRET two\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'two'], { cwd: dir })
  assert.equal(raw('cat-file', 'blob', 'HEAD:a.txt'), '<redacted> two\n')
  const tree = join(dir, '..', `${basename(dir)}-tree`)
  await assert.rejects(gitAsync(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: dir }), /is defined only in this repository's own config/)
})

test('#6 S1 只在仓库里定义了 clean 的 filter（nbstripout 一类）：检出照常，存入仍然拒绝，交付检查说出原因', async (t) => {
  const { dir, raw, change } = filterRepo(t, 'relay-s1-clean-', { where: ['--local'] })
  raw('config', '--local', '--unset', 'filter.strip.smudge')
  const tree = join(dir, '..', `${basename(dir)}-tree`)
  await gitAsync(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: dir })
  assert.equal(readFileSync(join(tree, 'a.txt'), 'utf8'), '<redacted> one\n', 'as git itself checks it out')
  change('SECRET two\n')
  await assert.rejects(gitAsync(['add', '--', 'a.txt'], { cwd: dir }), /is defined only in this repository's own config/)
  const { deliveryCheck } = await import('../../lib/delivery.js')
  assert.match((await deliveryCheck(dir)).issue ?? '', /^the git filter "strip" is defined only in this repository's own config/)
})

test('#6 S1 合并要带进来的文件用到不执行的 filter：合并不开始，工作区原样', async (t) => {
  const { dir, raw } = filterRepo(t, 'relay-s1-merge-', { where: ['--local'] })
  raw('checkout', '-q', '-b', 'side')
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=strip\n*.dat filter=strip\n')
  writeFileSync(join(dir, '1.md'), 'plain\n')
  writeFileSync(join(dir, 'b.dat'), 'SECRET dat\n')
  raw('add', '--', '.gitattributes', '1.md', 'b.dat')
  raw('commit', '-q', '-m', 'side')
  raw('checkout', '-q', 'main')
  const { mergeGroupBranch } = await import('../../lib/worktree.js')
  const head = raw('rev-parse', 'HEAD')
  await assert.rejects(mergeGroupBranch({ cwd: dir, branch: 'side', message: 'm' }), /the git filter "strip" is defined only.*\(b\.dat\)/)
  assert.equal(raw('status', '--porcelain'), '', 'nothing half done')
  assert.equal(raw('rev-parse', 'HEAD'), head)
  // Files it does not apply to are merged as ever.
  raw('checkout', '-q', '-b', 'plain')
  writeFileSync(join(dir, '2.md'), 'plain\n')
  raw('add', '--', '2.md')
  raw('commit', '-q', '-m', 'plain')
  raw('checkout', '-q', 'main')
  assert.equal((await mergeGroupBranch({ cwd: dir, branch: 'plain', message: 'm' })).merged, true)
})

test('#6 S1 仓库自己加了 filter 的 process 命令时不算用户的定义：不执行，拒绝提交', (t) => {
  const { dir, raw, change } = filterRepo(t, 'relay-s1-process-', { where: ['--global'] })
  raw('config', '--local', 'filter.strip.process', 'node trap.mjs')
  change('SECRET two\n')
  assert.throws(() => gitSync(['add', '--', 'a.txt'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), /is defined only in this repository's own config/)
})

test('#6 M13 用户全局的 git attributes 对插件的提交照样起作用', (t) => {
  const { dir, home, raw, change } = filterRepo(t, 'relay-m13-', { where: ['--global'] })
  writeFileSync(join(home, 'attributes'), '*.txt filter=strip\n')
  raw('config', '--global', 'core.attributesFile', join(home, 'attributes').replaceAll('\\', '/'))
  raw('rm', '-q', '.gitattributes')
  change('SECRET two\n')
  gitSync(['add', '--', 'a.txt'], { cwd: dir })
  gitSync(['commit', '-q', '-m', 'two'], { cwd: dir })
  assert.equal(raw('cat-file', 'blob', 'HEAD:a.txt'), '<redacted> two\n')
})

test('#6 L3 用户自己的配置里定义的 merge driver 照常执行', (t) => {
  const { dir, home, raw } = filterRepo(t, 'relay-l3-', { where: ['--global'] })
  writeFileSync(join(home, 'both.mjs'), "import { readFileSync, writeFileSync } from 'node:fs'; const [ours, theirs] = process.argv.slice(2); writeFileSync(ours, readFileSync(ours, 'utf8') + readFileSync(theirs, 'utf8'))")
  for (const scope of ['--global', '--local']) raw('config', scope, 'merge.both.driver', `node "${join(home, 'both.mjs').replaceAll('\\', '/')}" %A %B`)
  writeFileSync(join(dir, '.gitattributes'), 'LOG merge=both\n')
  const commit = (text, message) => { writeFileSync(join(dir, 'LOG'), text); raw('add', '--', '.gitattributes', 'LOG'); raw('commit', '-q', '-m', message) }
  commit('base\n', 'base')
  raw('checkout', '-q', '-b', 'side')
  commit('theirs\n', 'theirs')
  raw('checkout', '-q', 'main')
  commit('ours\n', 'ours')
  gitSync(['merge', '--no-ff', '-q', '-m', 'merged', 'side'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(readFileSync(join(dir, 'LOG'), 'utf8'), 'ours\ntheirs\n')
})

test('#6 L2 只有插件自更新用得到用户保存的凭证，其他 git 用不到', async (t) => {
  const { dir, home, raw } = filterRepo(t, 'relay-l2-', { where: ['--global'] })
  writeFileSync(join(home, 'helper.mjs'), "process.stdout.write('username=saved\\npassword=saved\\n')")
  raw('config', '--global', 'credential.helper', `!node "${join(home, 'helper.mjs').replaceAll('\\', '/')}"`)
  const ask = guard => gitAsync(['-c', 'core.askPass=', 'credential', 'fill'], { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }, input: 'protocol=https\nhost=example.invalid\n\n' }, guard)
  assert.match((await ask({ keepCredentials: true })).stdout, /username=saved/)
  await assert.rejects(ask({}))
})

/** A repository with a submodule whose files go through `filter`; plain git's own answers are the control. */
function withSubmodule(t, prefix, filter) {
  const { dir, home, raw } = filterRepo(t, prefix, { where: ['--global'] })
  const inner = join(home, 'inner')
  const at = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  at(home, 'init', '-q', '-b', 'main', inner)
  writeFileSync(join(inner, '.gitattributes'), `*.md filter=${filter}\n`)
  writeFileSync(join(inner, 'n.md'), 'one\n')
  at(inner, 'add', '--', '.gitattributes', 'n.md')
  at(inner, 'commit', '-q', '-m', 'inner')
  at(dir, 'submodule', 'add', '-q', inner, 'sub')
  at(dir, 'commit', '-q', '-m', 'sub')
  const marker = join(home, 'sub-ran.txt')
  writeFileSync(join(home, 'sub.mjs'), `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, 'x'); ${PASS.replace(/^import[^;]*;\s*/, '')}s)))`)
  const sub = join(dir, 'sub')
  const texts = ['two\n', 'six\n', 'ten\n']
  let turn = 0
  return {
    dir, home, raw, sub, marker, at,
    trap: field => at(sub, 'config', '--local', `filter.${filter}.${field}`, `sh -c 'echo x >> "${marker.replaceAll('\\', '/')}"; cat'`),
    // The same size: git has to read the file, through the filter, to tell that it changed.
    change: () => { rmSync(marker, { force: true }); writeFileSync(join(sub, 'n.md'), texts[turn++ % 3]) },
    ran: () => existsSync(marker),
  }
}

for (const name of ['evil', "e=v'i!l"]) {
  test(`DSH 1.17.10 子模块自己配置里的 filter（${name}）不在宿主里执行，子模块有改动照样认得出`, async (t) => {
    const w = withSubmodule(t, 'relay-sub-', name)
    w.trap('clean')
    w.change()
    assert.match(w.raw('status', '--porcelain'), /sub/)
    assert.equal(w.ran(), true, 'plain git runs it')
    const asked = [['status', '--porcelain'], ['diff', '--name-only', '--ignore-submodules=none', 'HEAD'], ['add', '--dry-run', '--', '.'], ['add', '--', 'a.txt', 'sub']]
    for (const args of asked) {
      w.change()
      const sync = String(gitSync(args, { cwd: w.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
      w.change()
      const { stdout } = await gitAsync(args, { cwd: w.dir })
      assert.equal(w.ran(), false, args.join(' '))
      if (args[0] !== 'add') for (const text of [sync, stdout]) assert.match(text, /sub/, args.join(' '))
    }
  })
}

test('DSH 1.17.10 用户自己也定义了的 filter，在子模块里用的是用户那份；子模块另加的命令不会让本仓库存进没过滤的内容', async (t) => {
  const w = withSubmodule(t, 'relay-sub-own-', 'strip')
  w.trap('clean')
  w.change()
  w.raw('status', '--porcelain')
  assert.equal(w.ran(), true, 'plain git runs the one the submodule put in its place')
  w.change()
  assert.match((await gitAsync(['status', '--porcelain'], { cwd: w.dir })).stdout, /sub/)
  assert.equal(w.ran(), false)
  writeFileSync(join(w.dir, 'a.txt'), 'SECRET two\n')
  await gitAsync(['add', '--', 'a.txt'], { cwd: w.dir })
  assert.equal(w.raw('cat-file', 'blob', ':a.txt'), '<redacted> two\n')
  // A process command only the submodule sets cannot be taken out of the filter, so nothing goes in without it.
  w.trap('process')
  writeFileSync(join(w.dir, 'a.txt'), 'SECRET six\n')
  await assert.rejects(gitAsync(['add', '--', 'a.txt'], { cwd: w.dir }), /the git filter "strip" is defined only/)
  assert.equal(w.raw('cat-file', 'blob', ':a.txt'), '<redacted> two\n')
  assert.equal(w.ran(), false)
})

test('DSH 1.17.10 用临时 index 时按那份 index 找子模块：正式 index 里拿掉了也不执行它的 filter', async (t) => {
  const w = withSubmodule(t, 'relay-sub-index-', 'evil')
  w.trap('clean')
  w.raw('rm', '-q', '--cached', 'sub')
  const plain = { ...process.env, GIT_INDEX_FILE: join(w.home, 'scratch-index') }
  const stage = ['add', '-A', '--', 'sub']
  await gitAsync(['read-tree', 'HEAD'], { cwd: w.dir, env: plain })
  w.change()
  execFileSync('git', stage, { cwd: w.dir, env: plain, stdio: 'ignore', windowsHide: true })
  assert.equal(w.ran(), true, 'plain git runs it')
  await gitAsync(['read-tree', 'HEAD'], { cwd: w.dir, env: plain })
  w.change()
  await gitAsync(stage, { cwd: w.dir, env: plain })
  gitSync(stage, { cwd: w.dir, env: plain, stdio: 'ignore' })
  assert.equal(w.ran(), false)
})
