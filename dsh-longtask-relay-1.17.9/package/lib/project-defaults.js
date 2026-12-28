/**
 * GitHub #62: a project's defaults for every new chain, kept in the repository (`.relay/defaults.json`): standing
 * rulings, the verify time limit, and plan checks the plugin runs before the feature list is frozen. A session can edit
 * the file, so its content takes effect only once a human approved it in the relay panel; an approval is remembered per
 * workspace and content, so the next chain on the same content needs none.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
