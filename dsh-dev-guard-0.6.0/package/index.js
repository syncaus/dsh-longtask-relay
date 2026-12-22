/**
 * dev-guard 的 DSH Host 插件入口。
 *
 * 在 `bash` / `pwsh` 工具执行前按 `lib/rules.js` 的规则表检查命令文本，
 * 命中就用 `ctx.tools.guard()` 拒绝（单调拒绝，其他插件无法放行），
 * 并把拒绝追加到 `~/.dev-guard/denials.log`。另外把 `harvest-rules`
 * 技能注册进 DSH 的技能目录。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { check, hitContext } from './lib/rules.js'
import { logDenial } from './lib/denylog.js'
import { loadHarvestSkill } from './lib/harvest-skill.js'
import { findWorktreeJunction, WORKTREE_LINK } from './lib/worktree-link.js'

export const name = 'dev-guard'
export const inject = ['tools']

/** DSH 模型可见的 shell 工具名 → 规则表里的工具名（持久化变体同名）。 */
const RULE_TOOL = { bash: 'Bash', pwsh: 'PowerShell' }

/** 非本机执行宿主不套用依赖平台的前提（远端平台未知，宁可漏拦，不误拦）。 */
const NO_CONDITIONS = new Set()

/**
 * 插件加载时算好的前提。
 * - windows：Host 进程所在平台是 Windows；
 * - python-is-store-stub：`where python` 第一项是 WindowsApps 占位程序。
 */
export function detectConditions(platform = process.platform) {
  const conditions = new Set()
  if (platform !== 'win32') return conditions
  conditions.add('windows')
  try {
    const r = spawnSync('where', ['python'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (r.status === 0) {
      const first = (r.stdout ?? '').split(/\r?\n/)[0] ?? ''
      if (/\\WindowsApps\\/i.test(first)) conditions.add('python-is-store-stub')
      else {
        const probe = spawnSync('python', ['-c', PY_STDIN_PROBE], { encoding: 'utf8', timeout: 10000, windowsHide: true })
        if (probe.status === 3) conditions.add('py-stdin-not-utf8')
      }
    }
  } catch {
    // 查不到就不启用依赖它的规则（宁可漏拦，不误拦）
  }
  return conditions
}

/** 实测 py-stdin-cjk 的前提（#9）：外层脚本只有 ASCII，起子 python 经标准输入喂 UTF-8 中文脚本，看子进程是否按 UTF-8 解码。 */
const PY_STDIN_PROBE = [
  'import subprocess, sys',
  "src = \"import sys\\nsys.exit(0 if len('\\u4e2d') == 1 else 3)\\n\".encode('utf-8')",
  "r = subprocess.run([sys.executable, '-'], input=src, capture_output=True)",
  "sys.exit(3 if r.returncode == 3 or b'SyntaxError' in r.stderr or b'UnicodeDecodeError' in r.stderr else 0)",
].join('\n')

/** 本次工具调用开始时的目录：agent 会话目录，或调用的 workdir 覆盖。 */
function cwdOf(exec, workingDirectory) {
  let base
  try {
    const current = workingDirectory?.get?.(exec?.agent?.session)
    if (typeof current === 'string') base = current
  } catch { /* 服务不可用就退回会话初始目录 */ }
  if (base === undefined) base = typeof exec?.agent?.session?.header?.cwd === 'string' ? exec.agent.session.header.cwd : process.cwd()
  const workdir = exec?.arguments?.workdir
  if (typeof workdir !== 'string' || workdir.length === 0) return base
  return isAbsolute(workdir) ? workdir : join(base, workdir)
}

/**
 * 构造 guard 函数：命中规则返回拒绝原因，否则返回 undefined。
 * 规则自身出错时放行，不挡正常工作。
 */
export function createGuard({ conditions = detectConditions(), log = logDenial, workingDirectory } = {}) {
  return (exec) => {
    try {
      const tool = RULE_TOOL[exec?.name]
      if (tool === undefined) return undefined
      const command = exec?.arguments?.command
      if (typeof command !== 'string') return undefined
      const call = { background: exec?.arguments?.run_in_background === true, ...(typeof exec?.arguments?.timeoutMs === 'number' ? { timeout: exec.arguments.timeoutMs } : {}) }
      let active = exec.host === undefined ? conditions : NO_CONDITIONS
      // 接力链项目（当前目录下有 .relay）的后台调用才带 relay 前提；现查，免得会话中途换了目录。
      if (call.background && exec.host === undefined) {
        try {
          if (existsSync(join(cwdOf(exec, workingDirectory), '.relay'))) active = new Set([...active, 'relay'])
        } catch { /* 查不到就不启用 */ }
      }
      let id
      let message
      let hit
      const rule = check(tool, command, active, call)
      if (rule !== undefined) {
        id = rule.id
        message = rule.message
        hit = hitContext(rule, command, tool)
      } else if (exec.host === undefined) {
        // #117/#4：worktree-junction 要读磁盘上的 .git，规则表放行后再查；判不出来一律放行。
        hit = findWorktreeJunction(command, cwdOf(exec, workingDirectory))
        if (hit !== undefined) { id = WORKTREE_LINK.id; message = WORKTREE_LINK.message }
      }
      if (id === undefined) return undefined
      try {
        const pending = log(id, command, hit ?? '')
        if (pending !== undefined && typeof pending.catch === 'function') pending.catch(() => {})
      } catch {
        // 日志只是旁路
      }
      return `dev-guard [${id}]：${message}`
    } catch {
      return undefined
    }
  }
}

export function apply(ctx) {
  const guard = createGuard({ workingDirectory: ctx.get?.('workingDirectory') })
  ctx.effect(() => {
    const dispose = ctx.tools.guard(guard)
    return () => { dispose() }
  }, 'dev-guard tool guard')

  // 技能服务是可选的：没有 skills 服务的组合里，守卫照常工作。
  ctx.inject(['skills'], (scope) => {
    let skill
    try {
      skill = loadHarvestSkill()
    } catch (error) {
      ctx.logger?.warn?.('dev-guard: could not load harvest-rules skill: %o', error)
      return
    }
    scope.effect(() => {
      const dispose = scope.skills.register(skill)
      return () => { dispose() }
    }, 'dev-guard harvest-rules skill')
  })
}
