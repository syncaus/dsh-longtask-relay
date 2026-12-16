/**
 * SB (GitHub #26): the source baseline of a chain — the requirement as written, item by item, that the feature list
 * has to account for. The project writes it (any script, any format it keeps); the plugin only reads the file, checks
 * that every item has somewhere to go, hands the original text and pass bar to the sessions and reviewers, and keeps
 * the per-item ledger. Spec: docs/specs/2026-12-10-source-baseline-spec.md.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { RelayError } from './chain-store.js'

export const SOURCE_CODES = Object.freeze({
  invalid: 'sources_invalid',
  unconfirmed: 'sources_unconfirmed',
  unmapped: 'sources_unmapped',
  unknown: 'sources_unknown',
})

/** Ledger file each chain keeps in its own directory. */
export const LEDGER_FILE = 'ledger.json'

/**
 * Rank of a status when several chains of one set report the same item. S2-2: an item another chain is still building
 * (open) outranks one a chain dropped, so it still counts as remaining; a dropped one outranks one passed on elsewhere.
 */
const RANK = { done: 5, closed: 5, partial: 4, open: 3, dropped: 2, deferred: 1, excluded: 1, unmapped: 0 }

/** GitHub #50: a deferred item whose ref names issues all closed as done counts as done elsewhere ('closed'). */
const settled = (status, ref, closed) => (status === 'deferred' && typeof ref === 'string' && closed(ref) ? 'closed' : status)

/** S2-2 (GitHub #27): what an exclusion is: deferred, done somewhere else (`ref` says where); dropped, not done by the set at all. */
export const EXCLUSION_KINDS = Object.freeze(['deferred', 'dropped'])

/**
 * S2-2: what is wrong with an exclusion list: an unknown kind, or a deferred item that does not say where it goes.
 * An entry without a kind is one written before kinds existed and stays valid.
 * @param {Array<{ id: string, kind?: string, ref?: string }>} excluded - exclusions.
 * @returns {Array<string>} one message per bad entry.
 */
export function exclusionIssues(excluded) {
  const issues = []
  for (const entry of excluded ?? []) {
    if (entry.kind === undefined) continue
    if (!EXCLUSION_KINDS.includes(entry.kind)) issues.push(`${entry.id}: kind must be deferred or dropped, not ${JSON.stringify(entry.kind)}`)
    else if (entry.kind === 'deferred' && !(typeof entry.ref === 'string' && entry.ref.trim().length > 0)) issues.push(`${entry.id}: a deferred item needs "ref", where it is done instead (a chain, an issue, a document)`)
  }
  return issues
}

const ID_PATTERN = /^[^\s[\]]{1,64}$/

const sha256 = text => createHash('sha256').update(text).digest('hex')

/**
 * Items of the markdown convention: `- [A2] title`, then indented lines of original text; an indented line that starts
 * with `bar:` or `通过线:` is the pass bar.
 * @param {string} text - file content.
 * @returns {Array<{ id: string, title: string, text: string, bar: string }>} items in file order.
 */
function parseMarkdown(text) {
  const items = []
  let current
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s{0,3}[-*]\s+\[([^\]]*)\]\s*(.*)$/.exec(line)
    if (head !== null) {
      current = { id: head[1].trim(), title: head[2].trim(), text: [], bar: '' }
      items.push(current)
      continue
    }
    if (current === undefined) continue
    if (line.trim().length === 0) continue
    if (!/^\s/.test(line)) {
      current = undefined
      continue
    }
    const body = line.trim()
    const bar = /^(?:bar|通过线)\s*[:：]\s*(.*)$/i.exec(body)
    if (bar !== null) current.bar = [current.bar, bar[1].trim()].filter(Boolean).join(' ')
    else current.text.push(body)
  }
  return items.map(item => ({ ...item, text: item.text.join('\n') }))
}

/**
 * Read and check a baseline file. Every failure is a refusal: an empty, duplicated or unreadable baseline would let a
 * chain pass a gate that checks nothing.
 * @param {string} cwd - workspace the path is relative to.
 * @param {string} file - path of the baseline file, inside the workspace.
 * @returns {{ set: string, file: string, origin: { path: string, sha256: string|null }|null, items: Array<{ id: string, title: string, text: string, bar: string }>, hash: string }} the baseline.
 */
export function loadBaseline(cwd, file) {
  if (typeof file !== 'string' || file.trim().length === 0) throw new RelayError(SOURCE_CODES.invalid, 'sources must name a baseline file')
  const absolute = resolve(cwd, file.trim())
  const rel = relative(cwd, absolute)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${file} must be inside the workspace ${cwd}`)
  }
  if (!existsSync(absolute)) throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} does not exist`)
  let text
  try {
    text = readFileSync(absolute, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    throw new RelayError(SOURCE_CODES.invalid, `cannot read the baseline file ${rel}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let set
  let origin = null
  let raw
  if (extname(absolute).toLowerCase() === '.md') {
    set = basename(absolute, extname(absolute))
    raw = parseMarkdown(text)
  } else {
    let document
    try {
      document = JSON.parse(text)
    } catch (error) {
      throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (document === null || typeof document !== 'object' || !Array.isArray(document.items)) {
      throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} needs {"set": "...", "items": [...]}`)
    }
    set = typeof document.set === 'string' ? document.set.trim() : ''
    raw = document.items.map(item => (item !== null && typeof item === 'object' ? item : {}))
    if (document.origin !== null && typeof document.origin === 'object' && typeof document.origin.path === 'string' && document.origin.path.trim().length > 0) {
      origin = { path: document.origin.path.trim(), sha256: typeof document.origin.sha256 === 'string' ? document.origin.sha256 : null }
    }
  }
  if (set.length === 0) throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} has no set name`)
  if (raw.length === 0) throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} has no items; a baseline of nothing proves nothing`)
  const seen = new Set()
  const items = raw.map((item, index) => {
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!ID_PATTERN.test(id)) throw new RelayError(SOURCE_CODES.invalid, `item ${index + 1} of ${rel} has an invalid id ${JSON.stringify(item.id ?? null)} (non-empty, no spaces or brackets, at most 64 characters)`)
    if (seen.has(id)) throw new RelayError(SOURCE_CODES.invalid, `the baseline file ${rel} repeats the id ${id}`)
    seen.add(id)
    const str = value => (typeof value === 'string' ? value.trim() : '')
    return { id, title: str(item.title), text: str(item.text), bar: str(item.bar) }
  })
  return { set, file: rel.split('\\').join('/'), origin, items, hash: baselineHash(items) }
}

/**
 * S2-1 (GitHub #27): whether the document the baseline was generated from changed since: its sha256 now differs from the
 * one the baseline records. Unknown (no recorded hash, the document gone or unreadable) reads as unchanged: nothing to say.
 * The hash of the text with CRLF line endings made LF counts as well: a checkout on another platform is no change.
 * @param {string} cwd - workspace the origin path is relative to.
 * @param {{ origin: { path: string, sha256: string|null }|null }} baseline - the baseline.
 * @returns {boolean} true when the document is there and its hash differs.
 */
export function originChanged(cwd, baseline) {
  const origin = baseline?.origin
  if (origin == null || typeof origin.sha256 !== 'string' || origin.sha256.trim().length === 0) return false
  try {
    const bytes = readFileSync(resolve(cwd, origin.path))
    const recorded = origin.sha256.trim().toLowerCase()
    return sha256(bytes) !== recorded && sha256(bytes.toString('utf8').replace(/\r\n/g, '\n')) !== recorded
  } catch {
    return false
  }
}

/**
 * Hash of what a human confirms: every item's id, title, original text and pass bar, in order.
 * @param {Array<{ id: string, title: string, text: string, bar: string }>} items - baseline items.
 * @returns {string} sha256.
 */
export function baselineHash(items) {
  return sha256(JSON.stringify(items.map(item => [item.id, item.title, item.text, item.bar])))
}

/**
 * Per-item hashes, kept with a confirmation so a later change can be named item by item.
 * @param {Array<object>} items - baseline items.
 * @returns {Record<string, string>} id → sha256.
 */
export function itemHashes(items) {
  return Object.fromEntries(items.map(item => [item.id, baselineHash([item])]))
}

/**
 * Hash of the "not in this chain" list a human confirms.
 * @param {Array<{ id: string, reason: string }>} excluded - exclusions.
 * @returns {string} sha256.
 */
export function exclusionHash(excluded) {
  // S2-2: kind and ref count once given; an entry without them hashes as before, so a confirmed list stays confirmed.
  const fields = entry => (entry.kind === undefined && entry.ref === undefined ? [entry.id, entry.reason] : [entry.id, entry.reason, entry.kind ?? '', entry.ref ?? ''])
  return sha256(JSON.stringify((excluded ?? []).map(fields).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))))
}

/**
 * Which baseline items have nowhere to go, and which ids the list names that the baseline does not have.
 * @param {{ items: Array<{ id: string }> }} baseline - the baseline.
 * @param {Array<{ id: string, sources?: Array<string> }>} features - feature list.
 * @param {Array<{ id: string }>} excluded - exclusions.
 * @returns {{ unmapped: Array<string>, unknown: Array<{ id: string, where: string }> }} the gaps.
 */
export function mappingIssues(baseline, features, excluded) {
  const known = new Set(baseline.items.map(item => item.id))
  const mapped = new Set()
  const unknown = []
  for (const feature of features) {
    for (const id of feature.sources ?? []) {
      if (known.has(id)) mapped.add(id)
      else unknown.push({ id, where: feature.id })
    }
  }
  for (const entry of excluded ?? []) {
    if (known.has(entry.id)) mapped.add(entry.id)
    else unknown.push({ id: entry.id, where: 'excludedSources' })
  }
  return { unmapped: baseline.items.map(item => item.id).filter(id => !mapped.has(id)), unknown }
}

/**
 * Where each baseline item stands in this chain, computed from the features (never written by a model).
 * done: every feature covering it passes with full coverage; partial: they pass, some not full (never counted done);
 * open: one does not pass yet; deferred / dropped / excluded (no kind given) / unmapped: no feature covers it.
 * S2-2: a dropped item reads as excluded until a human confirmed the exclusion list as it stands (`dropsConfirmed`):
 * only then does the set stop counting it as remaining.
 * @param {{ items: Array<{ id: string, title: string }> }} baseline - the baseline.
 * @param {{ features: Array<object>, excludedSources?: Array<{ id: string, reason: string, kind?: string, ref?: string }> }} document - normalized features.
 * @param {{ dropsConfirmed?: boolean, doubted?: Array<string> }} [options] - whether a human confirmed the exclusions as
 *   they stand; the drops the final review doubted since (they read as excluded until a human decides again).
 * @returns {{ items: Array<{ id: string, title: string, status: string, features: Array<string>, reason?: string, kind?: string, ref?: string }>, counts: Record<string, number>, total: number }} states.
 */
export function sourceStates(baseline, document, { dropsConfirmed = false, doubted = [] } = {}) {
  const excluded = new Map((document?.excludedSources ?? []).map(entry => [entry.id, entry]))
  const counts = { done: 0, partial: 0, open: 0, deferred: 0, dropped: 0, excluded: 0, unmapped: 0 }
  const items = baseline.items.map((item) => {
    const covering = (document?.features ?? []).filter(feature => (feature.sources ?? []).includes(item.id))
    const exclusion = excluded.get(item.id)
    let status
    if (covering.length > 0) status = covering.some(feature => !feature.passes) ? 'open' : covering.every(feature => feature.coverage === 'full') ? 'done' : 'partial'
    else if (exclusion === undefined) status = 'unmapped'
    else status = exclusion.kind === 'deferred' ? 'deferred' : exclusion.kind === 'dropped' && dropsConfirmed && !doubted.includes(item.id) ? 'dropped' : 'excluded'
    counts[status] += 1
    const why = covering.length === 0 && exclusion !== undefined
      ? { reason: exclusion.reason, ...(exclusion.kind !== undefined ? { kind: exclusion.kind } : {}), ...(exclusion.ref !== undefined ? { ref: exclusion.ref } : {}) }
      : {}
    return { id: item.id, title: item.title, status, features: covering.map(feature => feature.id), ...why }
  })
  return { items, counts, total: items.length }
}

/**
 * How the baseline differs from what a human last confirmed.
 * @param {Record<string, string>|undefined} confirmed - id → hash at the confirmation.
 * @param {{ items: Array<object> }} baseline - the baseline now.
 * @returns {{ added: Array<string>, removed: Array<string>, changed: Array<string> }} the differences.
 */
export function baselineDrift(confirmed, baseline) {
  const now = itemHashes(baseline.items)
  const before = confirmed ?? {}
  return {
    added: Object.keys(now).filter(id => before[id] === undefined),
    removed: Object.keys(before).filter(id => now[id] === undefined),
    changed: Object.keys(now).filter(id => before[id] !== undefined && before[id] !== now[id]),
  }
}

/**
 * GitHub #82 V13: another chain's ledger: `ledgerOf` answers for a chain this relayd holds (from its sealed truth
 * source, not the file a session can write); the file stands for the rest (chains of other machines, which is what it
 * is committed for).
 * @returns {object|undefined} the ledger, or undefined.
 */
function readLedger(truthDir, name, ledgerOf) {
  let disk
  try {
    disk = JSON.parse(readFileSync(join(truthDir, name, LEDGER_FILE), 'utf8'))
  } catch {
    disk = undefined
  }
  return ledgerOf(name, disk)
}

/**
 * The whole set across chains: every `chain-* /ledger.json` under the truth directory with the same set, this chain's
 * own states taking the place of its file. The item universe is the current baseline. Scans directories rather than
 * index.json, which two machines both write.
 * @param {string} truthDir - the workspace's truth directory.
 * @param {string} set - set name.
 * @param {{ items: Array<{ id: string }> }} baseline - the baseline now.
 * @param {{ chainId: string, items: Array<{ id: string, status: string, ref?: string }> }} own - this chain and its states.
 * @param {{ closed?: (ref: string) => boolean }} [options] - closed: whether the issues a deferred item's ref names are
 *   closed as done (GitHub #50); such an item is done elsewhere.
 * @returns {{ remaining: Array<string>, closed: Array<string>, chains: number }} items no chain has done, the deferred
 *   ones done elsewhere, and how many chains reported.
 */
export function aggregateSet(truthDir, set, baseline, own, { closed = () => false, ledgerOf = (_chainId, disk) => disk } = {}) {
  const best = new Map()
  const take = (id, said, ref) => {
    const status = settled(said, ref, closed)
    if ((RANK[status] ?? -1) > (RANK[best.get(id)] ?? -1)) best.set(id, status)
  }
  for (const item of own.items) take(item.id, item.status, item.ref)
  let chains = 1
  let entries = []
  try {
    entries = readdirSync(truthDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('chain-') || entry.name === own.chainId) continue
    const ledger = readLedger(truthDir, entry.name, ledgerOf)
    if (ledger?.set !== set || !Array.isArray(ledger.items)) continue
    chains += 1
    for (const item of ledger.items) if (typeof item?.id === 'string') take(item.id, item.status, item.ref)
  }
  // S2-2: a confirmed drop leaves the set's remaining work; anything else not done (here or elsewhere) stays in it.
  const ids = baseline.items.map(item => item.id)
  return { remaining: ids.filter(id => !['done', 'dropped', 'closed'].includes(best.get(id))), closed: ids.filter(id => best.get(id) === 'closed'), chains }
}

/**
 * S2-5 (GitHub #27): the set across chains, item by item, for the panel's plan view: each item's best status (the rule
 * aggregateSet counts by) and every chain's word on it. Same sources as aggregateSet: every `chain-* /ledger.json`
 * under the truth directory with this set, this chain's own states in place of its file; the current baseline is the
 * item universe, so an item a ledger names that the baseline dropped is left out.
 * @param {string} truthDir - the workspace's truth directory.
 * @param {string} set - set name.
 * @param {{ items: Array<{ id: string, title: string }> }} baseline - the baseline now.
 * @param {{ chainId: string, title: string, status: string, items: Array<object> }} own - this chain and its states.
 * @param {{ closed?: (ref: string) => boolean }} [options] - as for aggregateSet.
 * @returns {{ items: Array<{ id: string, title: string, best: string, chains: Array<object> }>, counts: Record<string, number>, chains: number, remaining: number }} the plan.
 */
export function setPlan(truthDir, set, baseline, own, { closed = () => false, ledgerOf = (_chainId, disk) => disk } = {}) {
  const reports = [{ chainId: own.chainId, title: own.title ?? '', chainStatus: own.status, items: own.items }]
  let entries = []
  try {
    entries = readdirSync(truthDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('chain-') || entry.name === own.chainId) continue
    const ledger = readLedger(truthDir, entry.name, ledgerOf)
    if (ledger?.set !== set || !Array.isArray(ledger.items)) continue
    reports.push({ chainId: typeof ledger.chainId === 'string' ? ledger.chainId : entry.name, title: typeof ledger.title === 'string' ? ledger.title : '', chainStatus: typeof ledger.status === 'string' ? ledger.status : '', items: ledger.items })
  }
  const counts = { done: 0, closed: 0, partial: 0, open: 0, dropped: 0, deferred: 0, excluded: 0, unmapped: 0 }
  const items = baseline.items.map((item) => {
    const chains = []
    for (const report of reports) {
      const said = report.items.find(entry => entry?.id === item.id)
      if (said === undefined || typeof said.status !== 'string' || RANK[said.status] === undefined) continue
      chains.push({ chainId: report.chainId, title: report.title, chainStatus: report.chainStatus, status: settled(said.status, said.ref, closed), ...(typeof said.ref === 'string' ? { ref: said.ref } : {}), ...(typeof said.reason === 'string' ? { reason: said.reason } : {}) })
    }
    const best = chains.reduce((top, entry) => (RANK[entry.status] > RANK[top] ? entry.status : top), 'unmapped')
    counts[best] += 1
    return { id: item.id, title: item.title, best, chains }
  })
  return { items, counts, chains: reports.length, remaining: items.filter(item => !['done', 'dropped', 'closed'].includes(item.best)).length }
}

/**
 * The one line every report carries: this chain's counts and what the whole set still lacks.
 * @param {string} set - set name.
 * @param {{ counts: Record<string, number>, total: number, items: Array<{ id: string, status: string }> }} states - this chain.
 * @param {{ remaining: Array<string>, chains: number }} aggregate - the set.
 * @param {{ origin?: string|null }} [options] - origin: the source document's path when it changed since the baseline (S2-1).
 * @returns {string} the line.
 */
export function sourcesLine(set, states, aggregate, { origin = null } = {}) {
  const { counts, total } = states
  const unmapped = states.items.filter(item => item.status === 'unmapped').map(item => item.id)
  const list = ids => `${ids.slice(0, 15).join(', ')}${ids.length > 15 ? ` and ${ids.length - 15} more` : ''}`
  const kinds = `${counts.deferred > 0 ? `, deferred ${counts.deferred}` : ''}${counts.dropped > 0 ? `, dropped ${counts.dropped}` : ''}`
  return `Sources (set ${set}): this chain done ${counts.done}/${total} (partial ${counts.partial}, open ${counts.open}, excluded ${counts.excluded}${kinds}, unmapped ${counts.unmapped}${unmapped.length > 0 ? `: ${list(unmapped)}` : ''}); `
    + `set ${set} across ${aggregate.chains} chain(s) still lacks ${aggregate.remaining.length}${aggregate.remaining.length > 0 ? `: ${list(aggregate.remaining)}` : ''}`
    + ((aggregate.closed ?? []).length > 0 ? ` (done elsewhere, their issues closed: ${list(aggregate.closed)})` : '')
    + (origin === null ? '' : `; the source document ${origin} changed since the baseline was generated: it may hold requirements the baseline lacks`)
}

/**
 * The ledger file this chain commits: per item, what the plugin computed.
 * @param {object} chain - chain record.
 * @param {string} set - set name.
 * @param {{ items: Array<object> }} states - this chain's states.
 * @returns {object} the ledger document.
 */
export function ledgerDocument(chain, set, states) {
  return {
    version: 1,
    set,
    chainId: chain.chainId,
    title: chain.title ?? '',
    status: chain.status,
    updatedAt: new Date().toISOString(),
    items: states.items.map(item => ({ id: item.id, status: item.status, features: item.features, ...(item.reason !== undefined ? { reason: item.reason } : {}), ...(item.ref !== undefined ? { ref: item.ref } : {}) })),
  }
}

/** `.relay/.gitignore` of a workspace that does not commit its truth source: only baselines and ledgers travel. */
export const LEDGER_ONLY_GITIGNORE = ['*', '!.gitignore', '!sets/', '!sets/**', '!chain-*/', 'chain-*/*', `!chain-*/${LEDGER_FILE}`]
