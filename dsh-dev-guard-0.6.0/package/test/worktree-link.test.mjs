import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findWorktreeJunction } from '../lib/worktree-link.js'

function withWorktree(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dev-guard-wt-'))
  try {
    const main = join(root, 'main')
    const wt = join(root, 'wt')
    const outside = join(root, 'outside')
    mkdirSync(main, { recursive: true })
    mkdirSync(wt, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt').replace(/\\/g, '/')}\n`)
    return fn({ root, main, wt, outside })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('worktree-junction：worktree 里建指向外面的 mklink /J 被拦，指向 worktree 内或普通仓库放行', () => {
  withWorktree(({ main, wt, outside }) => {
    const link = join(wt, 'deps').replace(/\\/g, '/')
    const target = outside.replace(/\\/g, '/')
    const hit = findWorktreeJunction(`cmd /c "mklink /J ${link} ${target}"`, wt)
    assert.ok(hit?.startsWith('mklink /J'))
    // 相对链接 + 绝对目标，也按 worktree 根判断
    assert.ok(findWorktreeJunction(`cmd /c "mklink /J deps ${target}"`, wt))
    // 目标在 worktree 内：放行
    assert.equal(findWorktreeJunction(`cmd /c "mklink /J ${link} ${join(wt, 'node_modules').replace(/\\/g, '/')}"`, wt), undefined)
    // /D 符号链接不拦
    assert.equal(findWorktreeJunction(`cmd /c "mklink /D ${link} ${target}"`, wt), undefined)
    // 普通仓库（.git 是目录读取失败）：放行
    assert.equal(findWorktreeJunction(`cmd /c "mklink /J deps ${target}"`, main), undefined)
  })
})

test('worktree-junction：New-Item -ItemType Junction、同命令新建 worktree、cd 后建链接、变量展开都认得', () => {
  withWorktree(({ root, wt, outside }) => {
    const target = outside.replace(/\\/g, '/')
    const ps = `New-Item -ItemType Junction -Path "${join(wt, 'deps')}" -Target "${outside}"`
    assert.ok(findWorktreeJunction(ps, root))
    // git worktree add 之后立刻建链接：磁盘上还没有 .git，按 add 的目录判断
    const added = join(root, 'wt-new')
    const cmd = `git worktree add ${added} -b feat && cmd /c "mklink /J ${join(added, 'deps')} ${target}"`
    assert.ok(findWorktreeJunction(cmd, root))
    // cd 到 worktree 后再建相对链接
    assert.ok(findWorktreeJunction(`cd "${wt}" && cmd /c "mklink /J deps ${target}"`, root))
    // 目标用 PowerShell 变量赋值为绝对路径也认得
    assert.ok(findWorktreeJunction(`$target = '${target}'; New-Item -ItemType Junction -Path deps -Target $target`, wt))
  })
})
