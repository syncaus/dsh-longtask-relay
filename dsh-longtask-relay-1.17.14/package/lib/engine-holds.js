/**
 * GitHub #127 7, 8, 9: what keeps the plugin's own prompts to the point. A head says "not this feature yet, it waits
 * for X" once and is not nudged about it until X is there; a session in line for a lock is not nudged.
 */
import { holdUntilText } from './prompts.js'

/** After how long in line for a lock the head hears of a worker. */
const LOCK_WAIT_TOLD_MS = 60 * 60_000

export const holdMethods = {
  /**
   * Why a `hold` of relay_checkpoint is refused, checked before anything is written.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} self - the calling session's entry.
   * @param {unknown} hold - `[{ id, until: { feature } | { group } | null, why }]`; until null takes a hold back.
   * @returns {string|undefined} the refusal, or undefined.
   */
  holdProblem(chain, store, self, hold) {
    if (hold === undefined) return undefined
    if (this.isWorker(self)) return 'only the chain\'s head puts a feature off; a worker that waits for something says so in a blocker'
    if (!Array.isArray(hold) || hold.length === 0 || hold.length > 20) return 'hold is a list of 1 to 20 entries: { id, until: { feature: "<id>" } or { group: "<id>" }, why }, or { id, until: null } to take it back'
    const byId = new Map((store.readFeatures(chain.chainId)?.features ?? []).map(feature => [feature.id, feature]))
    const holds = { ...(chain.holds ?? {}) }
    for (const item of hold) if (item?.until != null) holds[item.id] = item
    // The group it is held for, and those merged before that one by the head's own order.
    const order = chain.launchPlan?.mergeOrder ?? []
    // One already merged, or that never opened, holds no merge back.
    const toMerge = (id) => {
      const result = chain.launchPlan?.results?.find(entry => entry.id === id)
      return result === undefined || (result.merge?.status !== 'merged' && (result.launched === true || result.waiting === true))
    }
    const before = group => (group === undefined ? [] : [group, ...order.slice(0, Math.max(0, order.indexOf(group))).filter(toMerge)])
    // What a feature waits for in turn: its dependsOn, its hold, the features of the groups that have to be merged.
    const needs = id => [
      ...(byId.get(id)?.dependsOn ?? []),
      ...(holds[id]?.until?.feature === undefined ? [] : [holds[id].until.feature]),
      ...before(holds[id]?.until?.group).flatMap(group => chain.launchPlan?.groups?.find(entry => entry.id === group)?.features ?? []),
    ]
    for (const item of hold) {
      const feature = byId.get(item?.id)
      if (feature === undefined) return `hold: there is no feature ${JSON.stringify(item?.id)}`
      if (item.until === null) {
        if (chain.holds?.[item.id] === undefined) return `hold: ${item.id} is not put off`
        continue
      }
      if (feature.passes === true) return `hold: ${item.id} already passes`
      if (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0) return `hold: ${item.id} is delegated to ${feature.assignedSessionId}; the head puts off its own features`
      const { feature: other, group } = item.until ?? {}
      if ((typeof other === 'string') === (typeof group === 'string')) return `hold ${item.id}: until needs exactly one of feature (an id) or group (an id); for a lock, queue for it with relay_lock instead`
      if (typeof item.why !== 'string' || item.why.trim().length === 0 || item.why.length > 300) return `hold ${item.id}: why is needed, at most 300 characters`
      if (typeof other === 'string') {
        if (byId.get(other) === undefined) return `hold ${item.id}: there is no feature ${other}`
        if (byId.get(other).passes === true) return `hold ${item.id}: ${other} already passes; there is nothing to wait for`
      } else {
        if (chain.launchPlan?.groups?.find(entry => entry.id === group)?.isolation !== 'worktree') return `hold ${item.id}: ${group} is not a worktree group of this chain`
        if (this.config.autoMergeOnFinish === false) return `hold ${item.id}: with autoMergeOnFinish off a human merges the groups in the panel; ask for that in a blocker (kind external)`
        if (chain.launchPlan?.results?.find(entry => entry.id === group)?.merge?.status === 'merged') return `hold ${item.id}: group ${group} is already merged; there is nothing to wait for`
      }
      const seen = new Set()
      const line = needs(item.id)
      while (line.length > 0) {
        const id = line.pop()
        if (id === item.id) return `hold ${item.id}: what it would wait for waits for ${item.id} itself, so neither would ever be done`
        if (seen.has(id)) continue
        seen.add(id)
        line.push(...needs(id))
      }
    }
    return undefined
  },

  /**
   * Write the holds of a checkpoint (checked with `holdProblem`).
   * @returns {Array<string>|undefined} the ids put off now, or undefined without a `hold`.
   */
  applyHolds(chain, store, by, hold) {
    if (hold === undefined) return undefined
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => {
      const next = { ...(record.holds ?? {}) }
      for (const item of hold) {
        if (item.until === null) delete next[item.id]
        else next[item.id] = { until: item.until.feature !== undefined ? { feature: item.until.feature } : { group: item.until.group }, why: item.why.trim(), at }
      }
      if (Object.keys(next).length > 0) record.holds = next
      else delete record.holds
    })
    for (const item of hold) {
      this.record(store, chain.chainId, item.until === null
        ? { kind: 'feature.hold-ended', actor: by, detail: { id: item.id, reason: 'taken back' } }
        : { kind: 'feature.held', actor: by, detail: { id: item.id, until: item.until, why: item.why.trim() } })
    }
    this.statusCache = null
    return Object.keys(store.readChain(chain.chainId)?.holds ?? {})
  },

  /**
   * The refusals of `returning` and `hold` before a verify command runs for the same checkpoint.
   * @returns {string|undefined} the refusal, or undefined.
   */
  waitsRefusalOf(agent, chainId, returning, hold) {
    if (returning === undefined && hold === undefined) return undefined
    const { chain, store } = this.resolveChain(agent, chainId)
    const self = chain.sessions.find(session => session.sessionId === agent?.session?.id)
    return this.returningProblem(chain, store, self, returning) ?? this.holdProblem(chain, store, self, hold)
  },

  /**
   * End the holds whose condition is met, and wake the head with it once. One whose feature passed, or went to a worker
   * meanwhile, just goes. Never throws.
   * @param {string} chainId - chain identity.
   * @returns {boolean} whether the head was told.
   */
  settleHolds(chainId) {
    try {
      const { chain, store } = this.findChain(chainId)
      const holds = Object.entries(chain.holds ?? {})
      if (holds.length === 0 || chain.status === 'paused') return false
      const byId = new Map((store.readFeatures(chainId)?.features ?? []).map(feature => [feature.id, feature]))
      const queued = new Set((chain.delegationQueue ?? []).flatMap(entry => entry.features))
      const { groups = [], results = [] } = chain.launchPlan ?? {}
      const over = ([id]) => byId.get(id)?.passes !== false || Boolean(byId.get(id).assignedSessionId) || queued.has(id)
      // One that never opened has no branch to merge: its features are worked in the workspace.
      const groupThere = (id) => {
        const result = results.find(entry => entry.id === id)
        const group = groups.find(entry => entry.id === id)
        return group === undefined || result?.merge?.status === 'merged'
          || (result !== undefined && result.launched !== true && result.waiting !== true && group.features.every(feature => byId.get(feature)?.passes !== false))
      }
      const there = ([, { until }]) => (until.feature !== undefined
        ? byId.get(until.feature)?.passes !== false
        : groupThere(until.group))
      const met = holds.filter(entry => !over(entry) && there(entry))
      const ended = new Set([...holds.filter(over), ...met].map(([id]) => id))
      if (ended.size === 0) return false
      store.update(chainId, (record) => {
        const rest = Object.entries(record.holds ?? {}).filter(([id]) => !ended.has(id))
        if (rest.length > 0) record.holds = Object.fromEntries(rest)
        else delete record.holds
      })
      this.statusCache = null
      for (const [id, entry] of met) this.record(store, chainId, { kind: 'feature.hold-ended', actor: 'host', detail: { id, until: entry.until, heldMinutes: Math.round((Date.now() - Date.parse(entry.at)) / 60_000) } })
      if (met.length === 0) return false
      this.tellSession(store, chainId, 'head', [
        '<relay_hold_ended>',
        `Chain ${chainId}: what you put these features off for is there now:`,
        ...met.map(([id, entry]) => `- ${id} — ${byId.get(id).title}: ${holdUntilText(entry.until)} (you wrote: ${entry.why})`),
        'Take them up in the order of the list.',
        '</relay_hold_ended>',
      ])
      return true
    } catch (error) {
      this.warn(`could not look at the features put off on ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  },

  /**
   * GitHub #127 9: whether a session waits in line for a lock. It is told when the lock is its own, so it is not nudged
   * meanwhile. A worker in line for an hour is said to the head, once per wait.
   * @returns {boolean}
   */
  waitsForLock(chain, store, sessionId) {
    const wait = this.locks.waitOf(sessionId)
    if (wait === undefined) return false
    const stats = this.statsFor(sessionId)
    stats.idleSince = 0
    if (chain.currentSessionId === sessionId) return true
    const left = wait.since + LOCK_WAIT_TOLD_MS - Date.now()
    if (left > 0) this.scheduleEvaluate(sessionId, left)
    else if (stats.lockWaitTold !== wait.since) {
      stats.lockWaitTold = wait.since
      this.tellSession(store, chain.chainId, 'head', [
        '<relay_worker_lock_wait>',
        `Worker ${sessionId} of chain ${chain.chainId} has waited ${Math.round((Date.now() - wait.since) / 60_000)} minutes for the lock "${wait.name}", held by ${wait.holder ?? 'nobody'}.`,
        'It is told when the lock is its own. Nothing is asked of you, unless you know that the holder is done with it: then have it release the lock.',
        '</relay_worker_lock_wait>',
      ])
    }
    return true
  },

  /**
   * GitHub #127 7: write what a lock costs into the audit of the chain whose session waits for it or holds it.
   * @param {string} kind - queued, taken or released.
   * @param {string} sessionId - the session.
   * @param {object} detail - the lock's name, and how long it was waited for or held.
   */
  recordLock(kind, sessionId, detail) {
    try {
      const member = this.locate({ id: sessionId })
      if (member != null) this.record(member.store, member.chain.chainId, { kind: `lock.${kind}`, actor: sessionId, detail })
    } catch (error) {
      this.warn(`could not write the use of lock ${detail.name} to the audit: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}
