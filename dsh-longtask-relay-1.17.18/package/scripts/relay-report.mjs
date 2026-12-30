#!/usr/bin/env node
/**
 * #121 M2 (DSH 版): every relay chain of this computer on one page, from what the plugin already writes: which plugin
 * version it ran on, where its time went, how often reviews and verify runs failed, and what stands out, each with the
 * time of its audit record so that the raw log can be read there.
 *
 *   node scripts/relay-report.mjs [--split <version>] [--json] [--home <dir>]
 *
 * DSH 版读取 <DSH_HOME>/longtask-relay/audit/<chainId>.jsonl（默认 ~/.dsh/longtask-relay/audit），
 * 没有 relayd.log：每条链的插件版本取自审计里的 chain.context 记录，没有记录的老链写「未知」。
 * --split compares the time before that version, or a later one, first started with the time since: the way to see
 * whether a release helped.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chainMetrics, humanWaits, readJsonl } from './relay-metrics.mjs'
import { figuresByModel, modelLines, slippedAmong } from './relay-report-models.mjs'

const HOUR = 3_600_000
/** A wait on a person worth naming, and how often one thing must fail to stand out. */
const LONG_WAIT = 2 * HOUR
const OFTEN = 3

/** The versions a chain ran on, in order: as its audit says; `starts` (when a caller knows version starts) fills the earlier time. */
function versionsOf(audit, starts, first, last) {
  const noted = audit.filter(record => record.kind === 'chain.context' && typeof record.detail?.plugin === 'string').map(record => ({ at: Date.parse(record.at), version: record.detail.plugin }))
  const until = noted[0]?.at ?? last
  const before = starts.filter(start => start.at <= first).slice(-1)
  const logged = [...before, ...starts.filter(start => start.at > first && start.at <= until)]
  const seen = [...(before.length === 0 && (noted.length === 0 || first < until) ? ['未知'] : []), ...logged.map(start => start.version), ...noted.map(start => start.version)]
  return seen.filter((version, at) => version !== seen[at - 1])
}

/** How often things failed among these records: counts, and what they are counted against. */
function rates(audit, waits) {
  const of = kind => audit.filter(record => record.kind === kind)
  const runs = [...of('verify.ran'), ...of('verify.final')].flatMap(record => record.detail?.runs ?? []).filter(run => run.stoppedEarly !== true && run.reused !== true)
  const answered = waits.map(wait => wait.to - wait.from).sort((a, b) => a - b)
  return {
    reviews: of('feature-review.started').length,
    sentBack: of('feature-review.failed').length + of('feature.reopened').filter(record => record.detail?.by === 'review').length,
    verifyRuns: runs.length,
    verifyFailed: runs.filter(run => run.exitCode !== 0).length,
    passes: of('feature.passed').length,
    regressed: of('feature.regressed').length,
    defects: of('defect.reported').length,
    waits: waits.length,
    medianWaitMinutes: answered.length === 0 ? null : Math.round(answered[Math.floor(answered.length / 2)] / 60_000),
  }
}

/** What stands out in one chain. */
function oddities(audit, waits) {
  const found = []
  const back = new Map()
  for (const record of audit) {
    const id = record.detail?.id
    if (record.kind === 'feature-review.failed' || (record.kind === 'feature.reopened' && record.detail?.by === 'review')) back.set(id, [...(back.get(id) ?? []), record.at])
  }
  for (const [id, at] of back) if (at.length >= OFTEN) found.push({ weight: at.length, at: at[0], what: `${id} 被评审打回 ${at.length} 次` })
  const failing = new Map()
  for (const record of audit) {
    if (record.kind !== 'verify.ran' && record.kind !== 'verify.final') continue
    for (const run of record.detail?.runs ?? []) {
      if (run.exitCode === 0 || run.reused === true || run.stoppedEarly === true || typeof run.head !== 'string') continue
      const key = `${run.head} ${run.command}`
      failing.set(key, { command: run.command, at: [...(failing.get(key)?.at ?? []), record.at] })
    }
  }
  for (const { command, at } of failing.values()) if (at.length >= OFTEN) found.push({ weight: at.length, at: at[0], what: `同一提交上（没提交的改动不算）同一条命令失败 ${at.length} 次：${command.replace(/\s+/g, ' ').slice(0, 80)}` })
  for (const wait of waits) {
    if (wait.to - wait.from >= LONG_WAIT) found.push({ weight: (wait.to - wait.from) / HOUR, at: new Date(wait.from).toISOString(), what: `停着等人 ${((wait.to - wait.from) / HOUR).toFixed(1)} 小时：${wait.why === 'acceptance' ? '验收' : wait.why.replace(/\s+/g, ' ').slice(0, 80)}` })
  }
  const lost = new Map()
  for (const record of audit) if (record.kind === 'feature.regressed') lost.set(record.at.slice(0, 16), [...(lost.get(record.at.slice(0, 16)) ?? []), record])
  for (const records of lost.values()) if (records.length >= OFTEN) found.push({ weight: records.length, at: records[0].at, what: `收尾复验一次重开 ${records.length} 项：${records.map(record => record.detail?.id).join('、')}` })
  return found
}

/**
 * The report's figures.
 * @param {{ chains: Array<{ chainId: string, audit: Array<object> }>, starts?: Array<{ at: number, version: string }>, split?: string }} input - every chain's records, optional version starts, and the version to compare around.
 * @returns {{ chains: Array<object>, odd: Array<object>, byModel: object, compared?: { since: string, before: object, after: object } }} the figures.
 */
export function relayReport({ chains, starts = [], split }) {
  const rows = []
  const odd = []
  const all = []
  const { deliveries, ...byModel } = figuresByModel(chains.filter(({ audit }) => audit.length > 0))
  const walked = new Set(deliveries.filter(item => item.walked).map(item => item.chainId))
  for (const { chainId, audit } of chains) {
    if (audit.length === 0) continue
    const metrics = chainMetrics({ audit })
    const first = Date.parse(audit[0].at)
    const last = Date.parse(metrics.endedAt)
    const waits = humanWaits(audit, last)
    all.push({ audit, waits })
    const versions = versionsOf(audit, starts, first, last)
    rows.push({
      chainId, from: audit[0].at, done: audit.some(record => record.kind === 'chain.finished'), versions, hours: metrics.wallHours,
      // The rest of the rounded whole, so that the parts add up to it.
      waitingHours: metrics.waitingHours, activeOrIdleHours: Number((metrics.wallHours - metrics.waitingHours).toFixed(1)),
      ...rates(audit, waits),
      walked: walked.has(chainId),
    })
    odd.push(...oddities(audit, waits).map(item => ({ chainId, ...item })))
  }
  const report = { chains: rows.sort((a, b) => (a.from < b.from ? -1 : 1)), odd: odd.sort((a, b) => b.weight - a.weight), byModel }
  if (split === undefined) return report
  // DSH 没有 relayd.log：版本开始时间只取各链审计里的 chain.context（以及调用方给的 starts）。
  const noted = all.flatMap(({ audit }) => audit.filter(record => record.kind === 'chain.context' && typeof record.detail?.plugin === 'string').map(record => ({ at: Date.parse(record.at), version: record.detail.plugin })))
  // A release may have been skipped here: the first later one brought its changes.
  const from = version => version.localeCompare(split, 'en', { numeric: true }) >= 0
  const since = Math.min(...[...starts, ...noted].filter(start => from(start.version)).map(start => start.at))
  if (!Number.isFinite(since)) throw new Error(`neither ${split} nor a later version has run here yet`)
  const part = keep => ({ ...rates(all.flatMap(({ audit }) => audit.filter(record => keep(Date.parse(record.at)))), all.flatMap(({ waits }) => waits.filter(wait => keep(wait.from)))), ...slippedAmong(deliveries, keep) })
  return { ...report, compared: { since: new Date(since).toISOString(), before: part(at => at < since), after: part(at => at >= since) } }
}

const share = (part, whole) => (whole === 0 ? '没有数据' : `${Math.round((part / whole) * 100)}%（${part}/${whole}）`)
const local = at => new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

/** The report as a person reads it. */
export function reportText(report, split) {
  const lines = [`${report.chains.length} 条链。「停着等人」只算不处理就走不下去的时间；DSH 版没有会话日志，除等人之外的时长都记为「其余」（没有后台记录，或人自己在窗口里干活）。`, '']
  for (const row of report.chains) {
    const versions = row.versions.length > 2 ? `${row.versions[0]} 到 ${row.versions.at(-1)}，共 ${row.versions.length} 个版本` : row.versions.join('、')
    lines.push(`${row.chainId.replace(/^chain-/, '').slice(0, 8)}  ${local(row.from)} 开始${row.done ? '' : '，没结束'}  版本 ${versions}`,
      `  历时 ${row.hours} 小时：停着等人 ${row.waitingHours}，其余 ${row.activeOrIdleHours}`,
      `  评审打回 ${share(row.sentBack, row.reviews)}，验证失败 ${share(row.verifyFailed, row.verifyRuns)}，收尾时重开 ${row.regressed} 项，等人 ${row.waits} 次${row.medianWaitMinutes === null ? '' : `，中位 ${row.medianWaitMinutes} 分钟`}${row.defects > 0 ? `；验收后又发现 ${row.defects} 个缺陷` : ''}${row.done ? (row.walked ? '；走查过' : '；未走查') : ''}`)
  }
  lines.push(...modelLines(report.byModel))
  if (report.compared !== undefined) {
    const { since, before, after } = report.compared
    lines.push('', `用上 ${split} 或更新的版本（${local(since)}）前后：`)
    for (const [label, part, whole] of [['评审打回', 'sentBack', 'reviews'], ['验证失败', 'verifyFailed', 'verifyRuns'], ['收尾时重开', 'regressed', 'passes'], ['验收后发现的缺陷（只算走查过的链）', 'slipped', 'walkedFeatures']]) lines.push(`  ${label}：${share(before[part], before[whole])} → ${share(after[part], after[whole])}`)
    lines.push(`  等人中位：${before.medianWaitMinutes ?? '没有数据'} → ${after.medianWaitMinutes ?? '没有数据'} 分钟`)
    if (Math.min(before.reviews, after.reviews) < 30) lines.push('  有一边的评审不到 30 次，差别不足以下结论。')
  }
  lines.push('', report.odd.length === 0 ? '没有特别的地方。' : '值得看的：')
  for (const item of report.odd.slice(0, 20)) lines.push(`  ${item.chainId.replace(/^chain-/, '').slice(0, 8)} ${item.at}  ${item.what}`)
  if (report.odd.length > 20) lines.push(`  另有 ${report.odd.length - 20} 条，用 --json 看全部。`)
  return lines.join('\n')
}

/** Read every chain's host audit log (DSH_HOME/longtask-relay/audit/<chainId>.jsonl). */
export function readChains(home) {
  const auditDir = join(home, 'audit')
  if (!existsSync(auditDir)) return []
  return readdirSync(auditDir).filter(name => name.endsWith('.jsonl')).map(name => ({
    chainId: name.slice(0, -'.jsonl'.length),
    audit: readJsonl(join(auditDir, name)),
  }))
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const value = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const defaultHome = join(typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh'), 'longtask-relay')
  const home = value('--home') ?? defaultHome
  const split = value('--split')
  try {
    if (!existsSync(join(home, 'audit'))) throw new Error(`no audit directory at ${join(home, 'audit')}`)
    const report = relayReport({ chains: readChains(home), split })
    console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : reportText(report, split))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
