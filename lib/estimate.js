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
 * the newest {@link ESTIMATE_SAMPLES} durations stands for every open feature. Open features run in lanes, one
 * per owning session (unassigned ones are the head's), each in priority order; the chain ends with its last lane.
 * Dependency waits, human approvals and handoffs are not counted: the result is an approximation.
 *
 * @param {{ features: Array<object>, audit: Array<object>, now: number }} input - features.json entries, the
 *   chain's audit oldest first, the current time in ms.
 * @returns {{ samples: number, featureMs: number|null, finishAt: string|null, remaining: number,
 *   features: Record<string, { tookMs?: number, finishAt?: string, startedAt?: string, overdue?: boolean }>,
 *   lanes: Array<{ sessionId: string|null, finishAt: string, count: number }> }}
 */
export function estimateChain({ features, audit, now }) {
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

  const lanes = new Map()
  for (const item of open) {
    const owner = typeof item.feature.assignedSessionId === 'string' ? item.feature.assignedSessionId : null
    if (!lanes.has(owner)) lanes.set(owner, [])
    lanes.get(owner).push(item)
  }
  const priority = item => (Number.isFinite(item.feature.priority) ? item.feature.priority : Infinity)
  let last = now
  for (const [owner, items] of lanes) {
    items.sort((a, b) => priority(a) - priority(b) || a.index - b.index)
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
    out.lanes.push({ sessionId: owner, finishAt: new Date(cursor).toISOString(), count: items.length })
    last = Math.max(last, cursor)
  }
  out.finishAt = new Date(last).toISOString()
  return out
}
