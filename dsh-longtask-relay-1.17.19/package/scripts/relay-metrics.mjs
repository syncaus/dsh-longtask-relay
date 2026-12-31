#!/usr/bin/env node
/**
 * DSH 版接力统计：从 Host 侧审计日志（<home>/audit/<chainId>.jsonl）读取一条链已经写下的记录，
 * 统计等待、交接、复验与排队/接班/空等耗时。
 *
 *   node scripts/relay-metrics.mjs <chainId 或前缀> [--json] [--home <dir>]
 *
 * Claude 版的会话 JSONL 与 USD 字段在 DSH 不存在（DSH 只上报 tokenUsage，会话日志格式也不同），
 * 所以这里不统计逐次模型调用的 token 与费用；金额估算看链详情/relay.json 里的 DSH 用量字段。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MINUTE = 60_000

/** Lines of a JSONL file that parse; a torn last line is skipped. */
export function readJsonl(file) {
  const out = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* a line cut off by a crash */
    }
  }
  return out
}

/**
 * When the chain stood still until a person acted, from the audit log.
 * A partial coverage not yet accepted stops nothing before the finish and does not count.
 * @param {Array<object>} audit - its records.
 * @param {number} end - when a wait still open ends.
 * @returns {Array<{ from: number, to: number, why: string }>} the waits, oldest first; they may overlap.
 */
export function humanWaits(audit, end) {
  const spans = []
  const open = new Map()
  // GitHub #124 5.6: the chain has one blocker of its own, which its head or the plugin sets: a successor that words it
  // anew, or the plugin, takes the place of the last. A worker has one of its own.
  const heads = new Set(['host', 'system'])
  const slot = actor => `blocker:${heads.has(actor) ? 'head' : actor}`
  const start = (key, from, why) => { if (!open.has(key)) open.set(key, { from, why }) }
  const stop = (key, to) => {
    if (open.has(key)) spans.push({ ...open.get(key), to })
    open.delete(key)
  }
  for (const record of audit) {
    const at = Date.parse(record.at)
    const detail = record.detail ?? {}
    if (record.kind === 'chain.started') heads.add(record.actor)
    else if (record.kind === 'handoff.completed') { heads.add(detail.from); heads.add(detail.to) }
    else if (record.kind === 'blocker.set') {
      // One of its own (kind code) asks nobody. A session has one blocker: a new one takes the place of the last.
      stop(slot(record.actor), at)
      if (detail.kind !== 'code') start(slot(record.actor), at, String(detail.action ?? detail.kind))
    } else if (record.kind === 'blocker.cleared') {
      const asked = [...open].filter(([key, wait]) => key.startsWith('blocker:') && wait.why === detail.action).map(([key]) => key)
      for (const key of asked.length > 0 ? asked : [...open.keys()].filter(key => key.startsWith('blocker:'))) stop(key, at)
    } else if (record.kind === 'chain.paused') start('paused', at, detail.reason ?? 'paused')
    else if (record.kind === 'chain.resumed') stop('paused', at)
    // A passed review waits for a person's sign-off; an uncovered one always does (a person judges the gaps).
    else if (record.kind === 'review.submitted' && (detail.outcome === 'passed' || detail.outcome === 'uncovered')) start('confirm', at, 'acceptance')
    // GitHub #124 5.5: since #120 the final run comes after the review, and the log says when the delivery is there to sign:
    // what lies between is the chain's own time. It says so too when no review is left to make.
    else if (record.kind === 'verify.final' || record.kind === 'chain.final-failed') open.delete('confirm')
    else if (record.kind === 'chain.awaiting-acceptance') { open.delete('confirm'); start('confirm', at, 'acceptance') }
    else if (record.kind === 'chain.finished' || record.kind === 'chain.rejected' || record.kind === 'review.started') stop('confirm', at)
  }
  for (const wait of open.values()) spans.push({ ...wait, to: end })
  return spans.filter(wait => wait.from < end).map(wait => ({ ...wait, to: Math.min(wait.to, end) })).sort((x, y) => x.from - y.from)
}

/**
 * The metrics of one chain.
 * @param {{ audit: Array<object> }} input - audit records.
 * @returns {object} time, waiting, gates and wait costs.
 */
export function chainMetrics({ audit }) {
  const times = audit.map(record => Date.parse(record.at)).filter(Number.isFinite)
  const first = Math.min(...times)
  // A finished chain ends at its finish: what a person does with it afterwards is not the run.
  const finishes = audit.filter(record => record.kind === 'chain.finished').map(record => Date.parse(record.at)).filter(Number.isFinite)
  const last = finishes.length > 0 ? Math.max(...finishes) : Math.max(...times)

  // Waits overlap (a blocker during a pause): time covered by several counts once.
  let waited = 0
  let covered = first
  for (const { from, to } of humanWaits(audit, last)) {
    waited += Math.max(0, to - Math.max(from, covered))
    covered = Math.max(covered, to)
  }
  const total = Math.round((last - first) / MINUTE)
  const waitingOnHuman = Math.round(waited / MINUTE)
  const minutes = { total, waitingOnHuman, activeOrIdle: total - waitingOnHuman }

  const count = kind => audit.filter(record => record.kind === kind).length
  const handoffs = {}
  for (const record of audit) {
    if (record.kind === 'handoff.completed') handoffs[record.detail?.reason ?? 'unknown'] = (handoffs[record.detail?.reason ?? 'unknown'] ?? 0) + 1
  }
  const verify = { runs: 0, failed: 0, seconds: 0 }
  for (const record of audit) {
    if (record.kind !== 'verify.ran' && record.kind !== 'verify.final') continue
    for (const run of record.detail?.runs ?? []) {
      // #116 8.1: a command the final run stopped before did not run.
      // GitHub #124 5.6: nor did one whose earlier result on the same code was used again.
      if (run.stoppedEarly === true || run.reused === true) continue
      verify.runs += 1
      if (run.exitCode !== 0) verify.failed += 1
      verify.seconds += (run.durationMs ?? 0) / 1000
    }
  }
  verify.seconds = Math.round(verify.seconds)
  const promptChars = {}
  for (const record of audit) {
    if (typeof record.detail?.promptChars === 'number') promptChars[record.kind] = (promptChars[record.kind] ?? 0) + record.detail.promptChars
  }
  const assigned = new Map()
  const leadMinutes = {}
  for (const record of audit) {
    const id = record.detail?.id
    if (typeof id !== 'string') continue
    if (record.kind === 'feature.assigned' && !assigned.has(id)) assigned.set(id, Date.parse(record.at))
    if (record.kind === 'feature.passed' && assigned.has(id) && leadMinutes[id] === undefined) leadMinutes[id] = Math.round((Date.parse(record.at) - assigned.get(id)) / MINUTE)
  }
  const reviews = audit.filter(record => record.kind === 'review.submitted').map(record => ({ round: record.detail?.round, outcome: record.detail?.outcome, ...record.detail?.counts }))
  // #116 8.6: what the plugin's own waits cost: a worker idle before a nudge, a verify run waiting for its lane,
  // and a successor reading before its first edit after a handoff.
  const sumMinutes = (kind, field) => Math.round(audit.filter(record => record.kind === kind && typeof record.detail?.[field] === 'number').reduce((acc, record) => acc + record.detail[field], 0) / MINUTE)
  const firstEdits = audit.filter(record => record.kind === 'handoff.first-edit' && typeof record.detail?.ms === 'number').map(record => record.detail.ms).sort((x, y) => x - y)
  const waits = {
    continueIdleMinutes: sumMinutes('session.continued', 'idleMs'),
    verifyQueueMinutes: sumMinutes('verify.waited', 'waitedMs'),
    // GitHub #127 7: sessions in line for a lock, and how long the locks were held.
    lockQueueMinutes: sumMinutes('lock.taken', 'waitedMs') + sumMinutes('lock.left', 'waitedMs'),
    lockHeldMinutes: sumMinutes('lock.released', 'heldMs'),
    handoffFirstEdit: { count: firstEdits.length, medianSeconds: firstEdits.length === 0 ? null : Math.round(firstEdits[Math.floor(firstEdits.length / 2)] / 1000) },
  }
  return {
    wallHours: Number(((last - first) / 3_600_000).toFixed(1)),
    waitingHours: Number((waited / 3_600_000).toFixed(1)),
    minutes,
    endedAt: new Date(last).toISOString(),
    handoffs,
    continues: count('session.continued'),
    blockers: count('blocker.set'),
    reopened: count('feature.reopened'),
    flaky: count('verify.flaky'),
    stoppedEarly: count('verify.final') > 0 ? audit.filter(record => record.kind === 'verify.final' && (record.detail?.runs ?? []).some(run => run.stoppedEarly === true)).length : 0,
    budgetStops: count('chain.budget-stopped'),
    cleanupReclaimedMiB: audit.filter(record => record.kind === 'cluster.cleanup-reclaimed' && typeof record.detail?.freedMiB === 'number').reduce((sum, record) => sum + record.detail.freedMiB, 0),
    delegations: { created: count('delegation.created'), returned: count('delegation.returned'), failed: count('delegation.failed') },
    verify,
    reviews,
    promptChars,
    leadMinutes,
    waits,
  }
}

/** Read a chain's host audit log (DSH_HOME/longtask-relay/audit/<chainId>.jsonl). */
export function loadChain(home, chain) {
  const auditDir = join(home, 'audit')
  if (!existsSync(auditDir)) throw new Error(`no audit directory at ${auditDir}`)
  // L18: a full chain id (chain-…) and a short one both name the chain.
  const prefix = `chain-${String(chain).replace(/^chain-/, '')}`
  const matches = readdirSync(auditDir).filter(name => name.startsWith(prefix) && name.endsWith('.jsonl'))
  if (matches.length !== 1) throw new Error(matches.length === 0 ? `no audit log for chain ${chain} in ${auditDir}` : `chain ${chain} is ambiguous: ${matches.join(', ')}`)
  const audit = readJsonl(join(auditDir, matches[0]))
  return { chainId: matches[0].slice(0, -'.jsonl'.length), audit }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const homeAt = args.indexOf('--home')
  const defaultHome = join(typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh'), 'longtask-relay')
  const home = homeAt >= 0 ? args[homeAt + 1] : defaultHome
  const chain = args.find((arg, index) => !arg.startsWith('--') && (homeAt < 0 || index !== homeAt + 1))
  if (chain === undefined) {
    console.error('usage: node scripts/relay-metrics.mjs <chainId or prefix> [--json] [--home <dir>]')
    process.exit(2)
  }
  const { chainId, audit } = loadChain(home, chain)
  const metrics = { chainId, ...chainMetrics({ audit }) }
  if (args.includes('--json')) {
    console.log(JSON.stringify(metrics, null, 2))
  } else {
    const m = metrics.minutes
    const pct = value => `${Math.round((value / m.total) * 100)}%`
    console.log(`chain ${chainId}: ${metrics.wallHours} h wall clock, ${audit.length} audit records`)
    console.log(`  minutes: total ${m.total}, waiting on a person ${m.waitingOnHuman} (${pct(m.waitingOnHuman)}), active or idle ${m.activeOrIdle}`)
    console.log(`  handoffs ${JSON.stringify(metrics.handoffs)}; continues ${metrics.continues}; blockers ${metrics.blockers}; reopened ${metrics.reopened}; flaky ${metrics.flaky}; stoppedEarly ${metrics.stoppedEarly}; budgetStops ${metrics.budgetStops}; reclaimed ${metrics.cleanupReclaimedMiB} MiB`)
    console.log(`  verify ${metrics.verify.runs} runs, ${metrics.verify.failed} failed, ${metrics.verify.seconds} s; reviews ${JSON.stringify(metrics.reviews)}`)
    console.log(`  injected prompt chars ${JSON.stringify(metrics.promptChars)}`)
    console.log(`  waits: continue idle ${metrics.waits.continueIdleMinutes} min, verify queue ${metrics.waits.verifyQueueMinutes} min, handoff first edit ${JSON.stringify(metrics.waits.handoffFirstEdit)}`)
  }
}
