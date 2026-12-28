/**
 * GitHub #104: what the design documents hold and the feature list does not. A chain whose objective or SPEC.md names
 * documents of the workspace but has no source baseline waits for a human to confirm that it goes without one before
 * its list is frozen; the requirements of a baseline's origin documents that the baseline left out (headings no item
 * comes from, and what the mapping and final reviews find) go to a human as a to-do of their own. engine.js installs
 * these methods on RelayEngine.prototype, so `this` is the engine. Import lib/engine.js, never this module on its own.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { relayMessage } from './engine.js'
import { sectionGaps } from './sources.js'

/**
 * Working documents (a backlog, todo list, issue list, checklist, progress notes, logs) and instruction files: named in
 * an objective, they are not where its requirements come from. Recognised as whole words in a file name or a directory
 * name (README.zh.md, docs/TODO.md, docs/backlog/), in any case.
 */
const WORKING_WORDS = new Set(['backlog', 'backlogs', 'todo', 'todos', 'issue', 'issues', 'checklist', 'checklists', 'progress', 'note', 'notes', 'log', 'logs', 'readme', 'readmes'])
/** Instruction files (CLAUDE.md, AGENTS.md, ...) and logs: never design documents. */
const INSTRUCTION_WORDS = new Set(['claude', 'codex', 'agents', 'gemini', 'changelog', 'cursorrules', 'copilot', 'instructions'])
/** A name that also says what kind of design document it is (progress-bar-spec.md, task-queue-design.md) stays one. */
const DESIGN_WORDS = new Set(['design', 'designs', 'spec', 'specs', 'specification', 'specifications', 'prd', 'prds', 'srs', 'architecture', 'rfc', 'rfcs', 'requirement', 'requirements'])

/** The lowercase words of a file or directory name, split at punctuation and camelCase. */
function nameWords(name) {
  return String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

/** Whether a single file or directory name is a working document or an instruction file. */
function workingName(name) {
  const words = nameWords(name)
  if (words.some(word => DESIGN_WORDS.has(word))) return false
  return words.some(word => WORKING_WORDS.has(word) || INSTRUCTION_WORDS.has(word))
}

/**
 * F06 / README 1.11.1: whether a workspace-relative path names a working document (or lives in a working-document
 * directory) rather than a design document: backlog, todo, issue, checklist, progress, notes, log, readme and
 * instruction documents, by whole word in the file name or any directory name.
 * @param {string} relPath - workspace-relative path, `/` or `\` separated.
 * @returns {boolean} true when it is not a design document.
 */
export function notDesignDocument(relPath) {
  const segments = String(relPath ?? '').split(/[\\/]+/).filter(segment => segment.length > 0 && segment !== '.')
  if (segments.length === 0) return false
  // DSH #6 B3: a file that says it is a design is one wherever it lies (docs/issue-tracker/design.md).
  if (DOCUMENT.test(segments.at(-1)) && nameWords(segments.at(-1).replace(/\.[^.]+$/, '')).some(word => DESIGN_WORDS.has(word))) return false
  for (const dir of segments.slice(0, -1)) if (workingName(dir)) return true
  return workingName(segments[segments.length - 1].replace(/\.[^./\\]+$/, ''))
}

/** Gaps kept on a chain; more are counted, not listed. */
export const ORIGIN_GAPS_MAX = 60

/** GitHub #110 A6: what counts as a design document by its name. */
const DOCUMENT = /\.(?:md|markdown|rst|adoc|docx?|pdf)$/i
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/

/** GitHub #110 A6: a folder counts when it holds a design document of its own (not only a README or other working note). */
export function holdsDocuments(folder) {
  try {
    return readdirSync(folder).some(name => DOCUMENT.test(name) && !notDesignDocument(name))
  } catch {
    return false
  }
}

/**
 * GitHub #104: the documents of the workspace a text names by path (a file with a document extension, or a folder
 * written with a trailing slash that holds documents), outside the truth directory. GitHub #110 A6: a path written
 * against Chinese text (`按docs/PRD.md实现`) is found too: inside a run of path characters, every place where the
 * script changes may start it, and the longest that exists wins.
 * @param {string} cwd - workspace.
 * @param {string} text - objective, SPEC.md, ...
 * @returns {string[]} workspace-relative paths, `/`-separated, in the order first named.
 */
export function namedDocuments(cwd, text) {
  const found = []
  for (const run of String(text ?? '').matchAll(/[\w.\-/\\\u3400-\u9fff\uf900-\ufaff]+/g)) {
    const word = run[0]
    // Where a path may end: after a document extension or a slash, not inside a longer ASCII word.
    const ends = []
    for (const match of word.matchAll(/\.(?:md|markdown|rst|adoc|docx?|pdf)(?![\w/\\])|[/\\](?![\w.\-])/gi)) ends.push(match.index + match[0].length)
    if (ends.length === 0) continue
    // Where it may start: the run's start, and wherever Chinese text meets the rest.
    const starts = [0]
    for (let at = 1; at < word.length; at += 1) if (CJK.test(word[at - 1]) !== CJK.test(word[at])) starts.push(at)
    const hits = []
    for (const endAt of ends) {
      for (const startAt of starts.filter(at => at < endAt - 1)) {
        const token = word.slice(startAt, endAt)
        const folder = /[/\\]$/.test(token)
        if (!folder && !DOCUMENT.test(token)) continue
        const absolute = resolve(cwd, token)
        const rel = relative(cwd, absolute)
        if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) continue
        const path = rel.split('\\').join('/')
        if (path === '.relay' || path.startsWith('.relay/') || notDesignDocument(path)) continue
        try {
          if (!existsSync(absolute) || statSync(absolute).isDirectory() !== folder) continue
        } catch {
          continue
        }
        if (folder && !holdsDocuments(absolute)) continue
        hits.push({ startAt, folder, shown: folder ? `${path}/` : path })
        break
      }
    }
    // A folder is only the start of a document named after it (`docs/登录.md`): the document counts, not the folder.
    for (const hit of hits) {
      if (hit.folder && hits.some(other => !other.folder && other.startAt === hit.startAt)) continue
      if (!found.includes(hit.shown)) found.push(hit.shown)
    }
  }
  return found
}

export const originMethods = {
  /**
   * GitHub #104: the documents a chain without a baseline names in its objective or SPEC.md.
   * @returns {string[]}
   */
  documentsWithoutBaseline(chain, store) {
    if (chain.sources != null) return []
    let spec = ''
    try {
      spec = readFileSync(store.paths(chain.chainId).spec, 'utf8')
    } catch {
      /* no SPEC.md yet */
    }
    return namedDocuments(chain.cwd, `${chain.objective ?? ''}\n${spec}`).slice(0, 20)
  },

  /**
   * GitHub #104: a chain that names design documents but has no source baseline is frozen only once a human confirms it
   * goes without one. Marks the to-do (once per list of documents) and returns why the list waits, or undefined.
   * @returns {{ ok: false, code: string, message: string }|undefined}
   */
  noBaselineHold(chain, store) {
    if (chain.sources != null || chain.noBaseline?.status === 'confirmed') return undefined
    // Only the freeze waits for it: a list frozen already (before this check existed, say) asks nothing.
    if (this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)) return undefined
    const documents = this.documentsWithoutBaseline(chain, store)
    if (documents.length === 0) return undefined
    this.markNoBaseline(chain, store, documents)
    return {
      ok: false,
      code: 'baseline_absent',
      message: `the objective or SPEC.md names ${documents.join(', ')}, but the chain has no source baseline: the feature list would be checked only against its own paraphrase of them. The list is frozen once a human confirms in the relay panel that this chain goes without one (a to-do of its own). For a baseline instead, the human deletes this chain in the relay panel (this session belongs to it until then, and relay_start refuses it) and starts the chain again with relay_start sources. Go on with work that does not need the frozen list, and checkpoint again later. Do not edit relay.json, the truth source files, or the host seals directly to get past this hold: those edits are detected as tampering and the chain is paused or fails. If the named document is only a working document (a backlog, issue list, todo, checklist, progress or notes), tell the human so and ask them to confirm without a baseline in the relay panel.`,
    }
  },

  /** @private Record the documents the human is asked about; a changed list asks again. */
  markNoBaseline(chain, store, documents) {
    const same = chain.noBaseline?.status === 'pending' && JSON.stringify(chain.noBaseline.documents) === JSON.stringify(documents)
    if (same) return
    store.update(chain.chainId, (record) => { record.noBaseline = { status: 'pending', documents, at: new Date().toISOString() } })
    this.record(store, chain.chainId, { kind: 'sources.absent', actor: 'system', detail: { documents } })
    this.statusCache = null
  },

  /**
   * GitHub #104: at the start of a chain without a baseline, the documents its objective names are put to the human at
   * once, before the list is written.
   * @returns {{ noBaseline?: { documents: string[], note: string } }}
   */
  noBaselineAtStart(chain, store) {
    const held = this.noBaselineHold(chain, store)
    if (held === undefined) return {}
    return { noBaseline: { documents: this.documentsWithoutBaseline(chain, store), note: held.message } }
  },

  /**
   * GitHub #104: at the start of a chain with a baseline, the headings of its markdown origin documents no item comes
   * from and no skip names go to the human's to-do; the session hears what was checked.
   * @returns {{ sectionCheck?: object }}
   */
  sectionCheckAtStart(chainId, baseline, cwd) {
    if ((baseline.origins ?? []).length === 0) return {}
    const check = sectionGaps(cwd, baseline)
    if (!check.checked) return { sectionCheck: { checked: false, reason: check.reason, note: 'give each baseline item the heading of the origin document it comes from ("section"), and list the headings left out on purpose under "skip" with a reason, so that the plugin can tell which parts of the document the baseline covers' } }
    if (check.gaps.length > 0) this.noteOriginGaps(chainId, check.gaps.map(gap => ({ path: gap.path, section: gap.section })), 'sections')
    return { sectionCheck: { checked: true, documents: check.documents, gaps: check.gaps.slice(0, 30), note: check.gaps.length === 0 ? 'every heading of the origin documents has a baseline item or a skip' : 'these headings of the origin documents have no baseline item and no skip: they went to the human as a to-do (take them in, or leave them out); add items for them to the baseline if they belong to this chain' } }
  },

  /**
   * GitHub #104: the human confirms that the chain goes without a source baseline; the head is told to checkpoint again.
   * @param {{ chainId: string }} input - chain.
   * @returns {{ chainId: string, status: 'confirmed' }}
   */
  confirmNoBaseline({ chainId, seen }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.noBaseline?.status !== 'pending') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has nothing waiting on a baseline decision`)
    const documents = this.documentsWithoutBaseline(chain, store)
    const shown = chain.noBaseline.documents ?? []
    if (JSON.stringify(documents) !== JSON.stringify(shown)) {
      if (documents.length > 0) this.markNoBaseline(chain, store, documents)
      else {
        store.update(chain.chainId, (record) => { delete record.noBaseline })
        this.statusCache = null
      }
      throw new RelayError(RELAY_CODES.invalid, '本链点名的设计文档已变化，请刷新面板后重新确认')
    }
    if (typeof seen === 'string' && seen !== JSON.stringify(documents)) {
      throw new RelayError(RELAY_CODES.invalid, '本链点名的设计文档已变化，请刷新面板后重新确认')
    }
    const now = new Date().toISOString()
    store.update(chain.chainId, (record) => { record.noBaseline = { ...record.noBaseline, status: 'confirmed', decidedAt: now } })
    store.appendLedger(chain.chainId, 'decisions', `- [${now}] a human confirmed the chain goes without a source baseline, although it names ${chain.noBaseline.documents.join(', ')}`)
    this.record(store, chain.chainId, { kind: 'sources.absent-confirmed', actor: 'human', detail: { documents: chain.noBaseline.documents } })
    this.statusCache = null
    this.tellHead(chain, 'relay_sources', `The human confirmed chain ${chain.chainId} goes without a source baseline. ${chain.status === 'planning' ? 'The launch no longer waits for it.' : 'Checkpoint again (relay_checkpoint) to freeze the list.'}`)
    if (chain.status === 'planning') void this.maybeAutoLaunch?.(chain.chainId)
    return { chainId: chain.chainId, status: 'confirmed' }
  },

  /**
   * GitHub #104: requirements of the origin documents the baseline left out, added to the chain's to-do for the human.
   * One already listed or already decided is not listed again.
   * @param {string} chainId - chain.
   * @param {Array<{ section?: string, requirement?: string, path?: string }>} gaps - what was found.
   * @param {'sections'|'mapping'|'review'} from - who found them.
   * @returns {number} how many were new.
   */
  noteOriginGaps(chainId, gaps, from) {
    const { chain, store } = this.findChain(chainId)
    const clean = (Array.isArray(gaps) ? gaps : [])
      .filter(gap => gap !== null && typeof gap === 'object' && (typeof gap.section === 'string' || typeof gap.requirement === 'string'))
      .map(gap => ({
        ...(typeof gap.path === 'string' && gap.path.trim().length > 0 ? { path: gap.path.trim().slice(0, 300) } : {}),
        section: String(gap.section ?? '').trim().slice(0, 300),
        requirement: String(gap.requirement ?? '').trim().slice(0, 600),
        from,
      }))
      .filter(gap => gap.section.length > 0 || gap.requirement.length > 0)
    if (clean.length === 0) return 0
    const key = gap => `${gap.path ?? ''}#${gap.section}#${gap.requirement}`.toLowerCase()
    const current = chain.originGaps ?? null
    const known = new Set([...(current?.settled ?? []), ...(current?.items ?? []).map(key), ...(current?.overflow ?? []).map(key)])
    const fresh = clean.filter(gap => !known.has(key(gap)))
    if (fresh.length === 0) return 0
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => {
      const previous = record.originGaps ?? null
      const open = previous?.status === 'pending'
      // Decided gaps are kept only as keys, so the same finding is not put to the human again.
      const settled = open ? previous.settled ?? [] : [...(previous?.settled ?? []), ...(previous?.items ?? []).map(key)]
      // Overflow gaps stay as full entries until a later batch is shown to
      // the human; they are not silently folded into the decided set.
      const all = [...(open ? [...(previous.items ?? []), ...(previous.overflow ?? [])] : []), ...fresh]
      const overflow = all.slice(ORIGIN_GAPS_MAX)
      record.originGaps = {
        status: 'pending',
        items: all.slice(0, ORIGIN_GAPS_MAX),
        more: overflow.length,
        settled: settled.slice(-500),
        ...(overflow.length === 0 ? {} : { overflow }),
        ...(typeof previous?.handedHash === 'string' ? { handedHash: previous.handedHash } : {}),
        at,
      }
    })
    this.record(store, chain.chainId, { kind: 'sources.origin-gaps', actor: 'system', detail: { from, count: fresh.length } })
    store.appendProgress(chain.chainId, `- [${at}] ${fresh.length} requirement(s) of the origin documents the baseline left out (found by ${from === 'sections' ? 'the section check' : from === 'mapping' ? 'the mapping review' : 'the final review'}); a human decides whether the chain takes them in\n`)
    this.statusCache = null
    return fresh.length
  },

  /**
   * GitHub #104: the human decides on the listed gaps: hand them to the head (it adds them to the baseline and maps them,
   * or excludes them with a reason; a changed baseline waits for the human as usual), or leave them out of the chain.
   * @param {{ chainId: string, hand: boolean, reason?: string }} input - decision; reason: why they are left out.
   * @returns {{ chainId: string, status: 'handed'|'dismissed', count: number }}
   */
  decideOriginGaps({ chainId, hand, reason, seen }) {
    const { chain, store } = this.findChain(chainId)
    const gaps = chain.originGaps
    if (gaps?.status !== 'pending') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no origin gaps waiting for a decision`)
    if (typeof seen === 'string' && seen !== JSON.stringify(gaps.items ?? [])) {
      throw new RelayError(RELAY_CODES.invalid, '来源文档缺口清单已变化，请刷新面板后重新决定')
    }
    // GitHub #110 A5: the head takes them in through checkpoints, which a chain under review or delivered refuses.
    if (hand === true && (chain.status === 'reviewing' || chain.status === 'done' || chain.status === 'failed')) {
      throw new RelayError(RELAY_CODES.invalid, chain.status === 'reviewing'
        ? `chain ${chain.chainId} is under review; hand the gaps to its head once the review concluded`
        : `chain ${chain.chainId} is ${chain.status}; its head takes nothing in any more: leave them out, or start another chain for them`)
    }
    const now = new Date().toISOString()
    const status = hand === true ? 'handed' : 'dismissed'
    const overflow = Array.isArray(gaps.overflow) ? gaps.overflow : []
    const key = gap => `${gap.path ?? ''}#${gap.section}#${gap.requirement}`.toLowerCase()
    // R05a (M50): the baseline as it stood when the gaps were handed; finishing waits until it changed (sourcesFinishBlocker).
    const baselineHash = hand === true ? this.baselineFor(chain)?.baseline?.hash : undefined
    const handed = typeof baselineHash === 'string' ? { handedHash: baselineHash } : typeof gaps.handedHash === 'string' ? { handedHash: gaps.handedHash } : {}
    store.update(chain.chainId, (record) => {
      if (overflow.length > 0) {
        const nextOverflow = overflow.slice(ORIGIN_GAPS_MAX)
        const settled = [...(gaps.settled ?? []), ...gaps.items.map(key)]
        record.originGaps = {
          status: 'pending',
          items: overflow.slice(0, ORIGIN_GAPS_MAX),
          more: nextOverflow.length,
          settled: [...new Set(settled)].slice(-500),
          ...(nextOverflow.length === 0 ? {} : { overflow: nextOverflow }),
          ...handed,
          at: now,
          lastDecision: { status, decidedAt: now, count: gaps.items.length },
        }
        return
      }
      const { overflow: _overflow, ...rest } = gaps
      record.originGaps = { ...rest, ...handed, status, decidedAt: now, more: 0, ...(hand !== true && typeof reason === 'string' && reason.trim().length > 0 ? { reason: reason.trim().slice(0, 1000) } : {}) }
    })
    const listed = gaps.items.map(gap => `${gap.path ? `${gap.path} ` : ''}${gap.section ? `「${gap.section}」` : ''}${gap.requirement ? ` ${gap.requirement}` : ''}`.trim())
    const why = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim().slice(0, 1000) : null
    store.appendLedger(chain.chainId, 'decisions', `- [${now}] ${hand === true ? 'a human handed to the head' : `a human left out of this chain${why === null ? '' : ` (${why})`}`} ${gaps.items.length} requirement(s) of the origin documents the baseline lacks: ${listed.join('; ').slice(0, 2000)}`)
    this.record(store, chain.chainId, { kind: `sources.origin-gaps-${status}`, actor: 'human', detail: { count: gaps.items.length } })
    this.statusCache = null
    if (hand === true) {
      const ask = `Add each to the baseline file ${chain.sources?.file ?? ''} as an item (with "section"), then map it to a feature (addFeatures with a reason, or "sources" on an existing one), or exclude it with excludeSources and a reason. The changed baseline waits for the human's confirmation as usual.`
      // GitHub #110 A5: written where every later session reads it, for a head that is gone or hands off before it acts.
      store.appendProgress(chain.chainId, `- [${now}] Next: a human handed these requirements of the origin documents, which the source baseline left out, to the head: ${listed.join('; ').slice(0, 2000)}. ${ask}
`)
      // A delivered chain goes back to work: handing them in is rejecting the delivery as it is.
      if (chain.status === 'awaiting_acceptance') {
        this.rejectChain({ chainId: chain.chainId, reason: `a human handed ${gaps.items.length} requirement(s) of the origin documents the baseline lacks to the head: ${listed.join('; ').slice(0, 500)}` })
      }
      this.tellHead(store.readChain(chain.chainId) ?? chain, 'relay_origin_gaps', [
        `The human wants chain ${chain.chainId} to take in these requirements of its origin documents, which the source baseline left out:`,
        ...listed.map(line => `- ${line}`),
        ask,
      ].join('\n'))
    }
    return { chainId: chain.chainId, status, count: gaps.items.length }
  },

  /** @private A notice to the chain's head session; a head that is gone hears it in its brief instead. */
  tellHead(chain, tag, text) {
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, `<${tag}>\n${text}\n</${tag}>`)
    } catch (error) {
      this.warn(`could not tell the head of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}
