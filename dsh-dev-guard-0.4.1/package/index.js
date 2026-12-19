/**
 * dev-guard 的 DSH Host 插件入口。
 *
 * 在 `bash` / `pwsh` 工具执行前按 `lib/rules.js` 的规则表检查命令文本，
 * 命中就用 `ctx.tools.guard()` 拒绝（单调拒绝，其他插件无法放行），
 * 并把拒绝追加到 `~/.dev-guard/denials.log`。另外把 `harvest-rules`
 * 技能注册进 DSH 的技能目录。
 */
import { spawnSync } from 'node:child_process'
import { check } from './lib/rules.js'
import { logDenial } from './lib/denylog.js'
import { loadHarvestSkill } from './lib/harvest-skill.js'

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
    }
  } catch {
    // 查不到就不启用依赖它的规则（宁可漏拦，不误拦）
  }
  return conditions
}

/**
 * 构造 guard 函数：命中规则返回拒绝原因，否则返回 undefined。
 * 规则自身出错时放行，不挡正常工作。
 */
export function createGuard({ conditions = detectConditions(), log = logDenial } = {}) {
  return (exec) => {
    try {
      const tool = RULE_TOOL[exec?.name]
      if (tool === undefined) return undefined
      const command = exec?.arguments?.command
      if (typeof command !== 'string') return undefined
      const active = exec.host === undefined ? conditions : NO_CONDITIONS
      const rule = check(tool, command, active)
      if (rule === undefined) return undefined
      try {
        const pending = log(rule.id, command)
        if (pending !== undefined && typeof pending.catch === 'function') pending.catch(() => {})
      } catch {
        // 日志只是旁路
      }
      return `dev-guard [${rule.id}]：${rule.message}`
    } catch {
      return undefined
    }
  }
}

export function apply(ctx) {
  const guard = createGuard()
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
