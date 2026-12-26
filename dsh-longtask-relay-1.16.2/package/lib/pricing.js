/**
 * Estimated relay cost in integer nano-CNY (1e-9 CNY), priced from DSH token
 * usage. DSH reports tokens, never money; configured rates are yuan per
 * million tokens. DeepSeek's official routes pay half during off-peak hours
 * (Beijing time); every other route, and usage without a known time, pays the
 * configured rate.
 */

/** Marks a chain priced by the peak/off-peak model; older chains keep their frozen estimates. */
export const COST_MODEL = 'peak-offpeak-v1'

/** The conversion the panel used for USD estimates before switching to CNY (1 CNY = 0.15 USD). */
export const LEGACY_USD_PER_CNY = 0.15

/** Provider ids of DeepSeek's own API routes: account sign-in and the official API key. */
const OFFICIAL_PROVIDERS = new Set(['deepseek-account', 'deepseek-official'])

/**
 * Weekday public holidays (Beijing calendar dates) from the State Council
 * notices. Weekends are off-peak by the published rule whether or not they are
 * make-up workdays, so only Monday-Friday holidays need listing here.
 * 2026: 国办发明电〔2025〕7号; 2027: 国办发明电〔2026〕10号.
 * Add the next year's notice when it is published. L14: a year without a table
 * still follows the weekend and the working hours (a weekday night is off-peak);
 * only its weekday holidays are billed at peak, as they cannot be known.
 */
const WEEKDAY_HOLIDAYS = {
  2026: new Set([
    '2026-01-01', '2026-01-02',
    '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
    '2026-04-06',
    '2026-05-01', '2026-05-04', '2026-05-05',
    '2026-06-19',
    '2026-09-25',
    '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
  ]),
  2027: new Set([
    '2027-01-01',
    '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
    '2027-04-05',
    '2027-05-03', '2027-05-04', '2027-05-05',
    '2027-06-09',
    '2027-09-15',
    '2027-10-01', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
  ]),
}

const shanghaiFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
})

/** Split an instant into its Beijing calendar date, weekday (0 Sun..6 Sat) and hour. */
function shanghaiParts(atMs) {
  const parts = shanghaiFormat.formatToParts(new Date(atMs))
  const pick = type => Number(parts.find(part => part.type === type)?.value)
  const year = pick('year')
  const month = pick('month')
  const day = pick('day')
  return {
    year,
    date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    hour: pick('hour') % 24,
  }
}

/**
 * Whether an instant falls in DeepSeek's off-peak window: Beijing time, all
 * weekend hours and Chinese public holidays, and weekday hours outside
 * [9:00, 12:00) and [14:00, 18:00). In a year without a holiday table a
 * weekday's working hours are peak (its holidays are not known).
 * @param {number} atMs - epoch milliseconds.
 * @returns {boolean} true for off-peak.
 */
export function isDeepSeekOffPeak(atMs) {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) return false
  const { year, date, weekday, hour } = shanghaiParts(atMs)
  if (weekday === 0 || weekday === 6) return true
  // L14: the hour decides first; the holiday table only frees a weekday's working hours.
  if (!((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))) return true
  return WEEKDAY_HOLIDAYS[year]?.has(date) === true
}

/**
 * Whether a request on this provider at this instant is billed at half price.
 * Only DeepSeek's official routes have the peak/off-peak tariff.
 * @param {unknown} provider - provider id from the message source.
 * @param {number} atMs - request start in epoch milliseconds.
 * @returns {boolean} true when the off-peak half price applies.
 */
export function isOffPeakCharge(provider, atMs) {
  return typeof provider === 'string' && OFFICIAL_PROVIDERS.has(provider) && isDeepSeekOffPeak(atMs)
}

/** Read a non-negative token count, treating malformed input as zero. */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Tokens added since a baseline, bucket by bucket, never negative. */
function diffBuckets(total, offset) {
  const from = total ?? {}
  const base = offset ?? {}
  return {
    uncached: Math.max(0, count(from.uncached) - count(base.uncached)),
    cached: Math.max(0, count(from.cached) - count(base.cached)),
    cacheWrite: Math.max(0, count(from.cacheWrite) - count(base.cacheWrite)),
    output: Math.max(0, count(from.output) - count(base.output)),
  }
}

/** Yuan per million tokens as integer nano-CNY per million tokens. */
function rateNano(yuanPerMillion) {
  return typeof yuanPerMillion === 'number' && Number.isFinite(yuanPerMillion) && yuanPerMillion > 0
    ? BigInt(Math.round(yuanPerMillion * 1e9))
    : 0n
}

/** Token buckets priced at the configured rates, in nano-CNY × 1e6 (before the per-million division). */
function weightedTokens(buckets, config) {
  const input = rateNano(config?.inputCnyPerMillion)
  const cached = rateNano(config?.cachedCnyPerMillion)
  const output = rateNano(config?.outputCnyPerMillion)
  return BigInt(buckets.uncached + buckets.cacheWrite) * input
    + BigInt(buckets.cached) * cached
    + BigInt(buckets.output) * output
}

const ZERO_BUCKETS = { uncached: 0, cached: 0, cacheWrite: 0, output: 0 }

/**
 * Estimated cost of the usage one token mark adds since its baseline, in
 * integer nano-CNY. A mark with billing buckets prices full-rate tokens and
 * off-peak tokens (half price); a mark without them (no time data) prices its
 * cumulative buckets at the full rate.
 * @param {object|undefined} mark - one `tokenMarks` entry.
 * @param {object} config - resolved plugin config with the CNY rates.
 * @returns {number} integer nano-CNY (0 when unpriced or nothing was used).
 */
export function sessionCostNano(mark, config) {
  if (mark === null || typeof mark !== 'object') return 0
  let full
  let offPeak
  if (mark.billing !== null && typeof mark.billing === 'object') {
    full = diffBuckets(mark.billing.full, mark.billingOffset?.full)
    offPeak = diffBuckets(mark.billing.offPeak, mark.billingOffset?.offPeak)
  } else {
    full = diffBuckets(mark, mark.offset)
    offPeak = ZERO_BUCKETS
  }
  const fullWeighted = weightedTokens(full, config)
  const offPeakWeighted = weightedTokens(offPeak, config)
  // full: round-half-up(weighted / 1e6); off-peak: half rate, round-half-up(weighted / 2e6).
  const total = (fullWeighted + 500000n) / 1000000n + (offPeakWeighted + 1000000n) / 2000000n
  if (total <= 0n) return 0
  return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total)
}

/** A frozen legacy USD estimate converted to integer nano-CNY at the old display rate. */
export function legacyUsdToNanoCny(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return 0
  return Math.round(usd / LEGACY_USD_PER_CNY * 1e9)
}

/** Sum of a chain's frozen legacy `estimates` (USD) in integer nano-CNY. */
export function legacyEstimatesNano(estimates) {
  let total = 0
  for (const usd of Object.values(estimates ?? {})) total += legacyUsdToNanoCny(usd)
  return total
}

/** Chains created before the peak/off-peak model keep their frozen legacy estimates. */
function isLegacyChain(chain) {
  return chain?.costModel !== COST_MODEL
}

/**
 * Estimated cost of one chain in integer nano-CNY. Legacy chains add their
 * frozen old estimates; usage they recorded before this version stays covered
 * by those estimates and only new billing growth is priced here.
 * @param {object|undefined} chain - chain record.
 * @param {object} config - resolved plugin config.
 * @returns {number} integer nano-CNY.
 */
export function estimatedChainCostNano(chain, config) {
  if (chain === null || typeof chain !== 'object') return 0
  let total = legacyEstimatesNano(chain.estimates)
  const legacy = isLegacyChain(chain)
  for (const mark of Object.values(chain.tokenMarks ?? {})) {
    if (legacy && (mark?.billing === undefined)) continue
    total += sessionCostNano(mark, config)
  }
  return total
}

/**
 * Estimated cost of one session of a chain in integer nano-CNY.
 * @param {object|undefined} chain - chain record.
 * @param {string} sessionId - session id.
 * @param {object} config - resolved plugin config.
 * @returns {number} integer nano-CNY.
 */
export function estimatedSessionCostNano(chain, sessionId, config) {
  if (chain === null || typeof chain !== 'object') return 0
  let total = legacyUsdToNanoCny(chain.estimates?.[sessionId])
  const mark = chain.tokenMarks?.[sessionId]
  if (mark === undefined) return total
  if (isLegacyChain(chain) && mark.billing === undefined) return total
  return total + sessionCostNano(mark, config)
}

/**
 * Format integer nano-CNY as yuan with two decimals.
 * @param {number} nano - integer nano-CNY.
 * @returns {string} e.g. `¥1.23`.
 */
export function formatCnyNano(nano) {
  const safe = typeof nano === 'number' && Number.isFinite(nano) ? nano : 0
  return `¥${(safe / 1e9).toFixed(2)}`
}

/**
 * M09: a CNY cap whose three rates are all 0 can never be reached (every estimate is ¥0): the reason it does not
 * apply, or undefined when the cap is off or priced.
 * @param {object} config - resolved plugin config.
 * @returns {string|undefined} why the cap would not take effect.
 */
export function unpricedCapIssue(config) {
  if (!((config?.maxChainCostCny ?? 0) > 0)) return undefined
  if (['inputCnyPerMillion', 'cachedCnyPerMillion', 'outputCnyPerMillion'].some(key => (config[key] ?? 0) > 0)) return undefined
  return '设了单链费用上限（maxChainCostCny）但三个单价都是 0：估算费用始终是 ¥0，上限永远不会生效。请填写至少一个单价，或把上限改为 0。'
}
