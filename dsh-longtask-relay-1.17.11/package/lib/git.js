/**
 * Every git the plugin runs goes through here (review of 1.15.0, M29). The plugin runs git in the host process, outside
 * any session's sandbox and with the host's credentials, while a session may write the repository's config and hooks:
 * a `core.fsmonitor` program, a hook (post-checkout, post-merge, pre-commit), a configured filter/merge/diff driver or a
 * submodule's `diff.external` named there would run with them. So no hook, fsmonitor, signing, textconv driver or
 * external diff runs, and a filter or merge driver only as the user's own git config defines it (guardWithHazards);
 * `-c` settings reach the git a submodule runs too (GIT_CONFIG_PARAMETERS), and so do the overrides of the filters a
 * submodule's own config defines (filtersBelow). Callers keep away from `--submodule=diff`, which hands the diff to the submodule's own config.
 * test/unit/v05.test.mjs scans lib/ and index.js for a git started anywhere else.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** The switches in front of every git command line. */
export const GIT_GUARD = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'log.showSignature=false',
  '-c', 'credential.helper=',
])

/**
 * Git commands that only compare: without a filter that may not run, the worst they do is show a file as changed.
 * Any other command would store or check out content that skipped the filter, so there it fails instead.
 */
const COMPARING = new Set(['status', 'diff', 'diff-index', 'diff-files', 'hash-object', 'ls-files'])

/** Git commands that only write files out (smudge), and those that only take files in (clean). */
const CHECKING_OUT = new Set(['merge', 'worktree', 'read-tree', 'checkout', 'reset'])
const STORING = new Set(['add', 'commit'])

/** Git commands that look into a submodule's working tree with a git of its own (`status` there). */
const ENTERING = new Set(['status', 'diff', 'diff-files', 'diff-index', 'add', 'commit', 'merge', 'checkout', 'reset', 'worktree', 'read-tree'])

/** Git commands whose output can run a configured external diff or textconv driver. */
const DIFF_COMMANDS = new Set(['diff', 'diff-tree', 'diff-index', 'diff-files', 'show', 'log', 'whatchanged', 'format-patch'])

/**
 * How many git processes were started, by kind: what test/unit/v02.test.mjs counts (a git run synchronously holds the
 * host's event loop until it ends).
 */
export const gitCounts = { sync: 0, async: 0 }

/**
 * claude-longtask-relay #127 15: git sets these for a hook or a `rebase --exec` it runs, and they win over the folder a
 * git runs in. Handed on from a host started there, a `git init --bare` or `git config` of a test in its own folder
 * changes that repository instead: a chain's workspace was found with core.bare = true.
 */
const REPOSITORY_NAMES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE', 'GIT_PREFIX'])

/** The names of the variables of `env` that name one repository. */
export const repositoryNames = env => Object.keys(env).filter(name => REPOSITORY_NAMES.has(name.toUpperCase()))

/** An environment without the variables that name one repository. */
export const withoutRepository = env => Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_NAMES.has(name.toUpperCase())))

/**
 * The options every git starts with; a caller that names an index itself passes its own `env`. The driver overrides are
 * handed over as GIT_CONFIG_COUNT entries: `-c name=value` splits at the first `=`, so a subsection that contains `=`
 * (`filter "a=b"`) cannot be addressed with `-c`, while these variables carry key and value separately.
 */
function started(options, overrides = [], below = []) {
  const base = options?.env ? { ...options.env } : withoutRepository(process.env)
  const env = { ...base }
  if (overrides.length > 0) {
    let count = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10)
    if (!Number.isInteger(count) || count < 0) count = 0
    for (const [key, value] of overrides) {
      env[`GIT_CONFIG_KEY_${count}`] = key
      env[`GIT_CONFIG_VALUE_${count}`] = value
      count += 1
    }
    env.GIT_CONFIG_COUNT = String(count)
  }
  // Git takes GIT_CONFIG_COUNT away from the git of a submodule, and leaves it GIT_CONFIG_PARAMETERS, which wins over it.
  if (below.length > 0) {
    const quoted = text => `'${text.replace(/['!]/g, char => `'\\${char}'`)}'`
    env.GIT_CONFIG_PARAMETERS = [base.GIT_CONFIG_PARAMETERS, ...below.map(([key, value]) => `${quoted(key)}=${quoted(value)}`)].filter(Boolean).join(' ')
  }
  return { windowsHide: true, ...options, env }
}

const isKeyChar = char => (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-'
const isLetter = char => (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')

/**
 * Git's config.c tests whitespace with its own locale-independent isspace (sane ctype): space, tab, LF and CR only.
 * C's isspace also counts vertical tab and form feed; git reads those as literal bytes (and rejects them where only
 * whitespace may appear). Skipping them wherever git allows whitespace is therefore a safe over-approximation: a
 * line git rejects for them is only scanned more, never less, and drivers named that way are still overridden.
 * Values keep VT/FF literally as git does. A lone CR is whitespace to git, not a line ending: only LF (and CRLF,
 * folded into LF) ends a value or a comment.
 */
const isGitSpace = char => char === ' ' || char === '\t' || char === '\n' || char === '\r'
const isInlineSpace = char => char === ' ' || char === '\t' || char === '\r' || char === '\v' || char === '\f'

/**
 * The entries of one git config text as `{ section, subsection, key, value }` (lower-case names, unescaped values).
 * Read character by character as git's config.c does: a `#`/`;` comment outside quotes runs to the end of its line and
 * is never continued by a trailing backslash; only an unescaped backslash as the last character of a value line
 * continues that value (inside or outside double quotes), while `\\` is an escaped literal backslash after which the
 * newline ends the value. Splitting physical lines before deciding continuation lets a crafted config hide a
 * `[filter ...]` / `[merge ...]` / `[diff ...]` header from the scan while git still reads and runs what it configures.
 */
export function parseGitConfig(text) {
  const entries = []
  // Git skips a UTF-8 byte order mark at the start of the file; without that the first header would be lost.
  // Git folds CRLF into LF but keeps a lone CR as the whitespace character it is (it never ends a line, a value or a
  // comment), so only CRLF is normalized here. A NUL ends git's C strings rather than naming anything runnable, so
  // it also breaks the line for the scan.
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\0/g, '\n')
  let index = 0
  let section = ''
  let subsection

  const skipInlineSpace = () => {
    while (isInlineSpace(source[index])) index += 1
  }
  const skipToLineEnd = () => {
    while (index < source.length && source[index] !== '\n') index += 1
  }

  /**
   * The value after `=` as git's parse_value reads it: outside quotes space/tab/CR is trimmed at both ends and kept
   * inside (VT/FF are literal value bytes), `#`/`;` comments run to the line end, and quotes, backslash escapes
   * (inside or outside quotes) and backslash-newline continuations behave as in git's parser.
   */
  const parseValue = () => {
    let quote = false
    let comment = false
    let out = ''
    let trim = 0
    for (;;) {
      const char = source[index]
      // A LF (or the LF git inserts at end of file) ends the value. An unterminated quote is a config error git
      // rejects; the scan ends here too.
      if (char === undefined) return trim > 0 ? out.slice(0, trim) : out
      index += 1
      if (char === '\n') return trim > 0 ? out.slice(0, trim) : out
      if (comment) continue
      if (!quote && (char === ' ' || char === '\t' || char === '\r')) {
        if (trim === 0) trim = out.length
        if (out.length > 0) out += char
        continue
      }
      if (!quote && (char === '#' || char === ';')) {
        // A comment runs to the end of its line, whatever its last character is, and never continues the value.
        comment = true
        continue
      }
      if (trim > 0) trim = 0
      if (char === '\\') {
        const next = source[index]
        if (next === undefined) return trim > 0 ? out.slice(0, trim) : out // a trailing backslash at end of file is dropped
        index += 1
        // Line continuation: the backslash and the newline are stripped, the quote state stays as it was.
        if (next === '\n') continue
        // Escapes work inside and outside quotes; an unknown escape is a config error git rejects, kept literally here.
        out += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'b' ? '\b' : next
      } else if (char === '"') {
        quote = !quote
      } else {
        out += char
      }
    }
  }

  const parseHeader = () => {
    index += 1 // '['
    skipInlineSpace()
    let name = ''
    while (index < source.length && (isKeyChar(source[index]) || source[index] === '.')) {
      name += source[index]
      index += 1
    }
    skipInlineSpace()
    if (source[index] === '"') {
      index += 1
      let quoted = ''
      while (index < source.length && source[index] !== '"' && source[index] !== '\n') {
        if (source[index] === '\\' && index + 1 < source.length && source[index + 1] !== '\n') {
          quoted += source[index + 1]
          index += 2
        } else {
          quoted += source[index]
          index += 1
        }
      }
      if (source[index] === '"') index += 1
      skipInlineSpace()
      if (source[index] === ']') index += 1
      // `[section "subsection"]` (or `[section.base "sub"]`): git joins the base and the quoted part with dots, so
      // the section is the part before the first dot and the subsection everything between it and the key.
      const plain = name.toLowerCase()
      const dot = plain.indexOf('.')
      section = dot > 0 ? plain.slice(0, dot) : plain
      subsection = dot > 0 ? `${plain.slice(dot + 1)}.${quoted}` : quoted
      return
    }
    // `[section]` or the deprecated `[section.subsection]`, whose subsection git lower-cases like the section.
    if (source[index] === ']') index += 1
    const plain = name.toLowerCase()
    const dot = plain.indexOf('.')
    if (dot > 0) {
      section = plain.slice(0, dot)
      subsection = plain.slice(dot + 1)
    } else {
      section = plain
      subsection = undefined
    }
  }

  while (index < source.length) {
    const char = source[index]
    if (isGitSpace(char) || char === '\v' || char === '\f') {
      index += 1
      continue
    }
    if (char === '#' || char === ';') {
      skipToLineEnd()
      continue
    }
    if (char === '[') {
      parseHeader()
      continue
    }
    if (isLetter(char)) {
      let key = ''
      while (index < source.length && isKeyChar(source[index])) {
        key += source[index]
        index += 1
      }
      skipInlineSpace()
      let value = 'true'
      if (source[index] === '=') {
        index += 1
        value = parseValue()
      } else if (source[index] === '\n') {
        index += 1
      } else if (source[index] !== undefined) {
        // Git rejects a file with such a line; skipping it here keeps the rest of the file scanned.
        skipToLineEnd()
        continue
      }
      entries.push({ section, subsection, key: key.toLowerCase(), value })
      continue
    }
    // Anything else is a line git rejects; skip it rather than letting one bad line stop the scan.
    skipToLineEnd()
  }
  return entries
}

/** Git reads includes up to its own CONFIG_MAX_INCLUDE_DEPTH (10, the main config at depth 0); scan deeper than that. */
const INCLUDE_SCAN_DEPTH = 32

/** The home directory of `~user/` in an include path, or undefined when this system cannot resolve it. */
function userHomeDirectory(user) {
  try {
    if (userInfo().username.toLowerCase() === user.toLowerCase()) return homedir()
  } catch { /* no passwd entry for the current user */ }
  if (process.platform !== 'win32') {
    try {
      for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const fields = line.split(':')
        if (fields[0] === user && fields[5]) return fields[5]
      }
    } catch { /* no passwd file */ }
    return undefined
  }
  const guess = join(dirname(homedir()), user)
  return existsSync(guess) ? guess : undefined
}

/** F36: userHomeDirectory without sync fs for the async guard path. */
async function userHomeDirectoryAsync(user) {
  try {
    if (userInfo().username.toLowerCase() === user.toLowerCase()) return homedir()
  } catch { /* no passwd entry for the current user */ }
  if (process.platform !== 'win32') {
    try {
      for (const line of (await readFileAsync('/etc/passwd', 'utf8')).split('\n')) {
        const fields = line.split(':')
        if (fields[0] === user && fields[5]) return fields[5]
      }
    } catch { /* no passwd file */ }
    return undefined
  }
  const guess = join(dirname(homedir()), user)
  try { return (await statAsync(guess)).isDirectory() ? guess : undefined } catch { return undefined }
}

/**
 * The file an include.path names, as git expands it (`~/`, `~user/`, `~+/`); undefined when it cannot be resolved here.
 * A path that cannot be resolved is refused by the caller: running git without knowing what that include configures
 * would leave its drivers unguarded.
 */
export function expandIncludePath(value, baseDir, cwd) {
  if (value === '~') return homedir()
  const tilde = /^~([^/\\]*)([/\\][\s\S]*)?$/.exec(value)
  if (tilde !== null) {
    const [, user, rest = ''] = tilde
    if (user === '') return join(homedir(), rest)
    if (user === '+') return resolve(cwd ?? process.cwd(), rest.replace(/^[/\\]/, ''))
    const home = userHomeDirectory(user)
    return home === undefined ? undefined : join(home, rest)
  }
  return isAbsolute(value) ? value : resolve(baseDir, value)
}

async function expandIncludePathAsync(value, baseDir, cwd) {
  if (value === '~') return homedir()
  const tilde = /^~([^/\\]*)([/\\][\s\S]*)?$/.exec(value)
  if (tilde !== null) {
    const [, user, rest = ''] = tilde
    if (user === '') return join(homedir(), rest)
    if (user === '+') return resolve(cwd ?? process.cwd(), rest.replace(/^[/\\]/, ''))
    const home = await userHomeDirectoryAsync(user)
    return home === undefined ? undefined : join(home, rest)
  }
  return isAbsolute(value) ? value : resolve(baseDir, value)
}

/** Read one local config file and the files it includes (conditions of includeIf are ignored: scanning more is safe). */
function collectConfig(file, entries, seen, depth, cwd) {
  if (depth > INCLUDE_SCAN_DEPTH) return
  const real = resolve(file)
  if (seen.has(real)) return
  seen.add(real)
  let text
  try {
    text = readFileSync(real, 'utf8')
  } catch {
    return
  }
  for (const entry of parseGitConfig(text)) {
    entries.push(entry)
    if ((entry.section === 'include' || entry.section === 'includeif') && entry.key === 'path' && entry.value !== '') {
      const target = expandIncludePath(entry.value, dirname(real), cwd)
      if (target === undefined) throw new Error(`relay git guard: cannot resolve the included config path ${JSON.stringify(entry.value)}`)
      collectConfig(target, entries, seen, depth + 1, cwd)
    }
  }
}

/** F36: collectConfig with fs/promises reads for gitAsync (no sync file access on the event loop). */
async function collectConfigAsync(file, entries, seen, depth, cwd) {
  if (depth > INCLUDE_SCAN_DEPTH) return
  const real = resolve(file)
  if (seen.has(real)) return
  seen.add(real)
  let text
  try {
    text = await readFileAsync(real, 'utf8')
  } catch {
    return
  }
  for (const entry of parseGitConfig(text)) {
    entries.push(entry)
    if ((entry.section === 'include' || entry.section === 'includeif') && entry.key === 'path' && entry.value !== '') {
      const target = await expandIncludePathAsync(entry.value, dirname(real), cwd)
      if (target === undefined) throw new Error(`relay git guard: cannot resolve the included config path ${JSON.stringify(entry.value)}`)
      await collectConfigAsync(target, entries, seen, depth + 1, cwd)
    }
  }
}

/**
 * The local config files git reads for a directory: the repository's common config, a worktree's own, and config.worktree;
 * with the index and the top folder of that working tree.
 * @returns {{ files: Array<string>, index?: string, top?: string }}
 */
function localConfigFiles(cwd) {
  let dir = resolve(cwd ?? process.cwd())
  for (;;) {
    const dotgit = join(dir, '.git')
    let gitDir
    try {
      const info = statSync(dotgit)
      if (info.isDirectory()) {
        gitDir = dotgit
      } else if (info.isFile()) {
        const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotgit, 'utf8'))
        if (pointer !== null) gitDir = resolve(dir, pointer[1])
      }
    } catch { /* not here */ }
    if (gitDir === undefined) {
      // A bare repository is its own git directory.
      try {
        if (existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects')) && statSync(join(dir, 'config')).isFile()) gitDir = dir
      } catch { /* not here */ }
    }
    if (gitDir !== undefined) {
      let common = gitDir
      try {
        const pointer = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
        if (pointer !== '') common = resolve(gitDir, pointer)
      } catch { /* not a linked worktree */ }
      const files = [join(common, 'config')]
      if (resolve(gitDir) !== resolve(common)) files.push(join(gitDir, 'config'))
      files.push(join(gitDir, 'config.worktree'))
      return { files, index: join(gitDir, 'index'), top: dir }
    }
    const parent = dirname(dir)
    if (parent === dir) return { files: [] }
    dir = parent
  }
}

/**
 * Driver names a repository's own config lets git run; each is overridden with an empty command below. `below`: the
 * filters its submodules' configs define, for a command that enters them.
 */
function localHazards(options, command) {
  const cwd = options?.cwd
  const place = indexNamed(localConfigFiles(cwd), options)
  return { ...hazardsFromFiles(place.files, cwd), below: ENTERING.has(command) ? filtersBelow(place) : new Map() }
}

/** The index a caller names itself (a candidate's scratch index): git enters the submodules of that one. */
const indexNamed = (place, options) => (place.index !== undefined && options?.env?.GIT_INDEX_FILE ? { ...place, index: resolve(options.cwd ?? process.cwd(), options.env.GIT_INDEX_FILE) } : place)

async function localHazardsAsync(options, command) {
  const cwd = options?.cwd
  const place = indexNamed(await localConfigFilesAsync(cwd), options)
  return { ...await hazardsFromFilesAsync(place.files, cwd), below: ENTERING.has(command) ? await filtersBelowAsync(place) : new Map() }
}

/** The submodules of an index, by its file: asked of git only when the file changed and may hold one. */
const linksOf = new Map()
const LINK_LISTING = [...GIT_GUARD, 'ls-files', '-s', '-z']
const linkOptions = ({ index, top }) => started({ cwd: top, env: { ...withoutRepository(process.env), GIT_INDEX_FILE: index }, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 ** 28 })
const stampOf = info => `${info.mtimeMs} ${info.ctimeMs} ${info.size} ${info.ino}`
/** The mode of a submodule (160000) as the index file writes it; a split index keeps entries in another file ('link'). */
const mayHoldLinks = bytes => bytes.includes(Buffer.from([0, 0, 0xe0, 0])) || bytes.includes('link')
const linksIn = listing => String(listing).split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1))
const keepLinks = (index, stamp, links) => {
  if (linksOf.size > 200) linksOf.clear()
  linksOf.set(index, { stamp, links })
  return links
}

function submodulesOf({ index, top }) {
  let stamp
  let bytes
  try {
    stamp = stampOf(statSync(index))
    if (linksOf.get(index)?.stamp === stamp) return linksOf.get(index).links
    bytes = readFileSync(index)
  } catch {
    return [] // no index: nothing is tracked
  }
  if (!mayHoldLinks(bytes)) return keepLinks(index, stamp, [])
  return keepLinks(index, stamp, linksIn(execFileSync('git', LINK_LISTING, { ...linkOptions({ index, top }), stdio: ['ignore', 'pipe', 'pipe'] })))
}

async function submodulesOfAsync({ index, top }) {
  let stamp
  let bytes
  try {
    stamp = stampOf(await statAsync(index))
    if (linksOf.get(index)?.stamp === stamp) return linksOf.get(index).links
    bytes = await readFileAsync(index)
  } catch {
    return []
  }
  if (!mayHoldLinks(bytes)) return keepLinks(index, stamp, [])
  return keepLinks(index, stamp, linksIn(await new Promise((done, fail) => execFile('git', LINK_LISTING, linkOptions({ index, top }), (error, stdout) => (error ? fail(error) : done(stdout))))))
}

/** Whether a submodule is checked out there: without a .git of its own the search finds the one above it. */
const checkedOut = (place, path) => place.top !== undefined && resolve(place.top) === resolve(path)
const addFilters = (found, filters) => { for (const [name, keys] of filters) found.set(name, new Set([...(found.get(name) ?? []), ...keys])) }

/**
 * The filters the configs of a repository's submodules define, and of theirs: `status`, `diff` and `add` start a git in
 * each submodule, which reads the config there, and a session can write that one as well.
 * @returns {Map<string, Set<string>>} name -> the keys set.
 */
function filtersBelow(place, found = new Map(), seen = new Set()) {
  if (place.index === undefined || seen.has(place.index)) return found
  seen.add(place.index)
  for (const name of submodulesOf(place)) {
    const path = join(place.top, name)
    const inner = localConfigFiles(path)
    if (!checkedOut(inner, path)) continue
    addFilters(found, hazardsFromFiles(inner.files, path).filters)
    filtersBelow(inner, found, seen)
  }
  return found
}

async function filtersBelowAsync(place, found = new Map(), seen = new Set()) {
  if (place.index === undefined || seen.has(place.index)) return found
  seen.add(place.index)
  for (const name of await submodulesOfAsync(place)) {
    const path = join(place.top, name)
    const inner = await localConfigFilesAsync(path)
    if (!checkedOut(inner, path)) continue
    addFilters(found, (await hazardsFromFilesAsync(inner.files, path)).filters)
    await filtersBelowAsync(inner, found, seen)
  }
  return found
}

/** F04 integration: localConfigFiles without holding the event loop (fs/promises stats/reads) for gitAsync. */
async function localConfigFilesAsync(cwd) {
  let dir = resolve(cwd ?? process.cwd())
  for (;;) {
    const dotgit = join(dir, '.git')
    let gitDir
    try {
      const info = await statAsync(dotgit)
      if (info.isDirectory()) {
        gitDir = dotgit
      } else if (info.isFile()) {
        const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFileAsync(dotgit, 'utf8'))
        if (pointer !== null) gitDir = resolve(dir, pointer[1])
      }
    } catch { /* not here */ }
    if (gitDir === undefined) {
      try {
        if ((await statAsync(join(dir, 'HEAD'))).isFile() && (await statAsync(join(dir, 'objects'))).isDirectory() && (await statAsync(join(dir, 'config'))).isFile()) gitDir = dir
      } catch { /* not here */ }
    }
    if (gitDir !== undefined) {
      let common = gitDir
      try {
        const pointer = (await readFileAsync(join(gitDir, 'commondir'), 'utf8')).trim()
        if (pointer !== '') common = resolve(gitDir, pointer)
      } catch { /* not a linked worktree */ }
      const files = [join(common, 'config')]
      if (resolve(gitDir) !== resolve(common)) files.push(join(gitDir, 'config'))
      files.push(join(gitDir, 'config.worktree'))
      return { files, index: join(gitDir, 'index'), top: dir }
    }
    const parent = dirname(dir)
    if (parent === dir) return { files: [] }
    dir = parent
  }
}

function hazardsFromFiles(files, cwd) {
  const entries = []
  const seen = new Set()
  for (const file of files) collectConfig(file, entries, seen, 0, resolve(cwd ?? process.cwd()))
  return hazardSets(entries)
}

async function hazardsFromFilesAsync(files, cwd) {
  const entries = []
  const seen = new Set()
  for (const file of files) await collectConfigAsync(file, entries, seen, 0, resolve(cwd ?? process.cwd()))
  return hazardSets(entries)
}

/** The drivers a repository's own config defines: name -> the keys it sets. */
function hazardSets(entries) {
  const hazards = { filters: new Map(), merges: new Map(), textconvs: new Map() }
  const add = (drivers, name, key) => drivers.set(name, (drivers.get(name) ?? new Set()).add(key))
  for (const { section, subsection, key, value } of entries) {
    if (subsection === undefined || value === '') continue
    if (section === 'filter' && ['clean', 'smudge', 'process'].includes(key)) add(hazards.filters, subsection, key)
    else if (section === 'merge' && key === 'driver') add(hazards.merges, subsection, key)
    else if (section === 'diff' && key === 'textconv') add(hazards.textconvs, subsection, key)
  }
  return hazards
}

/** Asks git for the filter and merge drivers of every config it reads, with where each one is defined. */
const DRIVER_LISTING = ['-c', 'core.fsmonitor=false', 'config', '--show-scope', '--includes', '-z', '--get-regexp', '^(filter|merge)\\.']

/**
 * The drivers the user's own config defines: 'filter.<name>.<key>' -> value. A session writes in the repository, not in
 * the user's global or the system config, nor in the environment this process was started with.
 */
function ownDrivers(listing) {
  const own = new Map()
  const fields = String(listing).split('\0')
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (!['system', 'global', 'command'].includes(fields[index])) continue
    const [name, ...value] = fields[index + 1].split('\n')
    own.set(name, value.join('\n'))
  }
  return own
}

const needsOwn = hazards => hazards.filters.size > 0 || hazards.merges.size > 0 || hazards.below.size > 0

/** Where the git command stands in a command line, after git's own options. */
function commandAt(args) {
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-c' || token === '--config-env') {
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  return index
}
const listingOptions = options => started({ cwd: options?.cwd, env: options?.env, encoding: 'utf8', timeout: 10_000, maxBuffer: 2 ** 21 })

/** No answer (none defined there, or a git without --show-scope) means nothing is known to be the user's own. */
function ownDriversSync(hazards, options) {
  if (!needsOwn(hazards)) return new Map()
  const run = spawnSync('git', DRIVER_LISTING, listingOptions(options))
  return run.status === 0 ? ownDrivers(run.stdout) : new Map()
}

function ownDriversAsync(hazards, options) {
  if (!needsOwn(hazards)) return new Map()
  return new Promise(done => execFile('git', DRIVER_LISTING, listingOptions(options), (error, stdout) => done(error ? new Map() : ownDrivers(stdout))))
}

/**
 * The command line after `git`, with the drivers of the repository's own config overridden.
 *
 * DSH #6 S1: a filter defined there (git-crypt, nbstripout, `git lfs install --local`) was emptied, so what the plugin
 * committed or checked out had not been through it, with no error. Now it runs as the user's own config defines it.
 * One defined only in the repository, where a session can write it, does not run: a command that would store or check
 * out a file it applies to fails (`required`, with nothing to run), and `refused` names it for the error. One with no
 * smudge command (nbstripout) checks out as git itself does.
 */
function guardWithHazards(args, hazards, own) {
  const index = commandAt(args)
  const command = args[index]
  const overrides = []
  const below = []
  const refused = []
  const used = COMPARING.has(command) ? [] : CHECKING_OUT.has(command) ? ['smudge', 'process'] : STORING.has(command) ? ['clean', 'process'] : ['clean', 'smudge', 'process']
  for (const name of new Set([...hazards.filters.keys(), ...hazards.below.keys()])) {
    const key = field => `filter.${name}.${field}`
    const keys = new Set([...(hazards.filters.get(name) ?? []), ...(hazards.below.get(name) ?? [])])
    // One only a submodule defines: the git that runs there compares, and never stores or checks out. But what reaches it
    // counts in this repository too, so a filter this one or the user defines as well keeps to what the command does.
    const needed = hazards.filters.has(name) || ['clean', 'smudge', 'process'].some(field => own.has(key(field))) ? used : []
    const settings = []
    // Git tries no clean or smudge command once `process` is set, even to nothing: one only the repository sets cannot be taken out.
    const trusted = ['clean', 'smudge', 'process'].some(field => own.has(key(field))) && (!keys.has('process') || own.has(key('process')))
    if (trusted) {
      for (const field of keys) settings.push([key(field), own.get(key(field)) ?? ''])
      // What only the repository adds (a smudge beside the user's clean) does not run: a command that needs it fails.
      const partly = !own.has(key('process')) && needed.some(field => keys.has(field) && !own.has(key(field)))
      if (partly) refused.push(name)
      settings.push([key('required'), partly ? 'true' : own.get(key('required')) ?? 'false'])
    } else {
      settings.push([key('clean'), ''], [key('smudge'), ''], [key('process'), ''], [key('required'), String(needed.some(field => keys.has(field)))])
      if (needed.some(field => keys.has(field))) refused.push(name)
    }
    if (hazards.filters.has(name)) overrides.push(...settings)
    if (hazards.below.has(name)) below.push(...settings)
  }
  for (const name of hazards.merges.keys()) overrides.push([`merge.${name}.driver`, own.get(`merge.${name}.driver`) ?? ''])
  for (const name of hazards.textconvs.keys()) overrides.push([`diff.${name}.textconv`, ''])
  // Diff-like commands get the switches that stop an external diff / textconv from the repository's config.
  let commandArgs = args
  if (DIFF_COMMANDS.has(command) && (!args.includes('--no-ext-diff') || !args.includes('--no-textconv'))) {
    const flags = []
    if (!args.includes('--no-ext-diff')) flags.push('--no-ext-diff')
    if (!args.includes('--no-textconv')) flags.push('--no-textconv')
    commandArgs = [...args.slice(0, index + 1), ...flags, ...args.slice(index + 1)]
  }
  return { args: [...GIT_GUARD, ...commandArgs], overrides, below, refused }
}

/** Why the guard does not run a filter, and what to do about it. */
export const filterRefusal = name => `the git filter "${name}" is defined only in this repository's own config, which a session can write, so the plugin does not run it and stores nothing unfiltered. To allow it, define the same filter in your global git config: git config --global filter.${name}.clean "...", and .smudge / .process as the repository has them`

/**
 * The filters a git command run in `cwd` would fail on, by name.
 * @param {string} command - the git command.
 * @param {string} cwd - where it would run.
 * @returns {Promise<Array<string>>} filter names.
 */
export async function filtersNotRun(command, cwd) {
  return (await guardedAsync([command], {}, { cwd })).refused
}

/** What git printed, led by the reason when it failed on a filter the guard would not run. */
function explained(refused, stderr) {
  const failed = refused.length === 0 ? null : /(?:clean|smudge) filter '?(.+?)'? failed/.exec(String(stderr ?? ''))
  if (failed === null || !refused.includes(failed[1])) return stderr
  return `${filterRefusal(failed[1])}\n${stderr}`
}

function explainError(error, refused) {
  const text = explained(refused, error.stderr)
  if (text !== error.stderr) Object.assign(error, { stderr: text, message: text.split('\n')[0] })
  return error
}

/**
 * `keepHooksPath` leaves the repository's core.hooksPath readable for the two questions that ask where its hooks are
 * (`config --get core.hooksPath`, `rev-parse --git-path hooks/...`): neither runs one. `keepCredentials` (DSH #6 L2) is
 * for the plugin's own working tree (lib/update.js), whose remote may need the user's saved credentials.
 */
function commandLine(args, hazards, own, keepCredentials) {
  const call = guardWithHazards(args, hazards, own)
  return keepCredentials === true ? { ...call, args: [...GIT_GUARD.slice(0, GIT_GUARD.indexOf('credential.helper=') - 1), ...call.args.slice(GIT_GUARD.length)] } : call
}

const askedForHooks = args => ({ args: ['-c', 'core.fsmonitor=false', ...args], overrides: [], below: [], refused: [] })

function guarded(args, guard, options) {
  if (guard.keepHooksPath === true) return askedForHooks(args)
  const hazards = localHazards(options, args[commandAt(args)])
  return commandLine(args, hazards, ownDriversSync(hazards, options), guard.keepCredentials)
}

async function guardedAsync(args, guard, options) {
  if (guard.keepHooksPath === true) return askedForHooks(args)
  const hazards = await localHazardsAsync(options, args[commandAt(args)])
  return commandLine(args, hazards, await ownDriversAsync(hazards, options), guard.keepCredentials)
}

/** execFileSync('git', ...), guarded. */
export function gitSync(args, options = {}, guard = {}) {
  gitCounts.sync += 1
  const call = guarded(args, guard, options)
  try {
    return execFileSync('git', call.args, started(options, call.overrides, call.below))
  } catch (error) {
    throw explainError(error, call.refused)
  }
}

/** spawnSync('git', ...), guarded: a non-zero exit is data (`status`), not an exception. */
export function gitSpawnSync(args, options = {}) {
  gitCounts.sync += 1
  const call = guarded(args, {}, options)
  return spawnSync('git', call.args, started(options, call.overrides, call.below))
}

/** execFile('git', ...), guarded; returns the child process. */
export function gitFile(args, options, callback, guard = {}) {
  gitCounts.async += 1
  const call = guarded(args, guard, options)
  return execFile('git', call.args, started(options, call.overrides, call.below), (error, stdout, stderr) => callback(error, stdout, explained(call.refused, stderr)))
}

/**
 * Git without holding the event loop: resolves `{ stdout, stderr }` on exit 0, rejects with the error (its `code`,
 * `stdout`, `stderr`) otherwise, as util.promisify(execFile) does.
 */
export function gitAsync(args, options = {}, guard = {}) {
  return guardedAsync(args, guard, options).then(call => new Promise((done, fail) => {
    gitCounts.async += 1
    const child = execFile('git', call.args, started(options, call.overrides, call.below), (error, stdout, stderr) => {
      if (error) fail(explainError(Object.assign(error, { stdout, stderr }), call.refused))
      else done({ stdout, stderr })
    })
    if (options.input !== undefined) child.stdin.end(options.input)
  }))
}
