/**
 * DSH #10 Q6: the report's figures by model: the one a session worked on, and the one a reviewer judged on. What slipped
 * through counts only on chains a person had walked through after they finished: on the others nobody looked, which is
 * not the same as nothing wrong.
 */

/** Which model a session was on at a time, by `session.model`; null when none was noted. */
function modelsOf(audit, providers) {
  const noted = new Map()
  for (const record of audit) {
    const { sessionId, model, provider } = record.detail ?? {}
    if (record.kind !== 'session.model' || typeof sessionId !== 'string' || typeof model !== 'string') continue
    // A record without its provider is the one provider this model is known from.
    const known = providers.get(model)
    const from = provider ?? (known?.size === 1 ? [...known][0] : undefined)
    noted.set(sessionId, [...(noted.get(sessionId) ?? []), { at: Date.parse(record.at), name: from === undefined ? model : `${from}/${model}` }])
  }
  return (sessionId, at) => {
    const own = noted.get(sessionId)
    return own === undefined ? null : (own.findLast(item => item.at <= at) ?? own[0]).name
  }
}

/** The providers each model name was seen with, over all chains. */
function providersOf(chains) {
  const seen = new Map()
  for (const { audit } of chains) {
    for (const { kind, detail } of audit) if (kind === 'session.model' && typeof detail?.provider === 'string') seen.set(detail.model, (seen.get(detail.model) ?? new Set()).add(detail.provider))
  }
  return seen
}

const VERDICTS = new Set(['feature-review.passed', 'feature-review.failed', 'feature-review.disputed'])

/** What one chain delivered: its features with the models behind them, its defects, and whether somebody walked it. */
function deliveryOf({ chainId, audit }, modelAt) {
  const features = new Map()
  const reviewer = new Map()
  const defects = []
  const gates = {}
  let finalReviewer = null
  let finishedAt = null
  let walk = null
  for (const record of audit) {
    const at = Date.parse(record.at)
    const detail = record.detail ?? {}
    // The last pass is what was delivered: a feature sent back counts for the session that made it pass again.
    if (record.kind === 'feature.passed') features.set(detail.id, { at, worker: modelAt(record.actor, at) })
    else if (record.kind === 'feature-review.passed') reviewer.set(detail.id, modelAt(record.actor, at))
    else if (record.kind === 'review.submitted' && detail.outcome !== 'failed') finalReviewer = modelAt(record.actor, at)
    else if (record.kind === 'chain.finished') finishedAt = at
    else if (record.kind === 'walk.collected') walk = { findings: detail.findings ?? 0, decided: 0 }
    else if (record.kind === 'walk.dismissed' && walk !== null) walk.decided += 1
    else if (record.kind === 'retro.collected') Object.assign(gates, detail.gates)
    else if (record.kind === 'defect.reported') {
      defects.push(detail)
      if (detail.walk !== undefined && walk !== null) walk.decided += 1
    }
  }
  const made = [...features].map(([id, feature]) => ({ id, ...feature, reviewer: reviewer.get(id) ?? finalReviewer }))
  // A defect that names no feature is a model's only when the chain had no other.
  const only = of => { const names = new Set(made.map(of)); return names.size === 1 ? [...names][0] : undefined }
  const lone = { at: finishedAt, worker: only(item => item.worker), reviewer: only(item => item.reviewer) }
  return {
    chainId, features: made, walked: walk !== null, finished: finishedAt !== null, undecided: walk === null ? 0 : Math.max(0, walk.findings - walk.decided),
    defects: defects.map(({ id, feature, kind }) => ({ kind: kind ?? 'none', gate: gates[id] ?? 'none', ...(made.find(item => item.id === feature) ?? lone) })),
  }
}

/** Rows by model, the busiest first; `null` is what no model was noted for. */
class Rows {
  rows = new Map()

  add(model, counts) {
    const row = this.rows.get(model) ?? { model, features: 0, verdicts: 0, sentBack: 0, reopened: 0, verifyRuns: 0, verifyFailed: 0, walkedFeatures: 0, slipped: 0 }
    for (const [key, value] of Object.entries(counts)) row[key] += value
    this.rows.set(model, row)
  }

  list() {
    return [...this.rows.values()].sort((a, b) => b.features - a.features || String(a.model).localeCompare(String(b.model)))
  }
}

const tally = (items, key) => items.reduce((counts, item) => ({ ...counts, [item[key]]: (counts[item[key]] ?? 0) + 1 }), {})

/**
 * The figures by model.
 * @param {Array<{ chainId: string, audit: Array<object> }>} chains - every chain's records.
 * @returns {{ workers: Array<object>, reviewers: Array<object>, delivered: object, deliveries: Array<object> }} a row per
 *   model, what the walks covered, and each chain's delivery.
 */
export function figuresByModel(chains) {
  const providers = providersOf(chains)
  const workers = new Rows()
  const reviewers = new Rows()
  const deliveries = []
  for (const chain of chains) {
    const modelAt = modelsOf(chain.audit, providers)
    const madeBy = new Map()
    for (const record of chain.audit) {
      const at = Date.parse(record.at)
      const id = record.detail?.id
      if (record.kind === 'feature.passed') madeBy.set(id, modelAt(record.actor, at))
      // The run after a merge is the plugin's own: no model is behind it.
      else if (record.kind === 'verify.ran' && record.actor !== 'host') {
        const runs = (record.detail?.runs ?? []).filter(run => run.stoppedEarly !== true && run.reused !== true)
        workers.add(modelAt(record.actor, at), { verifyRuns: runs.length, verifyFailed: runs.filter(run => run.exitCode !== 0).length })
      } else if (VERDICTS.has(record.kind)) {
        const counts = { verdicts: 1, sentBack: record.kind === 'feature-review.failed' ? 1 : 0 }
        workers.add(madeBy.get(id) ?? null, counts)
        reviewers.add(modelAt(record.actor, at), counts)
      } else if (record.kind === 'feature.reopened' && record.detail?.by === 'review') {
        workers.add(madeBy.get(id) ?? null, { reopened: 1 })
        reviewers.add(modelAt(record.actor, at), { reopened: 1 })
      }
    }
    const delivery = deliveryOf(chain, modelAt)
    deliveries.push(delivery)
    const walkedFeatures = delivery.walked ? 1 : 0
    for (const feature of delivery.features) {
      workers.add(feature.worker, { features: 1, walkedFeatures })
      if (feature.reviewer !== null) reviewers.add(feature.reviewer, { features: 1, walkedFeatures })
    }
    for (const defect of delivery.walked ? delivery.defects : []) {
      if (defect.worker !== undefined) workers.add(defect.worker, { slipped: 1 })
      if (defect.reviewer != null) reviewers.add(defect.reviewer, { slipped: 1 })
    }
  }
  const walked = deliveries.filter(item => item.walked)
  const all = deliveries.flatMap(item => item.defects)
  return {
    workers: workers.list(),
    reviewers: reviewers.list(),
    delivered: {
      walked: walked.length,
      notWalked: deliveries.filter(item => item.finished && !item.walked).map(item => item.chainId),
      leftOut: deliveries.filter(item => !item.walked).flatMap(item => item.defects).length,
      unattributed: walked.flatMap(item => item.defects).filter(item => item.worker === undefined).length,
      undecided: walked.reduce((sum, item) => sum + item.undecided, 0),
      byKind: tally(all, 'kind'),
      byGate: tally(all, 'gate'),
    },
    deliveries,
  }
}

/** Features of walked chains and what slipped through, by when the feature passed. */
export function slippedAmong(deliveries, keep) {
  const walked = deliveries.filter(item => item.walked)
  return { walkedFeatures: walked.flatMap(item => item.features).filter(item => keep(item.at)).length, slipped: walked.flatMap(item => item.defects).filter(item => keep(item.at)).length }
}

const share = (part, whole) => (whole === 0 ? '没有数据' : `${Math.round((part / whole) * 100)}%（${part}/${whole}）`)
const KINDS = { 'no-entry': '没有入口', 'no-effect': '点了没结果', 'broken-chain': '连起来断了', 'fake-path': '靠假数据通过', other: '其他', none: '没写类别' }
/** Fewer features than this say nothing about a model. */
const ENOUGH = 30

/** The section of the report a person reads. */
export function modelLines({ workers, reviewers, delivered }) {
  if (workers.length === 0 && reviewers.length === 0) return []
  const name = row => row.model ?? '没有记下模型'
  const slipped = row => (row.walkedFeatures === 0 ? '缺陷 没有数据（没走查过）' : `每百个功能 ${Math.round((row.slipped / row.walkedFeatures) * 100)} 个缺陷（${row.slipped} 个缺陷，走查过的功能 ${row.walkedFeatures} 个）`)
  const reopened = row => (row.reopened > 0 ? `，整体评审重开 ${row.reopened} 项` : '')
  const lines = ['', '按干活的模型（功能算在让它最后通过的会话用的模型上；打回和验证失败算在当时干活的模型上，收尾复验不算）：']
  for (const row of workers) lines.push(`  ${name(row)}：${row.features} 个功能，功能评审打回 ${share(row.sentBack, row.verdicts)}${reopened(row)}，验证失败 ${share(row.verifyFailed, row.verifyRuns)}，${slipped(row)}`)
  if (reviewers.length > 0) lines.push('按评审的模型：')
  for (const row of reviewers) lines.push(`  ${name(row)}：打回 ${share(row.sentBack, row.verdicts)}${reopened(row)}，${slipped(row)}`)
  lines.push(`上面的缺陷只算走查过的 ${delivered.walked} 条链；另有 ${delivered.notWalked.length} 条做完了但未走查，不当作没有缺陷${delivered.leftOut > 0 ? `，没走查的链上登记的 ${delivered.leftOut} 个缺陷也不计入` : ''}。`)
  if (delivered.undecided > 0) lines.push(`还有 ${delivered.undecided} 条走查发现没决定是不是缺陷，决定后上面的缺陷数会变。`)
  if (delivered.unattributed > 0) lines.push(`${delivered.unattributed} 个缺陷没写功能，而那条链用过不止一个模型，没算到任何模型上。`)
  const counts = (tallied, label) => Object.entries(tallied).sort(([, a], [, b]) => b - a).map(([key, count]) => `${label(key)} ${count}`).join('，')
  if (Object.keys(delivered.byKind).length > 0) {
    lines.push(`全部登记的缺陷（含没走查的链），按类别：${counts(delivered.byKind, key => KINDS[key] ?? key)}`, `  按漏在哪一关：${counts(delivered.byGate, key => (key === 'none' ? '没复盘或没判断' : key))}`)
  }
  if ([...workers, ...reviewers].some(row => row.walkedFeatures < ENOUGH)) lines.push(`至少有一个模型，走查过的功能不到 ${ENOUGH} 个，模型之间的差别不足以下结论。`)
  return lines
}
