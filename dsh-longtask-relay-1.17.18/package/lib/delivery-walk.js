/**
 * DSH #8 Q2: the walk through what a finished chain delivered. A session a person starts from the panel walks the product
 * from its real entries and leaves its findings in a file; they are kept on the chain as drafts (`chain.walk`), and only
 * the ones a person confirms become defects (`reportDefect`), which the report over all chains counts.
 */
import { readFileSync, statSync } from 'node:fs'
import { RELAY_CODES, RelayError } from './chain-store.js'

const KINDS = ['no-entry', 'no-effect', 'broken-chain', 'fake-path', 'other']
const MAX_BYTES = 512 * 1024
const MAX_ITEMS = 100
const MAX_TEXT = 1000

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/** A text of the file, cut where it is too long: an hour's walk is not thrown away for one long sentence. */
export const cut = (value, max = MAX_TEXT) => {
  const said = typeof value === 'string' ? value.trim() : ''
  return said.length > max ? `${said.slice(0, max - 1)}…` : said
}

/**
 * Read the result file a follow-up session was asked for.
 * @param {string} file - the path the session was given.
 * @param {Array<string>} lists - the keys that must hold a list.
 * @returns {{ parsed: object } | { issue: string }} its content; or why it cannot be used.
 */
export function readResultFile(file, lists) {
  let parsed
  try {
    const { size } = statSync(file)
    if (size > MAX_BYTES) return { issue: `结果文件有 ${Math.ceil(size / 1024)} KB，超过 ${MAX_BYTES / 1024} KB` }
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    return { issue: error?.code === 'ENOENT' ? '会话结束了，但没有写结果文件' : `结果文件读不了：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!isObject(parsed) || parsed.version !== 1) return { issue: '结果文件不是约定的格式（要有 version: 1）' }
  for (const key of lists) if (!Array.isArray(parsed[key])) return { issue: `结果文件里没有 ${key} 列表` }
  for (const key of lists) if (parsed[key].length > MAX_ITEMS) return { issue: `${key} 有 ${parsed[key].length} 条，超过 ${MAX_ITEMS} 条` }
  return { parsed }
}

/**
 * Read what a walk left.
 * @param {string} file - the path the session was given.
 * @returns {{ walk: object } | { issue: string }} the findings as drafts W1, W2, ... ; or why the file cannot be used.
 */
export function readWalk(file) {
  const read = readResultFile(file, ['checked', 'findings'])
  if (read.issue !== undefined) return read
  const { parsed } = read
  const notChecked = Array.isArray(parsed.notChecked) ? parsed.notChecked : []
  if (notChecked.length > MAX_ITEMS) return { issue: `notChecked 有 ${notChecked.length} 条，超过 ${MAX_ITEMS} 条` }
  // A walk that walked nothing and found nothing says nothing about the delivery.
  if (parsed.checked.length === 0 && parsed.findings.length === 0) return { issue: '结果文件里一条旅程都没走' }
  const bad = parsed.findings.findIndex(item => !isObject(item) || cut(item.what) === '' || !KINDS.includes(item.kind))
  if (bad >= 0) return { issue: `第 ${bad + 1} 条问题缺 what，或 kind 不是 ${KINDS.join('、')} 之一` }
  const how = value => (value === 'ran' ? 'ran' : 'read')
  return {
    walk: {
      summary: cut(parsed.summary),
      checked: parsed.checked.filter(isObject).map(item => ({ journey: cut(item.journey), how: how(item.how), result: cut(item.result) })),
      notChecked: notChecked.filter(isObject).map(item => ({ journey: cut(item.journey), why: cut(item.why) })),
      findings: parsed.findings.map((item, at) => ({
        id: `W${at + 1}`,
        what: cut(item.what),
        ...(cut(item.feature, 100) === '' ? {} : { feature: cut(item.feature, 100) }),
        kind: item.kind,
        steps: cut(item.steps),
        evidence: cut(item.evidence),
        confidence: how(item.confidence),
      })),
    },
  }
}

export const walkMethods = {
  /**
   * A walk ended: keep its findings on the chain as drafts. Asked again for the same file it leaves what is kept, so
   * a decision already taken stays.
   * @param {{ chainId: string, sessionId: string, resultFile: string }} run - the walk's run.
   * @returns {string|undefined} why its result cannot be used.
   */
  collectWalk({ chainId, sessionId, resultFile }) {
    const read = readWalk(resultFile)
    if (read.issue !== undefined) return read.issue
    const { chain, store } = this.findChain(chainId)
    if (chain.walk?.resultFile === resultFile) return undefined
    const known = new Set((store.readFeatures(chainId)?.features ?? []).map(feature => feature.id))
    for (const finding of read.walk.findings) if (finding.feature !== undefined && !known.has(finding.feature)) delete finding.feature
    store.update(chainId, (record) => { record.walk = { at: new Date().toISOString(), sessionId, resultFile, ...read.walk } })
    const ran = read.walk.checked.filter(item => item.how === 'ran').length
    this.record(store, chainId, { kind: 'walk.collected', actor: sessionId, detail: { checked: read.walk.checked.length, ran, notChecked: read.walk.notChecked.length, findings: read.walk.findings.length } })
    this.statusCache = null
    return undefined
  },

  /** The code changed between the start and the end of the walk: its findings may be about code that is gone. */
  noteWalkMoved(chainId, resultFile) {
    const { store } = this.findChain(chainId)
    store.update(chainId, (record) => { if (record.walk?.resultFile === resultFile) record.walk.codeMoved = true })
    this.statusCache = null
  },

  /**
   * A person decides one finding of the walk.
   * @param {{ chainId: string, id: string, defect: boolean, at: string, by?: string }} input - the finding, whether it
   *   is a defect, and the walk it was shown from (`at`).
   * @returns {{ ok: true, chainId: string, id: string, defect?: string }} the defect it was registered as.
   */
  decideWalkFinding({ chainId, id, defect, at, by = 'pane' }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.walk == null || chain.walk.at !== at) throw new RelayError('stale_context', '走查结果已经更新，刷新后再决定')
    const finding = chain.walk.findings.find(item => item.id === id)
    if (finding === undefined) throw new RelayError(RELAY_CODES.notFound, `走查结果里没有 ${id}`)
    if (finding.decision !== undefined) throw new RelayError(RELAY_CODES.invalid, `${id} 已经${finding.decision.defect === null ? '标为不是问题' : `登记为 ${finding.decision.defect}`}`)
    // Registered first: cut off in between, the next press finds the same defect again instead of losing it.
    const registered = defect === true ? this.reportDefect(chain, store, finding.what, by, { ...(finding.feature === undefined ? {} : { feature: finding.feature }), kind: finding.kind, walk: id }).id : null
    store.update(chainId, (record) => {
      const own = record.walk?.at === at ? record.walk.findings.find(item => item.id === id) : undefined
      if (own !== undefined) own.decision = { defect: registered, by, at: new Date().toISOString() }
    })
    if (registered === null) this.record(store, chainId, { kind: 'walk.dismissed', actor: by, detail: { id, what: finding.what } })
    this.statusCache = null
    return { ok: true, chainId, id, ...(registered === null ? {} : { defect: registered }) }
  },
}
