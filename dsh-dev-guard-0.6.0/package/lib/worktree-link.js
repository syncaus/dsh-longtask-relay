// worktree-junction（#4）：在 git worktree 里建指向外面的 junction 就拦下。
// 要查磁盘上的 .git 才能判定，规则表（只看命令文本）放不下，单独成文件，由 index.js 在规则表放行之后调用。
// 判不出来的一律放行：路径里有没赋过字面值的变量、~、命令替换，或 .git 读不到。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripHeredocs } from './rules.js'

export const WORKTREE_LINK = {
  id: 'worktree-junction',
  message: '在 git worktree 里建了指向外面的 junction：删这个 worktree 时（git worktree remove，不带 --force 也一样）git 会顺着 junction 把目标目录里的文件删光，且返回成功。改成在 worktree 里单独装依赖，或用环境变量、配置指向外部目录。非建不可就交给需求方自己执行，并在删 worktree 之前先用 cmd /c rmdir <链接> 只删链接。',
  // 出处：#4 的补充；2026-12-22 用 Git 2.53 for Windows 实测，mklink /J 和 New-Item -ItemType Junction 建的都会被删穿。
  // 符号链接（mklink /D、-ItemType SymbolicLink）本机没有权限建，没验证过，不拦
}

/** 一个参数：\"…\"、"…"、'…' 或不带引号的一段 */
const ARG = String.raw`(?:\\?"[^"\n]*"|'[^'\n]*'|[^\s"'&|;]+)`
const MKLINK = new RegExp(String.raw`\bmklink\s+/{1,2}J\s+(${ARG})\s+(${ARG})`, 'gi')
const NEW_ITEM = /\b(?:New-Item|ni)\s[^\n;|&]*/gi
const CD = new RegExp(String.raw`(?:^|[\s;&|("'])(?:cd|chdir|pushd|Set-Location|sl)\s+(?:/{1,2}d\s+)?(${ARG})`, 'gi')
const WORKTREE_ADD = new RegExp(String.raw`\bworktree\s+add\s+(?:(?:-[bB]|--reason)\s+${ARG}\s+|-\S+\s+)*(${ARG})`, 'g')
const ASSIGN = new RegExp(String.raw`(?:^|[\s;&(])\$?(\w+)\s*=\s*(${ARG})`, 'g')

const unquote = arg => arg.replace(/^\\?["']|\\?["']$/g, '')

/** 换成 d:/a/b 形式的绝对路径（小写，便于比较）；判不出来返回 undefined */
function resolvePath(base, path) {
  if (!path || /[$%`(~]/.test(path)) return undefined
  let p = path.replace(/[\\/]+/g, '/').replace(/^\/([A-Za-z])(?=\/|$)/, '$1:')
  if (!/^[A-Za-z]:/.test(p) && !p.startsWith('/')) {
    if (base === undefined) return undefined
    p = `${base}/${p}`
  }
  const out = []
  for (const part of p.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '' && part !== '.') out.push(part)
  }
  return (p.startsWith('/') ? '/' : '') + out.join('/').toLowerCase()
}

const inside = (path, dir) => path === dir || path.startsWith(`${dir}/`)

/** 命令里要建的 junction：链接、目标（原样文本）和它在命令里的位置 */
function junctions(command) {
  const found = [...command.matchAll(MKLINK)].map(m => ({ at: m.index, text: m[0], link: unquote(m[1]), target: unquote(m[2]) }))
  for (const m of command.matchAll(NEW_ITEM)) {
    const opt = (names) => {
      const v = new RegExp(String.raw`\s-(?:${names})\s+(${ARG})`, 'i').exec(m[0])?.[1]
      return v === undefined ? undefined : unquote(v)
    }
    if (opt('ItemType|Type')?.toLowerCase() !== 'junction') continue
    const first = new RegExp(String.raw`^\S+\s+(?!-)(${ARG})`).exec(m[0])?.[1]
    const path = opt('Path') ?? (first === undefined ? undefined : unquote(first))
    const name = opt('Name')
    const target = opt('Target|Value')
    const link = path !== undefined && name !== undefined ? `${path}/${name}` : path ?? name
    if (link !== undefined && target !== undefined) found.push({ at: m.index, text: m[0].trimEnd(), link, target })
  }
  return found
}

/** path 所在的 linked worktree 的根目录；不在 worktree 里返回 undefined */
function worktreeRoot(path) {
  for (let dir = path; dir.includes('/');) {
    dir = dir.slice(0, dir.lastIndexOf('/'))
    let git
    try { git = readFileSync(join(dir, '.git'), 'utf8') } catch { continue } // 没有，或是目录（普通仓库）
    // worktree 的 .git 文件指向 …/worktrees/<名字>；子模块的指向别处。都继续往上找：它们可能整个放在某个 worktree 里，会被一起删
    if (/^gitdir:.*[\\/]worktrees[\\/][^\\/\s]+\s*$/.test(git)) return dir
  }
  return undefined
}

/** 命令要在 worktree 里建指向该 worktree 之外的 junction 时，返回建链接的那一段；否则 undefined */
export function findWorktreeJunction(command, cwd) {
  const text = stripHeredocs(command)
  const links = junctions(text)
  if (links.length === 0) return undefined

  const vars = new Map([...text.matchAll(ASSIGN)].map(m => [m[1].toLowerCase(), unquote(m[2])]))
  const expand = s => s.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => vars.get((a ?? b).toLowerCase()) ?? all)
  const cwdAt = (at) => {
    let dir = resolvePath(undefined, cwd)
    for (const m of text.slice(0, at).matchAll(CD)) dir = resolvePath(dir, expand(unquote(m[1])))
    return dir
  }

  for (const { at, text: hit, link, target } of links) {
    const base = cwdAt(at)
    const from = resolvePath(base, expand(link))
    const to = resolvePath(base, expand(target))
    if (from === undefined || to === undefined) continue
    // 同一条命令里刚用 git worktree add 建的，磁盘上还没有 .git
    const added = [...text.slice(0, at).matchAll(WORKTREE_ADD)]
      .map(m => resolvePath(cwdAt(m.index), expand(unquote(m[1]))))
      .find(dir => dir !== undefined && inside(from, dir))
    const root = added ?? worktreeRoot(from)
    if (root !== undefined && !inside(to, root)) return hit
  }
  return undefined
}
