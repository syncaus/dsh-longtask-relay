// 拒绝日志：每次拒绝追加一行。写失败不影响拦截。
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

/** 一行日志：时间、规则 id、命令前 200 字、命中片段（#7），制表符分隔；后两栏里的换行、制表符换成空格。 */
export function formatDenial(ruleId, command, hit = '', now = new Date()) {
  const oneLine = s => String(s ?? '').slice(0, 1000).replace(/\s*[\r\n\t]+\s*/g, ' ')
  return `${now.toISOString()}\t${ruleId}\t${oneLine(command.slice(0, 200))}\t${oneLine(hit)}\n`
}

/** 默认日志位置：用户目录下 .dev-guard/denials.log（HOME，Windows 回落 USERPROFILE） */
export function defaultLogPath(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir()
  return home ? `${home.replace(/[\\/]+$/, '')}/.dev-guard/denials.log` : undefined
}

/**
 * 拒绝时追加一行。任何失败都吞掉，不影响拦截。file 给定时用它（测试用）。
 */
export async function logDenial(ruleId, command, hit = '', file = defaultLogPath()) {
  if (!file) return
  try {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, formatDenial(ruleId, command, hit), 'utf8')
  } catch {
    // 日志只是旁路
  }
}
