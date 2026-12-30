/**
 * DSH #9 Q5: what a finished chain's retrospective leaves for the next one. Its session writes, beside the report, a
 * short result with the lessons it drew from the registered defects; they are kept on the chain as drafts
 * (`chain.retro`), and only the ones a person adopts go into the workspace's `.relay/defaults.json`.
 */
import { existsSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { cut, isObject, readResultFile } from './delivery-walk.js'
import { addToDefaults, defaultsNow } from './project-defaults.js'

const PUTS = ['requirement', 'plan-check', 'plugin']
/** Where a defect should have been stopped first, in the words of prompts/aftercare-review.md; the report over all chains counts them. */
const GATES = ['规划', '验收条目', '验证命令', '评审', '需求没写']
/** A lesson becomes a rule every later session reads: a longer one is left in the report, never cut. */
const MAX_LESSON = 500

/** The lessons a person still has to decide; one for the plugin itself is only shown. */
export const openLessons = retro => (retro?.lessons ?? []).filter(lesson => lesson.decision === undefined && lesson.put !== 'plugin')

/**
 * Read what a retrospective left.
 * @param {string} file - the path the session was given.
 * @returns {{ retro: object, gates: object } | { issue: string }} its conclusion and lessons, and the gate each defect
 *   got past (one it does not name, or names otherwise, is left out); or why the file cannot be used.
 */
export function readRetro(file) {
  const read = readResultFile(file, ['lessons'])
  if (read.issue !== undefined) return read
  const { parsed } = read
  if (cut(parsed.summary) === '') return { issue: '结果文件里没有 summary' }
  const oneLine = value => (typeof value === 'string' ? value.trim().replace(/\s*[\r\n]+\s*/g, ' ') : '')
  const lessons = parsed.lessons
    .filter(item => isObject(item) && PUTS.includes(item.put) && oneLine(item.text) !== '' && oneLine(item.text).length <= MAX_LESSON)
    .map(item => ({ text: oneLine(item.text), put: item.put, defects: (Array.isArray(item.defects) ? item.defects : []).filter(id => typeof id === 'string') }))
  const gates = Object.fromEntries((Array.isArray(parsed.gates) ? parsed.gates : []).filter(item => isObject(item) && typeof item.defect === 'string' && GATES.includes(item.gate)).map(item => [item.defect, item.gate]))
  // The report is shown as a path to open: only one that is there, beside the result.
  const dir = dirname(resolve(file))
  const report = cut(parsed.report) === '' ? undefined : resolve(dir, parsed.report.trim())
  return {
    gates,
    retro: {
      summary: cut(parsed.summary),
      report: report !== undefined && report.startsWith(dir + sep) && existsSync(report) ? report : null,
      skipped: parsed.lessons.length - lessons.length,
      lessons,
    },
  }
}

export const lessonMethods = {
  /**
   * A retrospective ended: keep its conclusion and its lessons on the chain. What a person decided on an earlier one
   * stays, and a lesson from the same defects is not proposed again.
   * @param {{ chainId: string, sessionId: string, resultFile: string }} run - the retrospective's run.
   * @returns {string|undefined} why its result cannot be used.
   */
  collectRetro({ chainId, sessionId, resultFile }) {
    const read = readRetro(resultFile)
    if (read.issue !== undefined) return read.issue
    const { chain, store } = this.findChain(chainId)
    if (chain.retro?.resultFile === resultFile) return undefined
    const known = new Set(Object.keys(chain.defects ?? {}))
    const decided = (chain.retro?.lessons ?? []).filter(lesson => lesson.decision !== undefined)
    const settled = new Set(decided.flatMap(lesson => lesson.defects))
    const texts = new Set(decided.map(lesson => lesson.text))
    let last = Math.max(0, ...decided.map(lesson => Number(lesson.id.slice(1))))
    const gates = Object.fromEntries(Object.entries(read.gates).filter(([id]) => known.has(id)))
    const fresh = []
    for (const lesson of read.retro.lessons) {
      const defects = lesson.defects.filter(id => known.has(id))
      if (texts.has(lesson.text) || (defects.length > 0 && defects.every(id => settled.has(id)))) continue
      texts.add(lesson.text)
      last += 1
      fresh.push({ id: `L${last}`, ...lesson, defects })
    }
    store.update(chainId, (record) => { record.retro = { at: new Date().toISOString(), sessionId, resultFile, ...read.retro, lessons: [...decided, ...fresh] } })
    this.record(store, chainId, { kind: 'retro.collected', actor: sessionId, detail: { lessons: fresh.length, skipped: read.retro.skipped, report: read.retro.report !== null, ...(Object.keys(gates).length === 0 ? {} : { gates }) } })
    this.statusCache = null
    return undefined
  },

  /**
   * What the panel shows of the retrospective; with lessons for the project, also its defaults file as it is now, which a
   * decision has to name.
   * @param {object} chain - chain record.
   * @returns {object|null}
   */
  retroView(chain) {
    if (chain.retro == null) return null
    return { ...chain.retro, ...(chain.retro.lessons.some(lesson => lesson.put !== 'plugin') ? { defaults: defaultsNow(chain.cwd) } : {}) }
  },

  /**
   * A person decides one lesson: into the workspace's `.relay/defaults.json`, or not.
   * @param {{ chainId: string, id: string, adopt: boolean, at: string, seen?: string, by?: string }} input - the
   *   lesson, the decision, the retrospective it was shown from (`at`) and the file's content it was shown beside (`seen`).
   * @returns {{ ok: true, chainId: string, id: string, adopted: boolean, approved?: boolean }} `approved`: the next chain
   *   uses the file at once; false when it still waits for a person, as its earlier content did.
   */
  decideLesson({ chainId, id, adopt, at, seen, by = 'pane' }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.retro == null || chain.retro.at !== at) throw new RelayError('stale_context', '复盘结果已经更新，刷新后再决定')
    const lesson = chain.retro.lessons.find(item => item.id === id)
    if (lesson === undefined) throw new RelayError(RELAY_CODES.notFound, `复盘结果里没有 ${id}`)
    if (lesson.decision !== undefined) throw new RelayError(RELAY_CODES.invalid, `${id} 已经${lesson.decision.adopted ? '采用' : '标为不要'}`)
    if (lesson.put === 'plugin') throw new RelayError(RELAY_CODES.invalid, `${id} 是给插件的建议，不写入项目默认文件`)
    // Written first: cut off in between, the next press finds the same line there and only records the decision.
    const written = adopt === true ? addToDefaults({ home: this.homeDir(), cwd: chain.cwd, put: lesson.put, text: lesson.text, seen }) : {}
    store.update(chainId, (record) => {
      const own = record.retro?.at === at ? record.retro.lessons.find(item => item.id === id) : undefined
      if (own !== undefined) own.decision = { adopted: adopt === true, ...written, by, at: new Date().toISOString() }
    })
    this.record(store, chainId, { kind: adopt === true ? 'lesson.adopted' : 'lesson.dismissed', actor: by, detail: { id, put: lesson.put, what: lesson.text } })
    this.statusCache = null
    return { ok: true, chainId, id, adopted: adopt === true, ...written }
  },
}
