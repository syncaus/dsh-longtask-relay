import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, createGuard, detectConditions } from '../index.js'
import { loadHarvestSkill } from '../lib/harvest-skill.js'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('guard：DSH 的 bash / pwsh 按规则表拒绝，其他工具与正常命令放行', () => {
  const logged = []
  const guard = createGuard({ conditions: new Set(), log: (id, command) => { logged.push([id, command]) } })

  const denied = guard({ name: 'bash', arguments: { command: 'git add -A' } })
  assert.ok(denied.startsWith('dev-guard [add-all]：'))
  assert.ok(denied.includes('写明要暂存的文件'))

  const deniedPwsh = guard({ name: 'pwsh', arguments: { command: 'git add .' } })
  assert.ok(deniedPwsh.startsWith('dev-guard [add-all]：'))

  // DSH 的 pwsh 工具是 PowerShell 7，Set-Content / Out-File 默认 UTF-8，不拦。
  assert.equal(guard({ name: 'pwsh', arguments: { command: '"hi" | Out-File notes.txt' } }), undefined)

  const resetHard = guard({ name: 'pwsh', arguments: { command: 'git reset --hard HEAD~1' } })
  assert.ok(resetHard.startsWith('dev-guard [reset-hard-undo]：'))

  assert.equal(guard({ name: 'bash', arguments: { command: 'git status' } }), undefined)
  assert.equal(guard({ name: 'read', arguments: { command: 'git add -A' } }), undefined)
  assert.equal(guard({ name: 'bash', arguments: {} }), undefined)
  assert.equal(guard({ name: 'bash' }), undefined)
  assert.equal(guard(undefined), undefined)

  assert.deepEqual(logged, [
    ['add-all', 'git add -A'],
    ['add-all', 'git add .'],
    ['reset-hard-undo', 'git reset --hard HEAD~1'],
  ])
})

test('guard：平台前提只作用于本机；非本机执行宿主不套用', () => {
  const guard = createGuard({ conditions: new Set(['windows', 'python-is-store-stub']), log: () => {} })
  const archive = { name: 'bash', arguments: { command: 'git archive --format=tar.gz -o out.tar.gz HEAD' } }
  assert.ok(guard(archive).startsWith('dev-guard [git-archive-crlf]：'))
  assert.equal(guard({ ...archive, host: { id: 'ssh-box' } }), undefined)

  const python = { name: 'bash', arguments: { command: 'python -c "print(1)"' } }
  assert.ok(guard(python).startsWith('dev-guard [bare-python]：'))
  assert.equal(guard({ ...python, host: { id: 'ssh-box' } }), undefined)
})

test('guard：日志失败或规则自身出错都不影响放行/拦截', () => {
  const brokenLog = createGuard({ conditions: new Set(), log: () => { throw new Error('disk full') } })
  assert.ok(brokenLog({ name: 'bash', arguments: { command: 'git add -A' } }).startsWith('dev-guard [add-all]：'))

  const rejectingLog = createGuard({ conditions: new Set(), log: async () => { throw new Error('EACCES') } })
  assert.ok(rejectingLog({ name: 'bash', arguments: { command: 'git add -A' } }).startsWith('dev-guard [add-all]：'))

  const guard = createGuard({ conditions: new Set(), log: () => {} })
  const hostile = { name: 'bash', get arguments() { throw new Error('bad arguments') } }
  assert.equal(guard(hostile), undefined)
})

test('guard：接力链里后台全量测试被拦，普通目录或前台放行；命中片段传给日志', () => {
  const logged = []
  const guard = createGuard({ conditions: new Set(), log: (id, command, hit) => { logged.push([id, command, hit]) } })
  const root = mkdtempSync(join(tmpdir(), 'dev-guard-relay-'))
  try {
    mkdirSync(join(root, 'proj', '.relay'), { recursive: true })
    const cwd = join(root, 'proj')
    const bg = guard({ name: 'bash', arguments: { command: 'pnpm test', run_in_background: true, workdir: cwd } })
    assert.ok(bg.startsWith('dev-guard [bg-full-test]：'))
    assert.equal(logged[0][0], 'bg-full-test')
    assert.ok(logged[0][2].includes('pnpm test'))
    assert.equal(guard({ name: 'bash', arguments: { command: 'pnpm test', run_in_background: false, workdir: cwd } }), undefined)
    assert.equal(guard({ name: 'bash', arguments: { command: 'pnpm test', run_in_background: true, workdir: root } }), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('guard：worktree 里建指向外面的 junction 由磁盘检查拦下，远程宿主跳过', () => {
  const root = mkdtempSync(join(tmpdir(), 'dev-guard-junction-'))
  try {
    const main = join(root, 'main')
    const wt = join(root, 'wt')
    const outside = join(root, 'outside')
    mkdirSync(main, { recursive: true })
    mkdirSync(wt, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt').replace(/\\/g, '/')}\n`)
    const guard = createGuard({ conditions: new Set(), log: () => {} })
    const exec = { name: 'bash', arguments: { command: `cmd /c "mklink /J deps ${outside.replace(/\\/g, '/')}"`, workdir: wt } }
    const denied = guard(exec)
    assert.ok(denied.startsWith('dev-guard [worktree-junction]：'))
    assert.equal(guard({ ...exec, host: { id: 'ssh-box' } }), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply：注册单调 guard；skills 服务存在时注册 harvest-rules 技能，并可清理', () => {
  const effects = []
  const guards = []
  const skills = []
  const ctx = {
    tools: { guard(fn) { guards.push(fn); return () => { guards.length = 0 } } },
    effect(fn) { effects.push(fn()) },
    inject(deps, cb) {
      assert.deepEqual(deps, ['skills'])
      cb({
        effect(fn) { effects.push(fn()) },
        skills: { register(skill) { skills.push(skill); return () => { skills.length = 0 } } },
      })
    },
  }
  apply(ctx)
  assert.equal(guards.length, 1)
  assert.equal(effects.length, 2)
  assert.equal(guards[0]({ name: 'bash', arguments: { command: 'git status' } }), undefined)
  assert.equal(guards[0]({ name: 'pwsh', arguments: { command: 'git status' } }), undefined)

  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'harvest-rules')
  assert.ok(skills[0].description.includes('dev-guard'))
  assert.ok(skills[0].content.includes('lib/rules.js'))

  for (const dispose of effects) dispose()
  assert.equal(guards.length, 0)
  assert.equal(skills.length, 0)
})

test('apply：没有 skills 服务的组合里守卫照常注册', () => {
  const guards = []
  const ctx = {
    tools: { guard(fn) { guards.push(fn); return () => {} } },
    effect(fn) { return fn() },
    inject() {},
  }
  apply(ctx)
  assert.equal(guards.length, 1)
})

test('detectConditions：非 Windows 只返回空前提；Windows 至少启用 windows 前提', () => {
  assert.deepEqual([...detectConditions('linux')], [])
  assert.deepEqual([...detectConditions('darwin')], [])
  const win = detectConditions('win32')
  assert.equal(win.has('windows'), true)
})

test('loadHarvestSkill：解析随包发布的 SKILL.md', () => {
  const skill = loadHarvestSkill()
  assert.equal(skill.name, 'harvest-rules')
  assert.ok(skill.description.includes('收集本机规则'))
  assert.ok(skill.content.startsWith('# 收集本机规则进 dev-guard'))
})
