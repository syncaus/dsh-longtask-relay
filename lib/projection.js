/**
 * Per-session relay state published to the browser.
 *
 * The session list already carries every session, so the panel only needs the
 * facts a chain does not record outside the log: how many times this session
 * was compacted and how active it is. Chain membership and feature progress
 * come from the Host Remote instead.
 *
 * `summary: true` is what puts the value on every list row; the harness's own
 * `contextPressure` projection is summary-excluded and cannot be used here.
 */
import { isOffPeakCharge } from './pricing.js'

/** Projection key; unique across installed plugins. */
export const RELAY_SESSION_KEY = 'relaySession'

/** Projection key of the per-attempt usage fold used for cost estimation. */
export const RELAY_USAGE_KEY = 'relayUsage'

/** Initial state for a session with no recorded activity. */
function initialState() {
  return { compactions: 0, turns: 0, lastTurnAt: 0 }
}

/**
 * Build the `relaySession` projection definition.
 * @returns {object} projection definition for `ctx.sessionProjections.register`.
 */
export function relaySessionProjection() {
  return {
    key: RELAY_SESSION_KEY,
    stateVersion: 1,
    // The registry only calls parse(); plain identity keeps this dependency-free.
    stateSchema: { parse: value => value },
    init: () => initialState(),
    apply(state, event) {
      if (event.type === 'compaction/end') {
        if (event.data?.error !== undefined) return state
        return { ...state, compactions: state.compactions + 1 }
      }
      if (event.type === 'turn/end') {
        const time = typeof event.time === 'string' ? Date.parse(event.time) : Number.NaN
        return {
          ...state,
          turns: state.turns + 1,
          lastTurnAt: Number.isFinite(time) ? time : state.lastTurnAt,
        }
      }
      return state
    },
    wire: {
      viewSchema: { parse: value => value },
      view: state => state,
      summary: true,
    },
  }
}

const USAGE_BUCKETS = ['uncached', 'cached', 'cacheWrite', 'output']

function emptyBuckets() {
  return { uncached: 0, cached: 0, cacheWrite: 0, output: 0 }
}

function emptyBilling() {
  return { full: emptyBuckets(), offPeak: emptyBuckets() }
}

/** Event time as epoch milliseconds; older logs may carry an ISO string or nothing. */
function eventTimeMs(event) {
  const time = typeof event.time === 'number' && Number.isFinite(event.time)
    ? event.time
    : typeof event.time === 'string' ? Date.parse(event.time) : Number.NaN
  return Number.isFinite(time) ? time : 0
}

/** The last raw usage chunk of a durable stream, as `dsh-llm`'s lastAssistantStreamChunk finds it. */
function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

/** The provider usage sample a settlement reports, in the same precedence as tokenUsage. */
function usageSampleOf(event) {
  const data = event.data ?? {}
  if (event.type === 'assistant/message' && data.usage !== undefined) return data.usage
  return streamUsage(data.stream)
}

/** Provider usage fields to the plugin's short bucket names, or null when malformed. */
function bucketsOf(usage) {
  if (usage === null || typeof usage !== 'object') return null
  const counts = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0]
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)) return null
  return { uncached: usage.inputTokens, cached: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0, output: usage.outputTokens }
}

/** The provider/model a committed assistant message came from, when named. */
function routeOf(message) {
  const source = message?.source
  if (typeof source?.provider !== 'string' || source.provider.length === 0) return undefined
  return { provider: source.provider, model: typeof source.model === 'string' ? source.model : '' }
}

function addReplacing(total, previous, next) {
  const result = {}
  for (const key of USAGE_BUCKETS) result[key] = total[key] - (previous?.[key] ?? 0) + next[key]
  return result
}

function chargedEqual(left, right) {
  return USAGE_BUCKETS.every(key => left.full[key] === right.full[key] && left.offPeak[key] === right.offPeak[key])
}

/**
 * Build the `relayUsage` projection: a replay-aware fold of each provider
 * usage sample into "full price" and "off-peak half price" token buckets.
 *
 * It mirrors the harness `tokenUsage` fold (an attempt and its committed
 * message replace one another inside one turn/step; `llm/retry-started` closes
 * the slot so a retried attempt adds), and attributes each sample to the start
 * of the attempt it belongs to: `step/start` for the first attempt and
 * `llm/retry-started` for a retry. Only DeepSeek's official providers can land
 * in `offPeak`; a missing or malformed time pays the full rate.
 *
 * L15: the summary request of a context compaction (`compaction/summary`, its `usage`) is billed too: DSH's
 * `tokenUsage` folds only assistant settlements, so its tokens are added to the totals at the compaction's time
 * and provider, and kept apart in `compacted` for the token count the plugin adds to `tokenUsage`.
 *
 * Registered with a wire view because `getProjections` only returns
 * client-visible units; `summary: false` keeps it out of every session row.
 * @returns {object} projection definition for `ctx.sessionProjections.register`.
 */
export function relayUsageProjection() {
  return {
    key: RELAY_USAGE_KEY,
    stateVersion: 2,
    stateSchema: { parse: value => value },
    init: () => ({ totals: emptyBilling(), compacted: emptyBuckets(), last: null, step: null, lastRoute: null }),
    apply(state, event) {
      const data = event.data ?? {}
      if (event.type === 'step/start') {
        if (!Number.isSafeInteger(data.turn) || !Number.isSafeInteger(data.step)) return state
        return { ...state, step: { turn: data.turn, step: data.step, at: eventTimeMs(event), provider: undefined } }
      }
      if (event.type === 'llm/retry') {
        if (state.step === null || state.step.turn !== data.turn || state.step.step !== data.step) return state
        if (typeof data.provider !== 'string' || data.provider.length === 0) return state
        return { ...state, step: { ...state.step, provider: data.provider } }
      }
      if (event.type === 'llm/retry-started') {
        const sameStep = state.step !== null && state.step.turn === data.turn && state.step.step === data.step
        const step = sameStep
          ? { ...state.step, at: eventTimeMs(event) }
          : { turn: data.turn, step: data.step, at: eventTimeMs(event), provider: undefined }
        const last = state.last !== null && state.last.turn === data.turn && state.last.step === data.step ? null : state.last
        return { ...state, step, last }
      }
      if (event.type === 'compaction/summary') {
        const buckets = bucketsOf(data.usage)
        if (buckets === null) return state
        const offPeak = isOffPeakCharge(data.provider, eventTimeMs(event))
        const add = (total, more) => Object.fromEntries(USAGE_BUCKETS.map(key => [key, total[key] + more[key]]))
        return {
          ...state,
          totals: offPeak ? { ...state.totals, offPeak: add(state.totals.offPeak, buckets) } : { ...state.totals, full: add(state.totals.full, buckets) },
          compacted: add(state.compacted ?? emptyBuckets(), buckets),
        }
      }
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state
      const { turn, step } = data
      if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return state
      const route = event.type === 'assistant/message' ? routeOf(data.message) : undefined
      const lastRoute = route ?? state.lastRoute
      const buckets = bucketsOf(usageSampleOf(event))
      if (buckets === null) return route === undefined ? state : { ...state, lastRoute }
      const sameStep = state.step !== null && state.step.turn === turn && state.step.step === step
      const at = sameStep ? state.step.at : eventTimeMs(event)
      // A committed message names its own route; an attempt carries none and
      // may reuse the retry provider or the last known route. A message without
      // a route pays full price rather than inheriting a possibly official one.
      const provider = route?.provider
        ?? (sameStep ? state.step.provider : undefined)
        ?? (event.type === 'assistant/attempt' ? state.lastRoute?.provider : undefined)
      const offPeak = isOffPeakCharge(provider, at)
      const charged = {
        full: offPeak ? emptyBuckets() : buckets,
        offPeak: offPeak ? buckets : emptyBuckets(),
      }
      const previous = state.last !== null && state.last.turn === turn && state.last.step === step ? state.last.charged : null
      if (previous !== null && chargedEqual(previous, charged)) {
        return route === undefined ? state : { ...state, lastRoute }
      }
      return {
        ...state,
        totals: {
          full: addReplacing(state.totals.full, previous?.full, charged.full),
          offPeak: addReplacing(state.totals.offPeak, previous?.offPeak, charged.offPeak),
        },
        last: { turn, step, charged },
        lastRoute,
      }
    },
    wire: {
      viewSchema: { parse: value => value },
      view: state => ({ ...state.totals, compacted: state.compacted ?? emptyBuckets() }),
      summary: false,
    },
  }
}
