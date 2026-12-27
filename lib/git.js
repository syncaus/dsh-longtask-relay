/**
 * Every git the plugin runs goes through here (review of 1.15.0, M29). The plugin runs git in the host process, outside
 * any session's sandbox and with the host's credentials, while a session may write the repository's config and hooks:
 * a `core.fsmonitor` program, a hook (post-checkout, post-merge, pre-commit), a configured filter/merge/diff driver or a
 * submodule's `diff.external` named there would run with them. So no hook, fsmonitor, attributes file, signing, custom
 * filter/merge/textconv driver or external diff runs; `-c` settings reach the git a submodule runs too
 * (GIT_CONFIG_PARAMETERS). Callers keep away from `--submodule=diff`, which hands the diff to the submodule's own config.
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
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'log.showSignature=false',
  '-c', 'credential.helper=',
])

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
function started(options, overrides = []) {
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

/** The local config files git reads for a directory: the repository's common config, a worktree's own, and config.worktree. */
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
      return files
    }
    const parent = dirname(dir)
    if (parent === dir) return []
    dir = parent
  }
}

/** Driver names a repository's own config lets git run; each is overridden with an empty command below. */
function localHazards(cwd) {
  return hazardsFromFiles(localConfigFiles(cwd), cwd)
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
      return files
    }
    const parent = dirname(dir)
    if (parent === dir) return []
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

function hazardSets(entries) {
  const filters = new Set()
  const merges = new Set()
  const textconvs = new Set()
  for (const { section, subsection, key, value } of entries) {
    if (subsection === undefined || value === '') continue
    if (section === 'filter' && ['clean', 'smudge', 'process'].includes(key)) filters.add(subsection)
    else if (section === 'merge' && key === 'driver') merges.add(subsection)
    else if (section === 'diff' && key === 'textconv') textconvs.add(subsection)
  }
  return { filters: [...filters], merges: [...merges], textconvs: [...textconvs] }
}

/**
 * The command line after `git`. `keepHooksPath` leaves the repository's core.hooksPath readable for the two questions
 * that ask where its hooks are (`config --get core.hooksPath`, `rev-parse --git-path hooks/...`): neither runs one.
 */
function guardWithHazards(args, hazards) {
  const overrides = []
  for (const name of hazards.filters) {
    overrides.push([`filter.${name}.clean`, ''], [`filter.${name}.smudge`, ''], [`filter.${name}.process`, ''])
  }
  for (const name of hazards.merges) overrides.push([`merge.${name}.driver`, ''])
  for (const name of hazards.textconvs) overrides.push([`diff.${name}.textconv`, ''])
  // Diff-like commands get the switches that stop an external diff / textconv from the repository's config.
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
  const command = args[index]
  let commandArgs = args
  if (DIFF_COMMANDS.has(command) && (!args.includes('--no-ext-diff') || !args.includes('--no-textconv'))) {
    const flags = []
    if (!args.includes('--no-ext-diff')) flags.push('--no-ext-diff')
    if (!args.includes('--no-textconv')) flags.push('--no-textconv')
    commandArgs = [...args.slice(0, index + 1), ...flags, ...args.slice(index + 1)]
  }
  return { args: [...GIT_GUARD, ...commandArgs], overrides }
}

function guarded(args, keepHooksPath, options) {
  if (keepHooksPath) return { args: ['-c', 'core.fsmonitor=false', ...args], overrides: [] }
  return guardWithHazards(args, localHazards(options?.cwd))
}

async function guardedAsync(args, keepHooksPath, options) {
  if (keepHooksPath) return { args: ['-c', 'core.fsmonitor=false', ...args], overrides: [] }
  return guardWithHazards(args, await hazardsFromFilesAsync(await localConfigFilesAsync(options?.cwd), options?.cwd))
}

/** execFileSync('git', ...), guarded. */
export function gitSync(args, options = {}, { keepHooksPath = false } = {}) {
  gitCounts.sync += 1
  const call = guarded(args, keepHooksPath, options)
  return execFileSync('git', call.args, started(options, call.overrides))
}

/** spawnSync('git', ...), guarded: a non-zero exit is data (`status`), not an exception. */
export function gitSpawnSync(args, options = {}) {
  gitCounts.sync += 1
  const call = guarded(args, false, options)
  return spawnSync('git', call.args, started(options, call.overrides))
}

/** execFile('git', ...), guarded; returns the child process. */
export function gitFile(args, options, callback, { keepHooksPath = false } = {}) {
  gitCounts.async += 1
  const call = guarded(args, keepHooksPath, options)
  return execFile('git', call.args, started(options, call.overrides), callback)
}

/**
 * Git without holding the event loop: resolves `{ stdout, stderr }` on exit 0, rejects with the error (its `code`,
 * `stdout`, `stderr`) otherwise, as util.promisify(execFile) does.
 */
export function gitAsync(args, options = {}, guard = {}) {
  return guardedAsync(args, guard.keepHooksPath === true, options).then(call => new Promise((done, fail) => {
    gitCounts.async += 1
    const child = execFile('git', call.args, started(options, call.overrides), (error, stdout, stderr) => {
      if (error) fail(Object.assign(error, { stdout, stderr }))
      else done({ stdout, stderr })
    })
    if (options.input !== undefined) child.stdin.end(options.input)
  }))
}
