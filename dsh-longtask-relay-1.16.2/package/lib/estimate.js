// UI9: when a chain and each of its features are expected to finish, from how long the last passed features took.

/** Passed features a duration sample is taken from, newest first. */
export const ESTIMATE_SAMPLES = 5
/** Fewer passed features than this give no estimate: one or two outliers would set it. */
export const ESTIMATE_MIN_SAMPLES = 2

const time = value => (typeof value === 'string' ? Date.parse(value) : NaN)

/** The stretches the chain stood paused, as [from, to] in ms; one still open ends at `now`. */
function pausedSpans(audit, now) {
  const spans = []
  let from = null
  for (const record of audit) {
    const at = time(record.at)
    if (!Number.isFinite(at)) continue
    if (record.kind === 'chain.paused' && from === null) from = at
    else if (record.kind === 'chain.resumed' && from !== null) {
      spans.push([from, at])
      from = null
    }
  }
  if (from !== null) spans.push([from, now])
  return spans
}

/** Working time between two instants: the paused stretches do not count. */
function workingMs(start, end, spans) {
  let ms = Math.max(0, end - start)
  for (const [from, to] of spans) ms -= Math.max(0, Math.min(end, to) - Math.max(start, from))
  return Math.max(0, ms)
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Estimate when a chain's open features finish.
 *
 * A feature starts at the latest of: its last assignment, its last automatic continuation, and the pass of the
 * previous feature by the same session. Its duration is the working time from there to its pass. The median of
 * the newest {@link ESTIMATE_SAMPLES} durations stands for every open feature. Open features run in lanes: one per
 * launch group (GitHub #126: the batches of a group run one after the other, delegated or not), one per delegation in
 * line of no group, one per other owning session, and the head's; the chain ends with its last lane.
 * Dependency waits, human approvals and handoffs are not counted: the result is an approximation.
 *
 * @param {{ features: Array<object>, audit: Array<object>, now: number, plan?: object, queue?: Array<object> }} input -
 *   features.json entries, the chain's audit oldest first, the current time in ms, its launch plan and delegation queue.
 * @returns {{ samples: number, featureMs: number|null, finishAt: string|null, remaining: number,
 *   features: Record<string, { tookMs?: number, finishAt?: string, startedAt?: string, overdue?: boolean }>,
 *   lanes: Array<{ sessionId?: string|null, group?: string, finishAt: string, count: number }> }}
 *   sessionId is null on the head's lane, and left out while nobody works on a lane
 */
export function estimateChain({ features, audit, now, plan, queue = [] }) {
  const spans = pausedSpans(audit, now)
  const startOf = new Map()
  const lastPassBy = new Map()
  const took = new Map()
  const passes = []
  for (const record of audit) {
    const at = time(record.at)
    if (!Number.isFinite(at)) continue
    const detail = record.detail ?? {}
    if (record.kind === 'feature.assigned' && typeof detail.id === 'string') startOf.set(detail.id, at)
    else if (record.kind === 'session.continued' && typeof detail.feature === 'string') startOf.set(detail.feature, at)
    else if (record.kind === 'feature.passed' && typeof detail.id === 'string') {
      const start = Math.max(startOf.get(detail.id) ?? -Infinity, lastPassBy.get(record.actor) ?? -Infinity)
      if (Number.isFinite(start)) {
        const ms = workingMs(start, at, spans)
        took.set(detail.id, ms)
        passes.push(ms)
      }
      lastPassBy.set(record.actor, at)
    }
  }

  const out = { samples: 0, featureMs: null, finishAt: null, remaining: 0, features: {}, lanes: [] }
  const open = []
  features.forEach((feature, index) => {
    if (feature.passes === true) {
      if (took.has(feature.id)) out.features[feature.id] = { tookMs: took.get(feature.id) }
    } else {
      open.push({ feature, index })
    }
  })
  out.remaining = open.length
  const recent = passes.slice(-ESTIMATE_SAMPLES)
  out.samples = recent.length
  if (recent.length < ESTIMATE_MIN_SAMPLES || open.length === 0) return out
  const featureMs = median(recent)
  out.featureMs = featureMs

  // A merged group, or one that did not open, has no session of its own: its features are the head's.
  const groups = (plan?.groups ?? []).filter((group) => {
    const result = plan.results?.find(item => item.id === group.id)
    return (result?.launched === true || result?.waiting === true) && result.merge?.status !== 'merged'
  })
  const place = id => queue.findIndex(entry => entry.features?.includes(id))
  const lanes = new Map()
  for (const item of open) {
    const { id, assignedSessionId } = item.feature
    const group = groups.find(candidate => candidate.features?.includes(id))
    item.owner = typeof assignedSessionId === 'string' ? assignedSessionId : null
    item.place = item.owner !== null ? -2 : place(id)
    const key = group !== undefined ? `group ${group.id}` : item.place >= 0 ? `line ${item.place}` : item.owner
    if (!lanes.has(key)) lanes.set(key, { group: group?.id, items: [] })
    lanes.get(key).items.push(item)
  }
  const priority = item => (Number.isFinite(item.feature.priority) ? item.feature.priority : Infinity)
  let last = now
  for (const [key, { group, items }] of lanes) {
    items.sort((a, b) => a.place - b.place || priority(a) - priority(b) || a.index - b.index)
    const owner = items.find(item => item.owner !== null)?.owner ?? null
    const who = key === null ? { sessionId: null } : owner === null ? {} : { sessionId: owner }
    let cursor = now
    items.forEach((item, position) => {
      const entry = {}
      if (position === 0) {
        // The first of a lane is the one in progress: what is left of a typical duration, never less than nothing.
        const started = Math.max(startOf.get(item.feature.id) ?? -Infinity, owner === null ? -Infinity : (lastPassBy.get(owner) ?? -Infinity))
        if (Number.isFinite(started) && started <= now) {
          const elapsed = workingMs(started, now, spans)
          entry.startedAt = new Date(started).toISOString()
          if (elapsed >= featureMs) entry.overdue = true
          cursor += Math.max(0, featureMs - elapsed)
        } else {
          cursor += featureMs
        }
      } else {
        cursor += featureMs
      }
      entry.finishAt = new Date(cursor).toISOString()
      out.features[item.feature.id] = entry
    })
    out.lanes.push({ ...who, ...(group === undefined ? {} : { group }), finishAt: new Date(cursor).toISOString(), count: items.length })
    last = Math.max(last, cursor)
  }
  out.finishAt = new Date(last).toISOString()
  return out
}
