/**
 * SB (GitHub #26): RelayEngine methods for a chain's source baseline: the checks at freeze, launch and finish, the
 * human confirmation, the per-item ledger and the report line. engine.js installs them on RelayEngine.prototype, so
 * `this` is the engine. Import lib/engine.js, never this module on its own.
 * Spec: docs/specs/2026-12-10-source-baseline-spec.md.
 */
import { gitSpawnSync } from './git.js'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { exclusionExtras, RELAY_CODES, RelayError } from './chain-store.js'
import { relayMessage } from './engine.js'
import {
  aggregateSet, baselineDrift, legacyBaselineHash, setPlan, exclusionHash, exclusionIssues, itemHashes, ledgerDocument, loadBaseline, LEDGER_ONLY_GITIGNORE, mappingIssues, originChangedPaths, originHashes, sectionGaps, SOURCE_CODES, sourceStates, sourcesLine,
} from './sources.js'

const list = ids => `${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ` and ${ids.length - 20} more` : ''}`

export const sourcesMethods = {
  /**
   * The chain's baseline as the file holds it now.
   * @param {object} chain - chain record.
   * @returns {{ baseline?: object, error?: Error }|undefined} undefined when the chain has no baseline.
   */
  baselineFor(chain) {
    if (chain?.sources === undefined || chain.sources === null) return undefined
    try {
      return { baseline: loadBaseline(chain.cwd, chain.sources.file) }
    } catch (error) {
      return { error }
    }
  },

  /**
   * What a human still has to confirm: `start` before the list may be frozen (or the cluster launched), `baseline`
   * when the file changed since the confirmation, `exclusions` when the "not in this chain" list changed since.
   * @param {object} chain - chain record.
   * @param {object} baseline - the baseline now.
   * @param {object|undefined} document - normalized features.
   * @returns {'start'|'baseline'|'exclusions'|null} the pending confirmation.
   */
  sourcesConfirmation(chain, baseline, document) {
    const confirmed = chain.sources?.confirmed ?? null
    if (confirmed === null) return 'start'
    if (confirmed.hash !== baseline.hash) {
      const legacyMetadata = (baseline.origins?.length ?? 0) > 1
        || (baseline.skip?.length ?? 0) > 0
        || (baseline.items ?? []).some(item => item.section !== undefined || item.skip !== undefined || item.origins !== undefined)
      if (legacyMetadata || confirmed.hash !== legacyBaselineHash(baseline.items)) return 'baseline'
    }
    const excluded = document?.excludedSources ?? []
    if (excluded.length > 0 && confirmed.excludedHash !== exclusionHash(excluded)) return 'exclusions'
    // GitHub #27 run: the final review doubted a drop the human had confirmed: they decide on it again.
    // Only a doubted id still excluded as dropped: one a feature took over, or now passed on, has nothing to decide.
    if ((chain.sources?.doubted?.ids ?? []).some(id => excluded.some(entry => entry.id === id && entry.kind === 'dropped'))) return 'exclusions'
    return null
  },

  /**
   * SB2/SB3/SB4: the checkpoint's source checks, before anything is written. Unknown ids and bad exclusions are always
   * refused; when this checkpoint would freeze the list, the baseline must be confirmed and every item mapped.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {{ patches?: Array<object>, addFeatures?: Array<object>, excludeSources?: Array<object>, freezing: boolean, aboutFeatures: boolean }} input - the checkpoint.
   * @returns {{ refusal?: object, defer?: boolean }} a refusal, or whether to leave the list unfrozen.
   */
  sourcesCheckpoint(chain, store, { patches, addFeatures, excludeSources, freezing, aboutFeatures }) {
    const exclusions = Array.isArray(excludeSources) ? excludeSources : []
    const loaded = this.baselineFor(chain)
    if (loaded === undefined) {
      if (exclusions.length > 0) return { refusal: { ok: false, code: SOURCE_CODES.invalid, message: 'this chain has no source baseline; excludeSources needs one (relay_start sources)' } }
      return {}
    }
    if (loaded.error !== undefined) {
      if (aboutFeatures && (freezing || exclusions.length > 0)) return { refusal: { ok: false, code: SOURCE_CODES.invalid, message: `${loaded.error.message}; fix the baseline file before the list is frozen` } }
      return freezing ? { defer: true } : {}
    }
    const { baseline } = loaded
    const document = store.readFeatures(chain.chainId) ?? { features: [] }
    for (const entry of exclusions) {
      if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
        return { refusal: { ok: false, code: RELAY_CODES.invalid, message: 'each excludeSources entry needs an id and a non-empty reason' } }
      }
    }
    // S2-2: a kind is deferred or dropped, and a deferred item says where it goes.
    const badKinds = exclusionIssues(exclusions.map(entry => ({ id: entry.id.trim(), ...exclusionExtras(entry) })))
    if (badKinds.length > 0) return { refusal: { ok: false, code: RELAY_CODES.invalid, message: `excludeSources: ${badKinds.join('; ')}` } }
    // The list as it would stand after this checkpoint (ids trimmed the way the store keeps them).
    const ids = value => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter(id => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
    const patchSources = new Map((Array.isArray(patches) ? patches : []).filter(update => update !== null && typeof update === 'object' && update.sources !== undefined)
      .map(update => [update.id, ids(update.sources)]))
    const added = (Array.isArray(addFeatures) ? addFeatures : []).filter(entry => entry !== null && typeof entry === 'object').map(entry => ({ id: String(entry.id), sources: ids(entry.sources) }))
    const features = [
      ...document.features.map(feature => (patchSources.has(feature.id) ? { ...feature, sources: [...new Set([...(feature.sources ?? []), ...patchSources.get(feature.id)])] } : feature)),
      ...added,
    ]
    const covered = new Set(features.flatMap(feature => feature.sources ?? []))
    const clash = exclusions.filter(entry => covered.has(entry.id.trim())).map(entry => entry.id.trim())
    if (clash.length > 0) return { refusal: { ok: false, code: RELAY_CODES.invalid, message: `${list(clash)} ${clash.length === 1 ? 'is' : 'are'} delivered by a feature and cannot be excluded; when a human decided it is done elsewhere (or not at all), propose taking it off that feature with releaseSources: [{ id, feature, reason, kind, ref }], which a human approves` } }
    const excluded = [...(document.excludedSources ?? []).filter(entry => !covered.has(entry.id) && !exclusions.some(given => given.id.trim() === entry.id)), ...exclusions.map(entry => ({ id: entry.id.trim(), reason: entry.reason.trim(), ...exclusionExtras(entry) }))]
    const mapping = mappingIssues(baseline, features, excluded)
    const { unmapped } = mapping
    // Only ids this checkpoint brings in are judged here (all of them at the freeze): an id the baseline dropped later
    // stays in the sealed list, and the finish gate and the confirmation of the changed baseline deal with it.
    const known = new Set(baseline.items.map(item => item.id))
    const unknown = freezing ? mapping.unknown : [
      ...[...patchSources].flatMap(([id, list]) => list.filter(source => !known.has(source) && !(document.features.find(feature => feature.id === id)?.sources ?? []).includes(source)).map(source => ({ id: source, where: id }))),
      ...added.flatMap(feature => feature.sources.filter(source => !known.has(source)).map(source => ({ id: source, where: feature.id }))),
      ...exclusions.filter(entry => !known.has(entry.id.trim())).map(entry => ({ id: entry.id.trim(), where: 'excludeSources' })),
    ]
    if (unknown.length > 0) {
      return { refusal: { ok: false, code: SOURCE_CODES.unknown, message: `not in the baseline ${chain.sources.file}: ${unknown.slice(0, 20).map(entry => `${entry.id} (${entry.where})`).join(', ')}. Use only the ids the baseline lists.` } }
    }
    if (!freezing) return {}
    // F27: a note/ready-only checkpoint writes no features file, so entries in the file that are already covered by a
    // feature's sources stay listed there until some checkpoint rewrites the document. The freeze must judge the list
    // as it is actually on disk then (not the normalised copy above), otherwise an old unconfirmed exclusion would be
    // silently sealed. When this checkpoint writes features/exclusions, `excluded` is exactly the list that is written.
    const writesList = (Array.isArray(patches) && patches.length > 0) || added.length > 0 || exclusions.length > 0
    const persistedExcluded = writesList ? excluded : (Array.isArray(document.excludedSources) ? document.excludedSources : [])
    // F02: judged on the list as this checkpoint would leave it (the exclusions it adds included), not the file as it
    // was before the write; an exclusion added here is written, and the list is frozen only once a human confirms it.
    const pending = this.sourcesConfirmation(chain, baseline, { ...document, excludedSources: persistedExcluded })
    if (pending === 'exclusions') {
      return {
        defer: true,
        pending,
        message: `the items this chain does not deliver (${list(persistedExcluded.map(entry => entry.id))}) wait for a human to confirm the list in the relay panel; the list is frozen only after that. Keep preparing the list (features.json may still be edited) and checkpoint again when you are told the list is confirmed.`,
      }
    }
    if (pending === 'start' || pending === 'baseline') {
      if (!aboutFeatures) return { defer: true }
      return { refusal: { ok: false, code: SOURCE_CODES.unconfirmed, message: `the source baseline ${chain.sources.file} (set ${baseline.set}, ${baseline.items.length} items) waits for a human to confirm it in the relay panel; the list is frozen only after that. Keep preparing the list (features.json may still be edited) and checkpoint again when you are told the baseline is confirmed.` } }
    }
    if (unmapped.length > 0) {
      if (!aboutFeatures) return { defer: true }
      return { refusal: { ok: false, code: SOURCE_CODES.unmapped, message: `every baseline item needs a feature that lists it in "sources", or an entry in "excludedSources" with a reason; unmapped: ${list(unmapped)}. Map them in features.json and checkpoint again.` } }
    }
    // S2-2: the frozen list's exclusions, written by hand in features.json too, follow the same rule.
    const listed = exclusionIssues(persistedExcluded)
    if (listed.length > 0) {
      if (!aboutFeatures) return { defer: true }
      return { refusal: { ok: false, code: RELAY_CODES.invalid, message: `excludedSources: ${listed.join('; ')}. Fix them in features.json and checkpoint again.` } }
    }
    return {}
  },

  /**
   * G1 (review): whether a freeze outside a checkpoint (a handoff) may go ahead: the baseline is confirmed and every
   * item mapped. Chains without a baseline always may.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {boolean} true when the list may be frozen now.
   */
  sourcesAllowFreeze(chain, store) {
    const gate = this.sourcesCheckpoint(chain, store, { freezing: true, aboutFeatures: false })
    return gate.refusal === undefined && gate.defer !== true
  },

  /**
   * SB5: the finish blocker, or undefined when the chain has no baseline or nothing stands in the way.
   * @param {object} chain - chain record.
   * @param {object} document - normalized features.
   * @returns {{ kind: 'sources', message: string, items: Array<object> }|undefined} the blocker.
   */
  sourcesFinishBlocker(chain, document) {
    const loaded = this.baselineFor(chain)
    if (loaded === undefined) return undefined
    if (loaded.error !== undefined) {
      return { kind: 'sources', message: `The source baseline cannot be read: ${loaded.error.message}.`, items: [{ file: chain.sources.file }] }
    }
    const { baseline } = loaded
    const messages = []
    const items = []
    const { unmapped } = mappingIssues(baseline, document.features, document.excludedSources ?? [])
    if (unmapped.length > 0) {
      messages.push(`${unmapped.length} baseline items have no feature and no exclusion (${list(unmapped)}): append a feature with addFeatures and "sources", or exclude them with excludeSources and a reason.`)
      items.push(...unmapped.slice(0, 20).map(id => ({ id, issue: 'unmapped' })))
    }
    // R05a (M50): requirements a human handed to the head go into the baseline before the chain finishes.
    if (typeof chain.originGaps?.handedHash === 'string' && chain.originGaps.handedHash === baseline.hash) {
      messages.push(`A human handed requirements of the origin documents the baseline lacks to the head, and the baseline ${chain.sources.file} has not changed since: add each to it as an item (with "section"), map it to a feature or exclude it with a reason, and have a human confirm the changed baseline before finishing.`)
      items.push({ issue: 'origin-gaps-handed' })
    }
    const pending = this.sourcesConfirmation(chain, baseline, document)
    if (pending !== null) {
      const drift = baselineDrift(chain.sources?.confirmed?.items, baseline)
      const what = pending === 'exclusions'
        ? `the items this chain does not deliver (${list((document.excludedSources ?? []).map(entry => entry.id))})`
        : pending === 'baseline' ? `the baseline, which changed since it was confirmed (added: ${list(drift.added) || '-'}; removed: ${list(drift.removed) || '-'}; changed: ${list(drift.changed) || '-'})` : 'the baseline'
      messages.push(`A human confirms ${what} in the relay panel; only a human gets past this.`)
      items.push({ confirm: pending })
    }
    return messages.length === 0 ? undefined : { kind: 'sources', message: messages.join(' '), items }
  },

  /**
   * GitHub #51: a session proposes taking a source item off a feature that delivers it and excluding it instead (a
   * human decided it is done elsewhere, or not at all). A feature's sources only grow and a delivered item cannot be
   * excluded, so without this the only way was a hand edit of the sealed list: the proposal waits for a human.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} actor - proposing session.
   * @param {Array<object>} entries - { id, feature, reason, kind?, ref? }.
   * @returns {Array<string>} the keys proposed (`feature:id`).
   */
  proposeSourceRelease(chain, store, actor, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return []
    if (this.baselineFor(chain) === undefined) throw new RelayError(SOURCE_CODES.invalid, 'this chain has no source baseline; releaseSources needs one')
    const document = store.readFeatures(chain.chainId)
    const given = entries.map((entry) => {
      if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.feature !== 'string' || typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
        throw new RelayError(RELAY_CODES.invalid, 'each releaseSources entry needs id, feature and a non-empty reason')
      }
      const id = entry.id.trim()
      const feature = document?.features.find(item => item.id === entry.feature.trim())
      if (feature === undefined) throw new RelayError(RELAY_CODES.invalid, `releaseSources: feature ${entry.feature} does not exist`)
      if (!(feature.sources ?? []).includes(id)) throw new RelayError(RELAY_CODES.invalid, `releaseSources: ${feature.id} does not list ${id} in its sources`)
      return { id, feature: feature.id, reason: entry.reason.trim(), ...exclusionExtras(entry) }
    })
    const issues = exclusionIssues(given)
    if (issues.length > 0) throw new RelayError(RELAY_CODES.invalid, `releaseSources: ${issues.join('; ')}`)
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => {
      record.sourceReleases = { ...(record.sourceReleases ?? {}) }
      for (const entry of given) record.sourceReleases[`${entry.feature}:${entry.id}`] = { ...entry, by: actor, at }
    })
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'sources.release-proposed', actor, detail: { entries: given } })
    return given.map(entry => `${entry.feature}:${entry.id}`)
  },

  /**
   * GitHub #51: the open source releases of a chain, for the panel and the inbox.
   * @param {object} chain - chain record.
   * @returns {Array<{ key: string, id: string, feature: string, reason: string, kind?: string, ref?: string, by: string, at: string }>} the proposals.
   */
  sourceReleasesOf(chain) {
    return Object.entries(chain.sourceReleases ?? {}).filter(([, entry]) => entry !== null && typeof entry === 'object').map(([key, entry]) => ({ key, ...entry }))
  },

  /**
   * GitHub #51: a human approves or turns down a source release. Approved, the item leaves the feature's sources and
   * joins the exclusions; the exclusions count as confirmed when they were before (this approval confirms the one it
   * adds). The chain's current session and the proposing one are told either way.
   * @param {{ chainId: string, key: string, approve: boolean }} input - decision.
   * @returns {{ chainId: string, key: string, approved: boolean }} the result.
   */
  decideSourceRelease({ chainId, key, approve }) {
    if (typeof key !== 'string' || typeof approve !== 'boolean') throw new RelayError(RELAY_CODES.invalid, 'key (string) and approve (boolean) are required')
    const { chain, store } = this.findChain(chainId)
    this.assertUntampered(chain)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; the sources are settled before the review starts`)
    }
    const entry = chain.sourceReleases?.[key]
    if (entry === undefined || entry === null) throw new RelayError(RELAY_CODES.notFound, `no source release ${key}`)
    const exclusion = { id: entry.id, reason: entry.reason, ...exclusionExtras(entry) }
    let excluded = false
    let coveredByOthers = []
    if (approve) {
      const document = store.readFeatures(chain.chainId)
      if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
      const before = document.excludedSources ?? []
      const wasConfirmed = chain.sources?.confirmed != null && (before.length === 0 || chain.sources.confirmed.excludedHash === exclusionHash(before))
      const remaining = document.features.map(feature => (feature.id === entry.feature ? { ...feature, sources: (feature.sources ?? []).filter(id => id !== entry.id) } : feature))
      store.writeFeatures(chain.chainId, { ...document, features: remaining })
      coveredByOthers = remaining.filter(feature => (feature.sources ?? []).includes(entry.id)).map(feature => feature.id)
      // P27: another feature still delivers this item, so taking it off one feature does not exclude it. Only an item
      // nobody delivers any more joins excludedSources (and the confirmed exclusions count is updated only then).
      if (coveredByOthers.length === 0) {
        const after = store.excludeSources(chain.chainId, [exclusion])
        excluded = true
        if (wasConfirmed) {
          store.update(chain.chainId, (record) => {
            record.sources = { ...record.sources, confirmed: { ...record.sources.confirmed, excludedHash: exclusionHash(after), excluded: after.map(item => item.id) } }
          })
        }
      }
    }
    store.update(chain.chainId, (record) => {
      if (record.sourceReleases !== undefined) delete record.sourceReleases[key]
    })
    this.statusCache = null
    const now = new Date().toISOString()
    const where = exclusion.kind === 'deferred' ? ` (deferred to ${exclusion.ref})` : exclusion.kind === 'dropped' ? ' (dropped from the set)' : ''
    const line = approve
      ? excluded
        ? `a human took ${entry.id} off ${entry.feature} and excluded it${where}: ${entry.reason}`
        : `a human took ${entry.id} off ${entry.feature}; ${coveredByOthers.join(', ')} still delivers it, so it stays in this chain and is not excluded`
      : `a human kept ${entry.id} on ${entry.feature} (declined to exclude it${where})`
    this.record(store, chain.chainId, { kind: approve ? 'sources.released' : 'sources.release-declined', actor: 'human', detail: { ...exclusion, feature: entry.feature, ...(approve ? { excluded, ...(excluded ? {} : { coveredBy: coveredByOthers }) } : {}) } })
    store.appendLedger(chain.chainId, 'decisions', `- [${now}] ${line}`)
    store.appendProgress(chain.chainId, `- [${now}] ${line}\n`)
    const current = store.readChain(chain.chainId)
    if (current !== undefined) this.refreshSources(current, store)
    const text = approve
      ? excluded
        ? `The human approved: ${entry.id} is no longer a source of ${entry.feature} and is excluded${where}. ${entry.feature} is judged without it now.`
        : `The human approved: ${entry.id} is no longer a source of ${entry.feature}; ${coveredByOthers.join(', ')} still delivers it, so it is not excluded. ${entry.feature} is judged without it now.`
      : `The human turned down taking ${entry.id} off ${entry.feature}${where}: ${entry.feature} still delivers it.`
    for (const sessionId of new Set([chain.currentSessionId, entry.by])) {
      try {
        if (typeof sessionId === 'string') this.notifySession(sessionId, `<relay_sources_released>\n${text}\n</relay_sources_released>`)
      } catch (error) {
        this.warn(`could not tell ${sessionId} about the source release: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.nudgeFinish(chain.chainId, approve ? 'released a source' : 'kept a source')
    return { chainId: chain.chainId, key, approved: approve }
  },

  /**
   * SB3/SB5: a human confirms the baseline as it stands, and the "not in this chain" list with it. The baseline as
   * imported is confirmed at the start (`by: 'auto'`): a later change to it, or an exclusion, waits for a human.
   * @param {{ chainId: string, by?: 'human'|'auto' }} input - the chain; who confirms.
   * @returns {object} what was confirmed.
   */
  confirmSources({ chainId, by = 'human', seen }) {
    if (typeof chainId !== 'string' || chainId.length === 0) throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    const { chain, store } = this.findChain(chainId)
    this.assertUntampered(chain)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; the baseline is settled before the review starts`)
    }
    const loaded = this.baselineFor(chain)
    if (loaded === undefined) throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no source baseline`)
    if (loaded.error !== undefined) throw new RelayError(SOURCE_CODES.invalid, loaded.error.message)
    const { baseline } = loaded
    const document = store.readFeatures(chain.chainId)
    const excluded = document?.excludedSources ?? []
    // GitHub #82 H8: what is confirmed is the baseline and exclusions the pane showed (sourcesView `seen`).
    if (typeof seen === 'string' && seen !== `${baseline.hash}:${exclusionHash(excluded)}`) throw new RelayError(RELAY_CODES.invalid, `the source baseline of ${chain.chainId} changed since it was shown; look again before deciding`)
    const first = (chain.sources.confirmed ?? null) === null
    const confirmed = { hash: baseline.hash, items: itemHashes(baseline.items), origins: originHashes(chain.cwd, baseline), excludedHash: exclusionHash(excluded), excluded: excluded.map(entry => entry.id), at: new Date().toISOString() }
    store.update(chain.chainId, (record) => { record.sources = { ...record.sources, confirmed, doubted: null } })
    this.record(store, chain.chainId, { kind: 'sources.confirmed', actor: by === 'auto' ? 'system' : 'human', detail: { set: baseline.set, items: baseline.items.length, hash: baseline.hash, excluded: confirmed.excluded } })
    store.appendProgress(chain.chainId, `- [${confirmed.at}] ${by === 'auto' ? 'the plugin confirmed, at the start,' : 'a human confirmed'} the source baseline ${chain.sources.file} (set ${baseline.set}, ${baseline.items.length} items${excluded.length > 0 ? `; not in this chain: ${excluded.map(entry => entry.id).join(', ')}` : ''})\n`)
    this.statusCache = null
    const frozen = this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)
    if (first && !frozen && by !== 'auto') {
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      try {
        const next = chain.status === 'planning' ? 'then call relay_propose when the plan is ready' : 'and checkpoint the list now'
        this.notifyAgent(head, `<relay_sources_confirmed>\nChain ${chain.chainId}: a human confirmed the source baseline ${chain.sources.file} (${baseline.items.length} items). Map every item in features.json ("sources" on the features, "excludedSources" with a reason for what this chain does not do), ${next}.\n</relay_sources_confirmed>`)
      } catch (error) {
        this.warn(`could not tell the head of ${chain.chainId} the baseline is confirmed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      this.nudgeFinish(chain.chainId, 'confirmed the source baseline')
    }
    // GitHub #27: a list already mapped (a plan proposed before the confirmation) goes to its mapping review now.
    const mapping = frozen ? null : this.maybeStartMappingReview(chain.chainId)
    // DSH #6 L9: the head was told to checkpoint again once it hears of this; a mapping review under way tells it itself.
    if (!first && !frozen && by !== 'auto' && mapping?.status !== 'running') {
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      try {
        this.notifyAgent(head, `<relay_sources_confirmed>\nChain ${chain.chainId}: a human confirmed the source baseline and the items this chain does not deliver (${confirmed.excluded.join(', ') || 'none'}). ${chain.status === 'planning' ? 'Call relay_propose when the plan is ready' : 'Checkpoint the list again now'}.\n</relay_sources_confirmed>`)
      } catch (error) {
        this.warn(`could not tell the head of ${chain.chainId} the exclusions are confirmed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // S2-2: a drop counts from the confirmation on; the ledger other chains read says so at once.
    const current = store.readChain(chain.chainId)
    if (current !== undefined) this.refreshSources(current, store)
    return { chainId: chain.chainId, set: baseline.set, items: baseline.items.length, excluded: confirmed.excluded, confirmedAt: confirmed.at }
  },

  /**
   * SB7: compute where every item stands, write the ledger, and return the report line. Never throws.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} [document] - normalized features, read when absent.
   * @param {{ write?: boolean }} [options] - write: false only computes.
   * @returns {{ line: string, states: object, baseline: object }|{ line: string, error: string }|undefined} undefined without a baseline.
   */
  /**
   * GitHub #82 V13: the ledger of another chain of this workspace, computed from its sealed truth source when this Host
   * holds it; the file on disk otherwise (a chain of another machine).
   * @param {string} chainId - the other chain.
   * @param {object|undefined} disk - its ledger.json as read.
   * @returns {object|undefined} the ledger to count.
   */
  heldLedger(chainId, disk) {
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return disk
    }
    const { chain, store } = found
    const loaded = this.baselineFor(chain)
    if (loaded === undefined || loaded.error !== undefined) return undefined
    const features = store.readFeatures(chain.chainId) ?? { features: [] }
    const confirmed = chain.sources?.confirmed ?? null
    const states = sourceStates(loaded.baseline, features, { dropsConfirmed: confirmed !== null && confirmed.excludedHash === exclusionHash(features.excludedSources ?? []), doubted: chain.sources?.doubted?.ids ?? [] })
    return ledgerDocument(chain, loaded.baseline.set, states)
  },

  refreshSources(chain, store, document, { write = true, loaded: given } = {}) {
    const loaded = given ?? this.baselineFor(chain)
    if (loaded === undefined) return undefined
    if (loaded.error !== undefined) return { line: `Sources: the baseline ${chain.sources.file} cannot be read (${loaded.error.message})`, error: loaded.error.message }
    try {
      const features = document ?? store.readFeatures(chain.chainId) ?? { features: [] }
      // S2-2: a drop counts only once a human confirmed the exclusions as they stand.
      const confirmed = chain.sources?.confirmed ?? null
      const states = sourceStates(loaded.baseline, features, { dropsConfirmed: confirmed !== null && confirmed.excludedHash === exclusionHash(features.excludedSources ?? []), doubted: chain.sources?.doubted?.ids ?? [] })
      if (write) store.writeLedger(chain.chainId, ledgerDocument(chain, loaded.baseline.set, states))
      const aggregate = aggregateSet(store.truthDir, loaded.baseline.set, loaded.baseline, { chainId: chain.chainId, items: states.items }, { closed: this.closedRef(chain), ledgerOf: (id, disk) => this.heldLedger(id, disk) })
      const changedOrigins = originChangedPaths(chain.cwd, loaded.baseline, chain.sources?.confirmed?.origins)
      const origin = changedOrigins.length > 0 ? changedOrigins.join(', ') : null
      return { line: sourcesLine(loaded.baseline.set, states, aggregate, { origin }), states, baseline: loaded.baseline, aggregate, originChanged: changedOrigins.length > 0, originChangedPaths: changedOrigins }
    } catch (error) {
      this.warn(`could not refresh the source ledger of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  },

  /**
   * SB9: the chain's baseline for relay_status and the panel. Reads, never writes.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} document - normalized features.
   * @returns {object|null} the view, null without a baseline.
   */
  sourcesView(chain, store, document, computed) {
    let baseline
    let report = computed
    if (report === undefined) {
      const loaded = this.baselineFor(chain)
      if (loaded === undefined) return null
      if (loaded.error !== undefined) return { file: chain.sources.file, error: loaded.error.message, needsConfirm: null }
      baseline = loaded.baseline
      report = this.refreshSources(chain, store, document, { write: false, loaded })
    } else if (report.error !== undefined) {
      return { file: chain.sources.file, error: report.error, needsConfirm: null }
    } else if (report.baseline === undefined) {
      return null
    } else {
      baseline = report.baseline
    }
    const open = !['reviewing', 'awaiting_acceptance', 'done', 'failed'].includes(chain.status)
    const needsConfirm = open ? this.sourcesConfirmation(chain, baseline, document) : null
    return {
      file: baseline.file,
      set: baseline.set,
      total: baseline.items.length,
      counts: report?.states?.counts ?? null,
      remaining: report?.aggregate?.remaining?.length ?? null,
      line: report?.line ?? null,
      needsConfirm,
      confirmedAt: chain.sources.confirmed?.at ?? null,
      // S2-1: the source document changed since the baseline was generated (only said, never blocks).
      ...(report?.originChanged === true ? { originChanged: (report.originChangedPaths ?? []).join(', ') || baseline.origin?.path || '' } : {}),
      // What the confirmation is about, for the panel: every id with its pass bar, the exclusions, and what changed.
      ...(needsConfirm === null ? {} : {
        // GitHub #82 H8: handed back with the confirmation, which is refused when the baseline changed since.
        seen: `${baseline.hash}:${exclusionHash(document?.excludedSources ?? [])}`,
        items: baseline.items.map(item => ({ id: item.id, title: item.title, bar: item.bar })),
        excluded: document?.excludedSources ?? [],
        drift: needsConfirm === 'start' ? null : baselineDrift(chain.sources.confirmed?.items, baseline),
        origin: baseline.origin,
      }),
    }
  },

  /**
   * GitHub #50: whether the issues a deferred item's ref names are closed as done, by GitHub's last answer for this
   * chain's workspace (asked again in the background when old).
   * @param {object} chain - chain record.
   * @returns {(ref: string) => boolean} the test.
   */
  closedRef(chain) {
    return ref => this.issueStates?.closed(chain.cwd, ref) === true
  },

  /**
   * S2-5 (GitHub #27): the panel's plan view of the chain's set across chains. Reads, never writes.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} document - normalized features.
   * @returns {object|null} the plan, null without a readable baseline.
   */
  planView(chain, store, document, computed) {
    const report = computed ?? this.refreshSources(chain, store, document, { write: false })
    if (report?.states === undefined) return null
    try {
      const plan = setPlan(store.truthDir, report.baseline.set, report.baseline, { chainId: chain.chainId, title: chain.title ?? '', status: chain.status, items: report.states.items }, { closed: this.closedRef(chain), ledgerOf: (id, disk) => this.heldLedger(id, disk) })
      return { set: report.baseline.set, total: report.baseline.items.length, ...plan, ...(report.originChanged ? { originChanged: (report.originChangedPaths ?? []).join(', ') || report.baseline.origin?.path || '' } : {}) }
    } catch (error) {
      this.warn(`could not read the plan of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  },

  /**
   * SB6: the baseline items for prompts, by id.
   * @param {object} chain - chain record.
   * @returns {{ baseline: object, byId: Map<string, object>, excluded?: Array<object> }|undefined} undefined without a readable baseline.
   */
  sourcesForPrompt(chain) {
    const loaded = this.baselineFor(chain)
    if (loaded?.baseline === undefined) return undefined
    const changedOrigins = originChangedPaths(chain.cwd, loaded.baseline, chain.sources?.confirmed?.origins)
    return { file: chain.sources?.file, baseline: loaded.baseline, byId: new Map(loaded.baseline.items.map(item => [item.id, item])), originChanged: changedOrigins.length > 0, originChangedPaths: changedOrigins, sectionCheck: sectionGaps(chain.cwd, loaded.baseline) }
  },

  /**
   * SB8 (kadda run, chain e8304db4): whether the workspace's ignore rules keep this chain's ledger out of git. A chain
   * finished with commitTruth on and a root `.gitignore` of `.relay/*` committed nothing and said nothing.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {boolean} true when git ignores the ledger; false when it does not, or the workspace is not a repository.
   */
  ledgerIgnored(chain, store) {
    const cwd = store.cwd ?? chain.cwd
    const path = relative(cwd, join(store.truthDir, chain.chainId, 'ledger.json')).split('\\').join('/')
    const run = gitSpawnSync(['check-ignore', '-q', '--no-index', '--', path], { cwd, encoding: 'utf8' })
    return run.status === 0
  },

  /**
   * SB8: say, once in the progress note and the audit, that the ledger will not reach git.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {'start'|'finish'} when - when it was found.
   * @returns {string|undefined} the warning, when the ledger is ignored.
   */
  noteLedgerIgnored(chain, store, when) {
    if (chain.sources == null || !this.ledgerIgnored(chain, store)) return undefined
    const message = `the source ledger .relay/${chain.chainId}/ledger.json is excluded by the workspace's .gitignore, so ${when === 'start' ? 'it will not be committed when the chain ends' : 'it was not committed'}: let it through (for example ".relay/*", "!.relay/sets/", "!.relay/chain-*/", ".relay/chain-*/*", "!.relay/chain-*/ledger.json" in the root .gitignore), or other machines will not count this chain`
    try {
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] warning: ${message}\n`)
      this.record(store, chain.chainId, { kind: 'sources.ledger-ignored', actor: 'system', detail: { when } })
    } catch {
      /* the warning below still reaches the log */
    }
    this.warn(message)
    return message
  },

  /**
   * SB8: a workspace that does not commit its truth source still commits baselines and ledgers; its `.relay/.gitignore`
   * lets only those through. Lines already there are kept after the rules.
   * @param {import('./chain-store.js').ChainStore} store - the workspace's store.
   * @returns {void}
   */
  ensureLedgerGitignore(store) {
    const file = join(store.truthDir, '.gitignore')
    try {
      const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      if (LEDGER_ONLY_GITIGNORE.every((rule, index) => lines[lines.length - LEDGER_ONLY_GITIGNORE.length + index] === rule)) return
      // The person's own lines first: the rules come last, so none of those lines ignores a ledger or a baseline again.
      const rest = lines.filter(line => !LEDGER_ONLY_GITIGNORE.includes(line))
      store.writeTruthGitignore(`${[...rest, ...LEDGER_ONLY_GITIGNORE].join('\n')}\n`)
    } catch (error) {
      this.warn(`could not write ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}
