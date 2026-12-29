/**
 * GitHub #62: a project's defaults for every new chain, kept in the repository (`.relay/defaults.json`): standing
 * rulings, the verify time limit, and plan checks the plugin runs before the feature list is frozen. A session can edit
 * the file, so its content takes effect only once a human approved it in the relay panel; an approval is remembered per
 * workspace and content, so the next chain on the same content needs none.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { verifyScripts } from './verify.js'

/** Where the file is, relative to the workspace. */
export const DEFAULTS_FILE = '.relay/defaults.json'
const KEYS = ['standingRulings', 'verifyTimeoutSeconds', 'planChecks']

/**
 * Read and check a workspace's defaults file.
 * @param {string} cwd - the workspace.
 * @returns {null | { file: string, hash: string, defaults: object } | { file: string, issue: string }} nothing when there
 *   is no file; the defaults and the hash of the file's bytes; or why the file is not used.
 */
export function readProjectDefaults(cwd) {
  const path = join(cwd, DEFAULTS_FILE)
  if (!existsSync(path)) return null
  let bytes
  let parsed
  try {
    bytes = readFileSync(path)
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    return { file: DEFAULTS_FILE, issue: `${DEFAULTS_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { file: DEFAULTS_FILE, issue: `${DEFAULTS_FILE} must hold an object` }
  const unknown = Object.keys(parsed).filter(key => !KEYS.includes(key))
  if (unknown.length > 0) return { file: DEFAULTS_FILE, issue: `${DEFAULTS_FILE} has keys the plugin does not know: ${unknown.join(', ')} (known: ${KEYS.join(', ')})` }
  const { standingRulings, verifyTimeoutSeconds, planChecks } = parsed
  if (standingRulings !== undefined && (typeof standingRulings !== 'string' || standingRulings.trim() === '' || standingRulings.length > 4000)) {
    return { file: DEFAULTS_FILE, issue: 'standingRulings must be text of 1 to 4000 characters' }
  }
  if (verifyTimeoutSeconds !== undefined && (!Number.isInteger(verifyTimeoutSeconds) || verifyTimeoutSeconds < 5 || verifyTimeoutSeconds > 86400)) {
    return { file: DEFAULTS_FILE, issue: 'verifyTimeoutSeconds must be an integer from 5 to 86400' }
  }
  if (planChecks !== undefined && (!Array.isArray(planChecks) || planChecks.length === 0 || planChecks.length > 10
    || planChecks.some(command => typeof command !== 'string' || command.trim() === '' || command.length > 2000 || /[\r\n]/.test(command)))) {
    return { file: DEFAULTS_FILE, issue: 'planChecks must be 1 to 10 command lines (no line breaks, at most 2000 characters each)' }
  }
  const defaults = {
    ...(standingRulings === undefined ? {} : { standingRulings: standingRulings.trim() }),
    ...(verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds }),
    ...(planChecks === undefined ? {} : { planChecks: planChecks.map(command => command.trim()) }),
  }
  if (Object.keys(defaults).length === 0) return null
  // GitHub #82 V11: the scripts the plan checks run are part of what is approved (a file whose checks run none keeps
  // the hash of its bytes alone, as before).
  let scripts
  try {
    scripts = (defaults.planChecks ?? []).flatMap(command => verifyScripts(command, cwd, { strict: true })).map(script => script.path + '\0' + script.hash)
  } catch {
    return { file: DEFAULTS_FILE, issue: 'cannot read a plan check script' }
  }
  const hash = createHash('sha256').update(bytes)
  if (scripts.length > 0) hash.update(`\0${scripts.join('\0')}`)
  return { file: DEFAULTS_FILE, hash: hash.digest('hex'), defaults }
}

/** The file the approvals are kept in, under the relay host's home. */
const approvalsFile = home => join(home, 'project-defaults.json')

/**
 * Whether a human approved this content of the defaults of this workspace.
 * @param {string} home - the relay host's home.
 * @param {string} cwd - the workspace.
 * @param {string} hash - the content's hash.
 * @returns {boolean}
 */
export function defaultsApproved(home, cwd, hash) {
  try {
    const approved = JSON.parse(readFileSync(approvalsFile(home), 'utf8'))
    return approved?.[resolve(cwd)] === hash
  } catch {
    return false
  }
}

/**
 * Remember that a human approved this content for this workspace (one per workspace: a new content replaces it).
 * @param {string} home - the relay host's home.
 * @param {string} cwd - the workspace.
 * @param {string} hash - the content's hash.
 */
export function approveDefaults(home, cwd, hash) {
  let approved = {}
  try { approved = JSON.parse(readFileSync(approvalsFile(home), 'utf8')) ?? {} } catch {}
  approved[resolve(cwd)] = hash
  mkdirSync(dirname(approvalsFile(home)), { recursive: true })
  writeFileSync(approvalsFile(home), `${JSON.stringify(approved, null, 2)}\n`)
}

/**
 * DSH #9 Q5: the defaults file as it is now, for a person about to add to it.
 * @param {string} cwd - the workspace.
 * @returns {{ file: string, seen: string, standingRulings: string, planChecks: Array<string>, issue?: string }} `seen`
 *   names this very content (empty when there is no file).
 */
export function defaultsNow(cwd) {
  const path = join(cwd, DEFAULTS_FILE)
  let seen = ''
  try {
    if (existsSync(path)) seen = createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch (error) {
    return { file: DEFAULTS_FILE, seen, standingRulings: '', planChecks: [], issue: error instanceof Error ? error.message : String(error) }
  }
  const found = readProjectDefaults(cwd)
  return {
    file: DEFAULTS_FILE,
    seen,
    standingRulings: found?.defaults?.standingRulings ?? '',
    planChecks: found?.defaults?.planChecks ?? [],
    ...(found?.issue === undefined ? {} : { issue: found.issue }),
  }
}

/**
 * DSH #9 Q5: add one adopted lesson to the workspace's defaults file. The file is read again first: other content than
 * the person saw, or content the plugin cannot use, is left alone. The person's word covers the line they adopted, so
 * the new content counts as approved only when what was there before was (or there was nothing).
 * @param {{ home: string, cwd: string, put: 'requirement'|'plan-check', text: string, seen: string }} input - the lesson
 *   and the content it was shown beside.
 * @returns {{ approved: boolean }}
 */
export function addToDefaults({ home, cwd, put, text, seen }) {
  if (typeof cwd !== 'string' || !existsSync(cwd)) throw new RelayError(RELAY_CODES.notFound, `这条链的工作区已经不在了：${cwd}`)
  const now = defaultsNow(cwd)
  if (now.issue !== undefined) throw new RelayError(RELAY_CODES.invalid, `${DEFAULTS_FILE} 现在用不了，先修好它再采用：${now.issue}`)
  const found = readProjectDefaults(cwd)
  const approved = found === null || defaultsApproved(home, cwd, found.hash)
  // Already there (the press before was cut off after the write): nothing to write.
  const lines = put === 'plan-check' ? now.planChecks : now.standingRulings.split(/\r?\n/).map(line => line.trim())
  if (lines.includes(text)) return { approved }
  if (now.seen !== seen) throw new RelayError('stale_context', `${DEFAULTS_FILE} 在你看到之后被改过，刷新后重看一遍再采用`)
  const path = join(cwd, DEFAULTS_FILE)
  const before = now.seen === '' ? null : readFileSync(path)
  const document = before === null ? {} : JSON.parse(before.toString('utf8'))
  if (put === 'plan-check') {
    if (now.planChecks.length >= 10) throw new RelayError(RELAY_CODES.invalid, `计划检查最多 10 条，先在 ${DEFAULTS_FILE} 里合并或删掉几条`)
    document.planChecks = [...now.planChecks, text]
  } else {
    document.standingRulings = now.standingRulings === '' ? text : `${now.standingRulings}\n${text}`
    if (document.standingRulings.length > 4000) throw new RelayError(RELAY_CODES.invalid, `长期要求现有 ${now.standingRulings.length} 字，加上这条会超过 4000 字；先在 ${DEFAULTS_FILE} 里合并几条`)
  }
  mkdirSync(dirname(path), { recursive: true })
  const draft = `${path}.${process.pid}.tmp`
  const replace = (bytes) => {
    writeFileSync(draft, bytes)
    renameSync(draft, path)
  }
  replace(`${JSON.stringify(document, null, 2)}\n`)
  const after = readProjectDefaults(cwd)
  if (after === null || 'issue' in after) {
    if (before === null) rmSync(path, { force: true })
    else replace(before)
    throw new RelayError(RELAY_CODES.invalid, `加上这条之后 ${DEFAULTS_FILE} 就用不了，没有写入：${after?.issue ?? ''}`)
  }
  if (approved) approveDefaults(home, cwd, after.hash)
  return { approved }
}
