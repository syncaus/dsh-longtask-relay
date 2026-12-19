// 拒绝日志：每次拒绝追加一行。写失败不影响拦截。
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

/** 一行日志：时间、规则 id、命令前 200 字（换行换成空格），制表符分隔。 */
export function formatDenial(ruleId, command, now = new Date()) {
  const head = command.slice(0, 200).replace(/\s*[\r\n]+\s*/g, ' ')
  return `${now.toISOString()}\t${ruleId}\t${head}\n`
}

/** 默认日志位置：用户目录下 .dev-guard/denials.log（HOME，Windows 回落 USERPROFILE） */
export function defaultLogPath(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir()
  return home ? `${home.replace(/[\\/]+$/, '')}/.dev-guard/denials.log` : undefined
}

/**
 * 拒绝时追加一行。任何失败都吞掉，不影响拦截。file 给定时用它（测试用）。
 */
export async function logDenial(ruleId, command, file = defaultLogPath()) {
  if (!file) return
  try {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, formatDenial(ruleId, command), 'utf8')
  } catch {
    // 日志只是旁路
  }
}
