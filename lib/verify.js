/**
 * The plugin's own run of a feature's verify command.
 *
 * A session's "it passed" is a claim; this runs the command in the chain's
 * workspace and records what actually happened: exit code, duration, the tail of
 * the output, and the git commit it ran against. The command runs in the Host
 * process, outside the session's sandbox, which is why commands need a human's
 * approval before they run (see the engine's `verifyFeatures`).
 */
import { execFileSync, spawn } from 'node:child_process'
import { gitAsync, gitFile, gitSync, repositoryNames, withoutRepository } from './git.js'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { lstat, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import { endTrees } from './end-tree.js'

/** Characters of combined output kept from the end of a run. */
const OUTPUT_TAIL = 2000
/** GitHub #112: how much of a command's output end is kept for the file a failed final run leaves (a few hundred lines). */
const OUTPUT_LOG = 64 * 1024

/** Root command names a feature's `verify` may reference instead of a command line. */
export const ROOT_COMMANDS = Object.freeze(['statusCheck', 'verifyFast', 'verifyFull'])
/** GitHub #49: the slot a project-level command takes in setVerify and the proposals, and back. */
// GitHub #106: remoteGate, run at the finish after every local command passed (a CI run of the commit, say), takes a slot
// too; unlike the others a feature's verify may not name it.
export const ROOT_SLOTS = Object.freeze({ '@full': 'verifyFull', '@fast': 'verifyFast', '@status': 'statusCheck', '@remote': 'remoteGate' })
export const SLOT_OF = Object.freeze({ verifyFull: '@full', verifyFast: '@fast', statusCheck: '@status', remoteGate: '@remote' })

/**
 * GitHub #37/#49: why a command with a line break is refused, and what it reads as one line: a long command copied
 * from a terminal carries the terminal's wrap as a line break where there was a space.
 * @param {string} text - the command.
 * @returns {{ at: number, joined: string }|null} the first break (1-based character) and the one-line form; null without one.
 */
export function lineBreakOf(text) {
  const value = String(text ?? '')
  const index = value.search(/[\r\n]/)
  if (index < 0) return null
  return { at: index + 1, joined: value.replace(/[ \t]*(?:\r\n|\r|\n)+[ \t]*/g, ' ').trim() }
}

/** The checks a command runs, by name: what a replacement may drop without saying so. */
const CHECK_WORDS = /\b(?:vitest|jest|mocha|pytest|playwright|cypress|eslint|lint|tsc|typecheck|build|test|tests|cargo|gradle|mvn|make|go\s+(?:test|build|vet))\b/gi

/**
 * GitHub #49: the checks an old command ran that a new one does not, so a person replacing it sees it replaces, not adds.
 * @param {string} previous - the command now.
 * @param {string} next - the one to take its place.
 * @returns {Array<string>} the check words of the old command missing from the new one.
 */
export function droppedChecks(previous, next) {
  const words = text => new Set((String(text ?? '').match(CHECK_WORDS) ?? []).map(word => word.toLowerCase().replace(/\s+/g, ' ')))
  const after = words(next)
  return [...words(previous)].filter(word => !after.has(word))
}

/** What an added part of a command may not hold: anything that could decide the exit code instead of the old command. */
const LOOSENING = /\|\||;|#|`|\r|\n|(?:^|[^&])&(?:[^&]|$)/

/**
 * Whether a new verify command only adds to the old one: it starts with the old command whole and chains more after
 * it with `&&`, so the old command runs as before and must pass first (a part put in front could change where or how
 * it runs, as `cd elsewhere &&` or `exit 0 &&` would); what it adds holds no `||`, `;`, lone `&`, comment, backtick
 * or line break, anything that could decide the exit code instead (`2>&1` is refused with them: a human approves it).
 * @param {string} previous - the command it replaces.
 * @param {string} next - the proposed command.
 * @returns {boolean} whether it loosens nothing.
 */
export function extendsCommand(previous, next) {
  const old = String(previous ?? '').trim()
  const now = String(next ?? '').trim()
  if (old.length === 0 || now === old) return false
  // GitHub #82 V13: a root name (verifyFull) stands for the root command; `verifyFull && x` would run a program of that name.
  if (ROOT_COMMANDS.includes(old)) return false
  const added = now.startsWith(`${old} && `) ? now.slice(old.length + 4) : null
  // Starting with the old command whole, it keeps every check of it: nothing to compare word by word.
  return added !== null && added.trim().length > 0 && !LOOSENING.test(added)
}

/**
 * The command line one feature's verify resolves to.
 * @param {{ verify?: string }} feature - normalized feature.
 * @param {{ statusCheck?: string, verifyFast?: string, verifyFull?: string }} document - normalized features document.
 * @returns {string} command line; empty when there is nothing to run.
 */
/** P6: words of a command that name a script it runs. */
// GitHub #82 V10: go run, php, perl, and cmd.exe's batch files too.
const SCRIPT_FILE = /\.(?:mjs|cjs|js|ts|mts|sh|bash|py|ps1|rb|go|php|pl|cmd|bat)$/i
/** P6: calls that run tests, a build, or a type check: a command without any checks less than it seems to. */
const TEST_OR_BUILD = /\b(?:test|tests|jest|vitest|mocha|pytest|unittest|playwright|cypress|tsc|build|lint|eslint|cargo|gradle|mvn|make|ctest|phpunit|rspec|go\s+(?:test|build|vet))\b/i

/** Retro P3: interpreters whose entry argument is the script they run. */
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'python2', 'py', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'ruby', 'perl', 'pwsh', 'powershell', 'tsx', 'ts-node', 'ts-node-esm'])
/** Retro P3: interpreters that take a command string (`-c`, `-Command`) and run it as shell. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell'])
const POWERSHELLS = new Set(['pwsh', 'powershell'])
/** Retro P3: the option that makes an interpreter run inline code instead of a file (`-e` is that for node, not for sh). */
function evalFlags(base) {
  if (['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node', 'ts-node-esm'].includes(base)) return ['-e', '--eval', '-p', '--print']
  if (base === 'ruby') return ['-e']
  if (base === 'perl') return ['-e', '-E']
  if (['python', 'python3', 'python2', 'py'].includes(base)) return ['-c']
  return []
}
/** Retro P3: interpreter options that take a value (a script file given as one runs too: a preload, `-File`). */
const VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '-C', '--conditions', '--input-type', '-o', '-O', '+o', '+O', '--rcfile', '--init-file'])
/** Retro P3: the same for powershell, whose options are case-insensitive (compared lowercased). */
const PS_VALUE_OPTIONS = new Set(['-file', '-executionpolicy', '-ep', '-windowstyle', '-version', '-inputformat', '-outputformat', '-workingdirectory', '-wd', '-configurationname', '-psconsolefile', '-settingsfile'])
/** Retro P3: test runners reached as `<interpreter> -m <module>`: the files they are given run. */
const TEST_MODULES = new Set(['pytest', 'unittest', 'py.test'])
/** Retro P3: programs that only read the files they are given; the target of one is not something a verify command runs. */
const READ_ONLY = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'test', '[', '[[', 'head', 'tail', 'wc', 'diff', 'cmp', 'ls', 'stat', 'findstr', 'select-string', 'sls', 'get-content', 'test-path', 'get-childitem', 'file', 'sort', 'uniq', 'md5sum', 'sha1sum', 'sha256sum', 'echo', 'printf', 'true', 'false', 'exit'])
const GIT_READ = new Set(['show', 'diff', 'log', 'status', 'blame', 'ls-files', 'rev-parse', 'cat-file', 'grep', 'describe', 'rev-list', 'merge-base'])
/** Retro P3: words in front of a command that only change how it runs, or shell syntax that leads into the next command. */
const PLAIN_PREFIXES = new Set(['!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '}', 'cross-env', 'cross-env-shell', 'nohup'])
/** Retro P3: wrappers with options; the value is the options that take a value. */
const OPTION_PREFIXES = { env: ['-u', '-C', '-S'], sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U'], xargs: ['-n', '-I', '-P', '-d', '-L', '-s', '-E', '-a'], nice: ['-n'], time: [], exec: ['-a'], command: [], 'xvfb-run': ['-n', '-s', '-e', '-f', '-l'] }

/** @private Words of a command line, quotes taken off, with `&&`, `||`, `;`, `|`, `&`, `(`, `)`, `` ` `` as separators ({ op }). */
function shellWords(command) {
  const words = []
  let word = ''
  let quote = null
  let has = false
  const flush = () => {
    if (has) words.push(word)
    word = ''
    has = false
  }
  const text = String(command)
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote !== null) {
      if (char === quote) quote = null
      else word += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      has = true
      continue
    }
    if (/\s/.test(char)) {
      flush()
      continue
    }
    if ('&|;()`'.includes(char)) {
      flush()
      const pair = text.slice(i, i + 2)
      const double = pair === '&&' || pair === '||'
      words.push({ op: double ? pair : char })
      if (double) i += 1
      continue
    }
    word += char
    has = true
  }
  flush()
  return words
}

/**
 * Retro P3: the script words of one simple command. Failing safe: only a program known to merely read its files
 * (`READ_ONLY`) leaves its arguments out; an interpreter is read by its options (an entry script, a preload, a
 * `-c` string parsed again, a test runner's files); any other program contributes every word that looks like a
 * script, as before this change.
 * @private
 * What a read-only program reads still runs when it goes on to something else: its output piped on (`cat x.sh | bash`)
 * or taken in as text (`$(cat x.sh)`, backticks, `<(...)`); the file a `<` feeds in runs too (`bash < x.sh`).
 * @param {Array<string>} segment - the words of one simple command.
 * @param {number} depth - how many `-c` strings deep this is.
 * @param {{ piped?: boolean, substituted?: boolean }} [context] - its output goes to a pipe; the line substitutes commands.
 * @returns {Array<string>} the script words.
 */
function executedWords(segment, depth, context = {}) {
  const fed = []
  const kept = []
  for (let i = 0; i < segment.length; i += 1) {
    const word = segment[i]
    const attached = /^0?<([^<(].*)$/.exec(word)
    if (word === '<' || word === '0<' || attached !== null) {
      const target = attached === null ? segment[(i += 1)] : attached[1]
      if (target !== undefined && SCRIPT_FILE.test(target)) fed.push(target)
      continue
    }
    kept.push(word)
  }
  // GitHub #80: output written to a file (`cat x.txt > y.sh`) may be run after, as output piped on may.
  // Standard output into a script file only: `2>/dev/null`, `>&2`, `> out.txt` write nothing that would be run.
  const writes = kept.some((word, at) => {
    const out = /^1?>>?(.*)$/.exec(word)
    if (out === null) return false
    const target = out[1] !== '' ? out[1] : kept[at + 1]
    return target !== undefined && SCRIPT_FILE.test(target)
  })
  return [...fed, ...commandWords(kept, depth, writes ? { ...context, writes: true } : context)]
}

/** @private `executedWords` for a command with its `<` redirections taken out. */
function commandWords(segment, depth, context) {
  let words = [...segment]
  // Environment assignments, wrappers, shell syntax, timeouts and package runners in front of the command.
  for (;;) {
    const head = words[0]
    if (head === undefined) return []
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || PLAIN_PREFIXES.has(head)) {
      words = words.slice(1)
      continue
    }
    if (Object.hasOwn(OPTION_PREFIXES, head)) {
      words = words.slice(1)
      while (words[0]?.startsWith('-')) words = words.slice(OPTION_PREFIXES[head].includes(words[0]) ? 2 : 1)
      continue
    }
    if (head === 'timeout') {
      words = words.slice(1)
      while (words[0]?.startsWith('-')) words = words.slice(['-k', '-s', '--kill-after', '--signal'].includes(words[0]) ? 2 : 1)
      words = words.slice(1) // the duration
      continue
    }
    if (head === 'npx' || head === 'bunx' || head === 'pnpx') {
      words = words.slice(1)
      while (words[0]?.startsWith('-')) words = words.slice(1)
      continue
    }
    if ((head === 'pnpm' || head === 'yarn' || head === 'bun') && ['exec', 'dlx', 'x'].includes(words[1])) {
      words = words.slice(2)
      continue
    }
    if ((head === 'pnpm' || head === 'yarn') && INTERPRETERS.has(words[1])) {
      words = words.slice(1)
      continue
    }
    if ((head === 'uv' || head === 'poetry') && words[1] === 'run') {
      words = words.slice(2)
      continue
    }
    break
  }
  const name = words[0]
  if (name === 'source' || name === '.') return words[1] === undefined ? [] : [words[1]]
  // GitHub #80: what is copied, moved or linked may be run under its new name (`cp x.txt y.sh; bash y.sh`).
  if (['cp', 'mv', 'ln', 'install', 'copy', 'copy-item', 'move-item'].includes(name.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase())) {
    return words.slice(1).filter(word => !word.startsWith('-') && /[./\\]/.test(word))
  }
  if (SCRIPT_FILE.test(name)) return [name]
  // GitHub #82 V10: a program of the workspace's own, by a relative path (./scripts/check), is itself what runs.
  if (/[\\/]/.test(name) && !isAbsolute(name) && !/^~/.test(name)) return [name]
  // GitHub #82 V10: a package script or a make target runs what package.json or the Makefile says.
  if (['npm', 'pnpm', 'yarn'].includes(name) && words.length > 1) return ['package.json']
  if (name === 'make' || name === 'gmake') return ['Makefile']
  const base = name.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase()
  const reads = READ_ONLY.has(base) || (base === 'git' && GIT_READ.has(words[1]))
  if (reads && context.writes === true) return words.slice(1).filter(word => !word.startsWith('-') && !/>/.test(word) && /[./\\]/.test(word) && !/^(?:\/dev\/null|nul)$/i.test(word))
  if (reads && context.piped !== true && context.substituted !== true) return []
  if (reads) return words.slice(1).filter(word => SCRIPT_FILE.test(word))
  if (!INTERPRETERS.has(base)) {
    // Not known: every script-looking word, a quoted command (`ssh host "bash x.sh"`) read again.
    const out = []
    for (const word of words) {
      if (/\s/.test(word) && depth < MAX_DEPTH) out.push(...scriptNames(word, depth + 1))
      else if (SCRIPT_FILE.test(word)) out.push(word)
    }
    return out
  }
  let rest = words.slice(1)
  let allFiles = rest.includes('--test')
  if ((base === 'bun' || base === 'deno') && rest[0] === 'run') rest = rest.slice(1)
  if ((base === 'bun' || base === 'deno') && rest[0] === 'test') {
    rest = rest.slice(1)
    allFiles = true
  }
  const shell = SHELLS.has(base)
  const powershell = POWERSHELLS.has(base)
  const evals = evalFlags(base)
  const out = []
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]
    const key = powershell ? word.toLowerCase() : word
    if (shell && (powershell ? key === '-command' || key === '-c' : word === '-c')) {
      const text = powershell ? rest.slice(i + 1).join(' ') : rest[i + 1]
      if (text !== undefined && depth < MAX_DEPTH) out.push(...scriptNames(text, depth + 1))
      return out
    }
    if (evals.includes(word) || key === '-encodedcommand') return out
    if (word === '-m' && TEST_MODULES.has(rest[i + 1])) {
      for (const file of rest.slice(i + 2)) if (SCRIPT_FILE.test(file)) out.push(file)
      return out
    }
    if (word === '-m') return out
    if (word.startsWith('-') || word.startsWith('+')) {
      const eq = word.indexOf('=')
      const option = eq < 0 ? key : key.slice(0, eq)
      if (powershell ? PS_VALUE_OPTIONS.has(option) : VALUE_OPTIONS.has(option)) {
        const value = eq < 0 ? rest[(i += 1)] : word.slice(eq + 1)
        if (value !== undefined && SCRIPT_FILE.test(value)) out.push(value)
      }
      continue
    }
    if (!SCRIPT_FILE.test(word)) {
      if (allFiles) continue
      // GitHub #80: an interpreter's first operand is its program whatever it is named (`bash x.txt`); a word that is
      // no path (a module name, a URL) is left out.
      if (out.length === 0 && /^[\w.-][\w./\\-]*$/.test(word) && /[./\\]/.test(word) && !/^\w+:\/\//.test(word)) out.push(word)
      return out
    }
    out.push(word)
    if (!allFiles) return out
  }
  return out
}

/**
 * @private Whether a command may run what a pipe feeds it: an interpreter given no program of its own (`bash`,
 * `sh -s`, `node -`) does, and so may a program this does not know (`xargs`, `ssh host`); a read-only program
 * (`wc -l`, `grep`) and an interpreter running its own script or inline code (`node check.mjs`) take it as data.
 * @param {Array<string>} segment - the words of the command the pipe goes to.
 * @returns {boolean}
 */
function runsInput(segment) {
  let words = segment.filter(word => !/^0?</.test(word))
  for (;;) {
    const head = words[0]
    if (head === undefined) return false
    // What xargs runs takes its input as arguments: `xargs -0 node -e` runs the text it is fed.
    if (head === 'xargs') return true
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || PLAIN_PREFIXES.has(head) || Object.hasOwn(OPTION_PREFIXES, head) || ['timeout', 'npx', 'bunx', 'pnpx'].includes(head)) {
      words = words.slice(1)
      while (words[0]?.startsWith('-')) words = words.slice(1)
      if (head === 'timeout' && words[0] !== undefined) words = words.slice(1)
      continue
    }
    break
  }
  const base = words[0].split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase()
  if (READ_ONLY.has(base) || (base === 'git' && GIT_READ.has(words[1]))) return false
  if (!INTERPRETERS.has(base)) return true
  const inline = [...evalFlags(base), '-c', '-m', '-command', '-file', '-encodedcommand']
  return !words.slice(1).some(word => SCRIPT_FILE.test(word) || inline.includes(word.toLowerCase()))
}

/** @private How deep `-c` strings and quoted commands are read again. */
const MAX_DEPTH = 4

/**
 * @private The script words of a whole command line, `&&` / `||` / `;` / `|` / `&` taking it apart.
 * @param {string} command - command line.
 * @param {number} [depth] - how many strings deep this is.
 * @returns {Array<string>} script words, in order.
 */
function scriptNames(command, depth = 0, within = false) {
  // A line that substitutes commands: what a read-only program there reads becomes text another command runs.
  const substituted = within || /\$\(|`|<\(/.test(String(command))
  const segments = [{ words: [], op: null }]
  for (const word of shellWords(command)) {
    if (typeof word === 'string') segments.at(-1).words.push(word)
    else {
      segments.at(-1).op = word.op
      segments.push({ words: [], op: null })
    }
  }
  const out = []
  // GitHub #82 V10: `cd scripts && node check.mjs` runs scripts/check.mjs: a plain cd is followed for what comes after it.
  let dir = ''
  segments.forEach(({ words, op }, index) => {
    if (words[0] === 'cd' && words.length === 2 && !isAbsolute(words[1]) && !/^[~$-]/.test(words[1])) {
      dir = dir === '' ? words[1] : `${dir}/${words[1]}`
      return
    }
    // Any later stage of the same pipeline may run it: `cat x.sh | grep -v '^#' | bash`.
    let piped = false
    for (let next = index; segments[next]?.op === '|' && !piped; next += 1) piped = runsInput(segments[next + 1]?.words ?? [])
    const names = executedWords(words, depth, { piped, substituted })
    out.push(...(dir === '' ? names : names.map(name => (isAbsolute(name) ? name : `${dir}/${name}`))))
    // A substitution inside a quoted word (`node -e "$(cat x.js)"`, `bash <<<"$(cat x.sh)"`) is read as its own line.
    for (const word of words) {
      if (depth >= MAX_DEPTH) break
      for (const inner of word.match(/\$\((.*)\)|`([^`]*)`/g) ?? []) {
        out.push(...scriptNames(inner.startsWith('`') ? inner.slice(1, -1) : inner.slice(2, -1), depth + 1, true))
      }
    }
  })
  return out
}

/**
 * GitHub #68: a command that only reads: every part a program known to merely read (`grep`, `test`, `git merge-base`,
 * `cat`), joined by `&&`, `||`, `;` or a pipe; nothing written (`>`), run in the background, in a subshell or substituted.
 * Such a command needs no human's approval even where verify commands do (`requireCommandApproval`): it changes nothing.
 * @param {string} command - verify command line.
 * @returns {boolean}
 */
export function readOnlyCommand(command) {
  const text = String(command ?? '')
  // GitHub #82 V8: judged as bash reads it; without Git Bash on Windows the command runs in cmd.exe, which splits on & in
  // quotes and runs a test.cmd of the workspace for `test`.
  if (process.platform === 'win32' && findGitBash() === null) return false
  // No redirect, substitution, variable or escape at all ($'\x24(' spells "$(", a backslash hides a quote from the split).
  if (text.trim() === '' || /[>`\r\n$\\]|<\(/.test(text)) return false
  // Review of 1.15.0 (M28): on Windows it may run in PowerShell, where `cat env:NAME` or `cat HKCU:/x` reads a provider,
  // @name splats and { } is a script block.
  if (process.platform === 'win32' && /[:@{},]/.test(text)) return false
  const parts = [[]]
  for (const word of shellWords(text)) {
    if (typeof word === 'string') parts.at(-1).push(word)
    else if (['&&', '||', ';', '|'].includes(word.op)) parts.push([])
    else return false
  }
  return parts.every((words) => {
    // A bare program name only: ./grep or scripts/cat is the workspace's own file; no NAME=value before it (PATH,
    // LD_PRELOAD, GIT_CONFIG_*); no test -v (it evaluates an array subscript).
    if (words.length === 0 || /[\\/=]/.test(words[0]) || (['test', '['].includes(words[0]) && words.includes('-v'))) return false
    // GitHub #82 V13: only files of the workspace: what it reads goes back to the session (the failure's output).
    // An option and its path written together (-f/etc/x, -f../x) are read without the option. A link inside the workspace
    // to a file outside it cannot be told from here: left as it is.
    if (words.slice(1).map(word => word.replace(/^-+[A-Za-z]*/, '')).some(word => /(^|=)([A-Za-z]:|\/|~)/.test(word) || /(^|[\/=])\.\.([\/]|$)/.test(word))) return false
    const base = words[0].toLowerCase()
    return HARMLESS.has(base) || (base === 'git' && GIT_HARMLESS.has(words[1]))
  })
}

/**
 * GitHub #68: programs that neither write nor run anything else, whatever their arguments (`sort -o` and `uniq` write,
 * `rg --pre` runs a program: not here). Git only where its repository config cannot make it run a program
 * (no diff driver, textconv, pager or fsmonitor: ls-files and describe refresh the index, which runs core.fsmonitor, and so do `rev-parse :path` and `rev-list --indexed-objects`).
 * `[[` and `printf` are left out: `[[ x -eq y ]]` and `printf -v` evaluate an array subscript, which can run a command.
 */
const HARMLESS = new Set(['grep', 'egrep', 'fgrep', 'test', '[', 'cat', 'head', 'tail', 'wc', 'cmp', 'ls', 'stat', 'md5sum', 'sha1sum', 'sha256sum', 'echo', 'true', 'false', 'exit', 'findstr', 'select-string', 'sls', 'get-content', 'test-path'])
// GitHub #82 V9: none. merge-base fetches missing objects lazily in a partial clone, and the fetch runs what the
// repository's config names (an ext:: remote): a session can write that config.
const GIT_HARMLESS = new Set([])

/** GitHub #100: verify scripts as last read, by path, kept while their size and modification time stay the same. */
const SCRIPT_CACHE = new Map()

/**
 * Retro P3: the paths (relative to `cwd`, `/` separators) of the scripts a verify command runs, whether they exist or not.
 * @param {string} command - verify command line.
 * @param {string} cwd - the directory it runs in.
 * @returns {Array<string>} paths.
 */
export function executedPaths(command, cwd) {
  return [...new Set(scriptNames(command).map(name => relative(cwd, isAbsolute(name) ? name : resolve(cwd, name)).split('\\').join('/')))]
}

/**
 * P6: the script files a verify command runs, as they are on disk now. Retro P3: only the scripts it runs
 * (`executedWords`): a file a read-only program (grep / cat / test) is given, changed by another feature, no longer
 * takes its approval back. Paths resolve against `cwd`, as before (a `cd` inside the command is not followed).
 * @param {string} command - verify command line.
 * @param {string} cwd - the directory it runs in.
 * @returns {Array<{ path: string, hash: string, text: string }>} scripts that exist, path relative to cwd with / separators.
 */
export function verifyScripts(command, cwd, { strict = false } = {}) {
  const out = []
  const seen = new Set()
  for (const name of scriptNames(command)) {
    const path = isAbsolute(name) ? name : resolve(cwd, name)
    if (seen.has(path)) continue
    seen.add(path)
    try {
      const stats = statSync(path)
      if (!stats.isFile()) continue
      // GitHub #100: the status the panel polls lists every chain's commands; a script unchanged on disk is not read
      // and hashed again each time.
      // Log review (12-16): only a file last changed well before it was read is trusted by size and time: one written
      // again within the file system's clock tick (about 16 ms on Windows) keeps the same time, and an edit of the same
      // length slipped by (git's "racy clean").
      let known = SCRIPT_CACHE.get(path)
      if (strict || known === undefined || !known.settled || known.mtimeMs !== stats.mtimeMs || known.size !== stats.size) {
        const text = readFileSync(path, 'utf8')
        known = { mtimeMs: stats.mtimeMs, size: stats.size, settled: Date.now() - stats.mtimeMs > 2000, text, hash: createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex') }
        if (SCRIPT_CACHE.size >= 500) SCRIPT_CACHE.clear()
        SCRIPT_CACHE.set(path, known)
      }
      out.push({ path: relative(cwd, path).split('\\').join('/'), hash: known.hash, text: known.text })
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error
    }
  }
  return out
}

/**
 * Review of 1.15.0 (H03): one digest of the scripts a verify command runs (path and content), wherever they are: a
 * script in `.relay/`, which the content fingerprint leaves out, changed and approved again, does not keep the old pass.
 * @param {string} command - verify command line.
 * @param {string} cwd - the directory it runs in.
 * @returns {string} the digest, '' when the command runs no script file.
 */
export function scriptsDigest(command, cwd) {
  const scripts = verifyScripts(command, cwd)
  if (scripts.length === 0) return ''
  const hash = createHash('sha256')
  for (const script of scripts) hash.update(script.path).update('\0').update(script.hash).update('\0')
  return hash.digest('hex')
}

/**
 * P6: what a human approving a verify command should know: hints only, nothing is refused on them.
 * @param {{ command: string, scripts: Array<{ path: string, text: string }>, truthDir: string|undefined, cwd: string, uses: number, total: number }} input - the command and its context.
 * @returns {Array<'inTruthDir'|'shared'|'noChecks'|'textOnly'|'bytes'|'cleanTree'|'remoteCi'>} hint codes.
 */
export function verifyHints({ command, scripts, truthDir, cwd, uses, total }) {
  const hints = []
  // A script inside the truth source is written by the sessions the command is meant to judge.
  if (truthDir !== undefined && scripts.some(script => !relative(truthDir, resolve(cwd, script.path)).startsWith('..'))) hints.push('inTruthDir')
  // One script for every feature decides little per feature: usually it only reads a list.
  if (total >= 3 && uses === total && scripts.length > 0) hints.push('shared')
  if (!TEST_OR_BUILD.test(command) && !scripts.some(script => TEST_OR_BUILD.test(script.text))) hints.push('noChecks')
  // GitHub #106: a command that only reads text (grep a config, node -e that reads a file and looks for words) proves the
  // file says it, not that it runs.
  if (textOnlyVerify(command, scripts)) hints.push('textOnly')
  hints.push(...fragileHints(command, scripts))
  return hints
}

/**
 * codex-relay #8: what makes a verify command fail after a merge though the feature still works: comparing file bytes
 * (a checkout may change line endings), needing a clean work tree, or reading a CI run that must exist for this commit.
 * @param {string} command - the command line.
 * @param {Array<{ text: string }>} scripts - the scripts it runs.
 * @returns {Array<'bytes'|'cleanTree'|'remoteCi'>} hint codes.
 */
export function fragileHints(command, scripts) {
  const texts = [String(command ?? ''), ...scripts.map(script => String(script.text ?? ''))]
  const has = pattern => texts.some(text => pattern.test(text))
  return [
    ...(has(/\b(?:createHash\s*\(|sha(?:1|256|512)sum\b|md5sum\b|hashlib\.|Get-FileHash\b)/i) ? ['bytes'] : []),
    ...(has(/\bstatus['",\s]+--porcelain\b/) ? ['cleanTree'] : []),
    ...(has(/\bgh['",\s]+(?:run|pr['",\s]+checks)\b/) ? ['remoteCi'] : []),
  ]
}

/** GitHub #106: inline code that reads files, and does nothing else that runs or calls anything. */
const INLINE_CODE = /^\s*(?:node|python3?|py)\s+(?:-e|-c|--eval)\s+(['"])([\s\S]*)\1\s*$/
const READS_FILE = /\b(?:readFileSync|readFile|open\s*\(|read_text\s*\()/
const RUNS_SOMETHING = /\b(?:child_process|spawn|exec|execSync|execFile|fork|subprocess|os\.system|popen|fetch|(?:https?|net)\s*\.\s*[A-Za-z_]|import\s*\(|require\s*\(\s*['"](?!(?:node:)?(?:fs|path)['"]))/

/**
 * GitHub #106: whether a verify command only reads text: a read-only shell line that reads file contents (grep, cat,
 * ...), or an inline node / python program that reads files and runs nothing. It proves what a file says, not that it
 * works (a CI workflow whose keywords are all there never ran once).
 * @param {string} command - the command line.
 * @returns {boolean}
 */
export function textOnlyCommand(command) {
  const text = String(command ?? '').trim()
  if (text.length === 0) return false
  const inline = INLINE_CODE.exec(text)
  if (inline !== null) return READS_FILE.test(inline[2]) && !RUNS_SOMETHING.test(inline[2])
  return readOnlyCommand(text) && /\b(?:grep|egrep|fgrep|findstr|select-string|sls|cat|get-content|head|tail)\b/i.test(text)
}

/** GitHub #106: a static import of anything but fs and path: the script calls code, not only reads text. */
const STATIC_IMPORT = /(?:^|\n)\s*import\s+(?:[^'"\n]*\s+from\s+)?['"](?!(?:node:)?(?:fs|fs\/promises|path)['"])/

/**
 * GitHub #106: textOnlyCommand, or `node <script>` whose one script reads files and neither runs, calls nor imports
 * anything else.
 * @param {string} command - the command line.
 * @param {Array<{ text: string }>} scripts - the scripts it runs (verifyScripts).
 * @returns {boolean}
 */
export function textOnlyVerify(command, scripts) {
  if (textOnlyCommand(command)) return true
  const text = String(command ?? '').trim()
  const scriptOnly = body => READS_FILE.test(String(body ?? '')) && !RUNS_SOMETHING.test(String(body ?? '')) && !STATIC_IMPORT.test(String(body ?? ''))
  if (/^\s*node\s+[^\s;&|]+\.(?:m?js|cjs)\s*$/.test(text)) return scripts.length === 1 && scriptOnly(scripts[0].text)
  // A chain of read-only checks (`node -e "read a doc" && node check-plan.mjs`): every part reads text or runs one
  // text-reading script, and every script it runs does only that. A part that runs anything else makes it not text-only.
  const parts = gateSegments(text)
  if (parts === null || parts.length < 2) return false
  if (!parts.every(part => textOnlyCommand(part) || /^\s*node\s+[^\s;&|]+\.(?:m?js|cjs)(?:\s+[^;&|]*)?\s*$/.test(part))) return false
  return scripts.length > 0 && scripts.every(script => scriptOnly(script.text))
}

/** GitHub #106: steps of a workflow that set the job up rather than check anything. */
const SETUP_ACTION = /^(?:actions\/(?:checkout|setup-[\w-]+|cache|upload-artifact|download-artifact|github-script|configure-pages|upload-pages-artifact|deploy-pages)|docker\/(?:setup-[\w-]+|login-action|metadata-action))(?:@|$)/i
const SETUP_RUN = /^(?:npm\s+(?:ci|install)|pnpm\s+install|yarn(?:\s+install)?$|pip3?\s+install|apt(?:-get)?\s+(?:update|install)|corepack\s+enable|echo|cd|mkdir|export|git\s+config)\b/i

/**
 * GitHub #106: the steps of the GitHub Actions workflows of a workspace (.github/workflows/*.yml), read line by line:
 * each job's steps with their name, the action they use, or the first line of what they run.
 * @param {string} cwd - workspace.
 * @returns {Array<{ workflow: string, job: string, name: string, uses?: string, run?: string }>}
 */
export function workflowSteps(cwd) {
  const folder = join(cwd, '.github', 'workflows')
  let files = []
  try {
    files = readdirSync(folder).filter(name => /\.ya?ml$/i.test(name)).sort()
  } catch {
    return []
  }
  const steps = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(join(folder, file), 'utf8')
    } catch {
      continue
    }
    let inJobs = false
    let jobIndent = -1
    let job = ''
    let inSteps = false
    let stepsIndent = -1
    let step = null
    let itemIndent = -1
    let block = null
    const flush = () => { if (step !== null && (step.uses !== undefined || step.run)) steps.push(step); step = null }
    const handle = (line, indent) => {
      const pair = /^(name|uses|run)\s*:\s*(.*)$/.exec(line)
      if (pair === null || step === null) return
      const value = pair[2].replace(/^(['"])(.*)\1$/, '$2').trim()
      if (pair[1] === 'run' && /^[|>][-+]?$/.test(value)) {
        step.run = ''
        block = { indent }
      } else step[pair[1]] = value
    }
    for (const raw of text.split(/\r?\n/)) {
      if (/^\s*(?:#.*)?$/.test(raw)) continue
      const indent = raw.length - raw.trimStart().length
      const line = raw.trim()
      if (block !== null) {
        if (indent > block.indent) {
          // Review of 1.15.0 (L11): every line of a multi-line run:, not the first alone (`npm ci` then the check).
          if (step !== null) step.run = step.run === '' ? line : `${step.run}\n${line}`
          continue
        }
        block = null
      }
      if (indent === 0) {
        flush()
        inJobs = /^jobs\s*:/.test(line)
        jobIndent = -1
        inSteps = false
        continue
      }
      if (!inJobs) continue
      if (jobIndent < 0 || indent <= jobIndent) {
        const key = /^([\w-]+)\s*:\s*$/.exec(line)
        if (key !== null) {
          flush()
          jobIndent = indent
          job = key[1]
          inSteps = false
        }
        continue
      }
      if (inSteps && indent <= stepsIndent && !line.startsWith('-')) {
        flush()
        inSteps = false
      }
      if (!inSteps) {
        if (/^steps\s*:\s*$/.test(line)) {
          inSteps = true
          stepsIndent = indent
          itemIndent = -1
        }
        continue
      }
      const item = /^-\s*(.*)$/.exec(line)
      if (item !== null && (itemIndent < 0 || indent <= itemIndent)) {
        flush()
        itemIndent = indent
        step = { workflow: `.github/workflows/${file}`, job, name: '' }
        if (item[1].length > 0) handle(item[1], indent + 2)
        continue
      }
      if (step !== null && indent > itemIndent) handle(line, indent)
    }
    flush()
  }
  return steps
}

/**
 * GitHub #106: the CI steps that check something and that none of the chain's own commands (nor the scripts they run)
 * names: what only CI judges. A step counts as named when the local text holds its action's name, or the first words
 * of what it runs. A hint for the human at the finish, never a gate.
 * @param {string} cwd - workspace.
 * @param {Array<string>} commands - the chain's project commands (verifyFull, verifyFast, statusCheck, remoteGate).
 * @returns {Array<{ workflow: string, job: string, step: string }>}
 */
export function ciGaps(cwd, commands) {
  const steps = workflowSteps(cwd)
  if (steps.length === 0) return []
  const local = commands.filter(command => typeof command === 'string' && command.trim().length > 0)
    .flatMap(command => [command, ...verifyScripts(command, cwd).map(script => script.text)]).join('\n').toLowerCase()
  const gaps = []
  for (const step of steps) {
    if (step.uses !== undefined) {
      if (SETUP_ACTION.test(step.uses)) continue
      const action = step.uses.replace(/@.*$/, '').toLowerCase()
      if (local.includes(action) || local.includes(action.split('/').pop())) continue
      gaps.push({ workflow: step.workflow, job: step.job, step: step.name || step.uses })
      continue
    }
    // Review of 1.15.0 (L11): each command of the step (its lines, and the parts of a line joined by &&, ;, ||) on its own.
    const missing = String(step.run ?? '').split(/\r?\n|&&|\|\||;/).map(part => part.replace(/^(?:sudo\s+|env\s+)?(?:[A-Z_][A-Z0-9_]*=\S+\s+)*/, '').trim()).find((run) => {
      if (run.length === 0 || SETUP_RUN.test(run)) return false
      const tokens = run.split(/\s+/)
      const words = tokens.slice(0, /^(?:npm|pnpm|yarn|bun|npx|python3?|go|cargo|make|docker|bash|sh|node)$/.test(tokens[0]) ? 3 : 2).join(' ').toLowerCase()
      return !local.includes(words)
    })
    if (missing === undefined) continue
    gaps.push({ workflow: step.workflow, job: step.job, step: step.name || missing.slice(0, 120) })
  }
  return gaps
}

export function resolveVerify(feature, document) {
  const text = String(feature?.verify ?? '').trim()
  if (ROOT_COMMANDS.includes(text)) return String(document?.[text] ?? '').trim()
  return text
}

/** GitHub #47: files whose change no verify command is expected to exercise. */
const NOT_CODE = /(?:^|\/)docs\/|\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i

/** GitHub #47: a command that checks the whole project, whatever files it names. */
const PROJECT_WIDE = /\b(?:statusCheck|verifyFast|verifyFull)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+[\w:.-]+|test|t|lint|build)\b|\bmake\b|\bcargo\s+(?:test|build|clippy)\b|\bgo\s+(?:test|vet|build)\s+\.\/\.\.\.|\bmvn\b|\bgradlew?\b|\btsc\b(?!\s+\S*\.\w+)|\beslint\s+\.(?:\s|$)/

/**
 * GitHub #47: the code files a feature changed that its verify command names neither by path, by file name nor by a
 * folder they are in, when the command does not run a project-wide check either. A hint, never a gate: it errs on
 * the side of saying it.
 * @param {{ command: string, raw?: string, files: Array<string> }} input - command: the resolved command line; raw:
 *   the feature's own verify (a root command name); files: changed paths, relative to the workspace, with `/`.
 * @returns {Array<string>} the code files the command leaves out; none when it covers them or there are none.
 */
export function uncoveredFiles({ command, raw = '', files }) {
  const code = files.filter(file => !NOT_CODE.test(file))
  const text = String(command ?? '').split('\\').join('/')
  if (code.length === 0 || ROOT_COMMANDS.includes(String(raw).trim()) || PROJECT_WIDE.test(text)) return []
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const names = (word) => new RegExp(`(?:^|[\\s'"=:(,/])${escape(word)}(?:$|[\\s'"/),;*])`).test(text)
  const named = (file) => {
    const parts = file.split('/')
    if (names(file) || names(parts.at(-1))) return true
    for (let depth = parts.length - 1; depth > 0; depth -= 1) if (names(parts.slice(0, depth).join('/'))) return true
    return false
  }
  return code.some(named) ? [] : code
}

/** claude-longtask-relay #128 4: what a JavaScript or TypeScript file imports by a relative path. */
const LOCAL_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"])(\.{1,2}\/[^'"\n]+)\1/g
const SCRIPT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i
/** A whole comment line or block; one after code stays (its slashes may be part of a string). */
const COMMENTS = /^[ \t]*\/\/.*$|^[ \t]*\/\*[\s\S]*?\*\//gm

/**
 * claude-longtask-relay #128 4: the script files a command names (a test file, say) and all they import by relative path, however far: a
 * change to one of them is exercised by the command though it never names it. An alias or a package is not followed.
 * @param {string} command - the resolved command line.
 * @param {string} cwd - where it runs.
 * @returns {Set<string>} absolute paths, the named files among them.
 */
export function importedFiles(command, cwd) {
  const isFile = (path) => { try { return statSync(path).isFile() } catch { return false } }
  const seen = new Set()
  // `node --check` reads a file without running what it imports.
  const run = String(command ?? '').split(/&&|\|\||[;|\n]/).filter(part => !/\snode(?:\.exe)?\s+(?:--check|-c)\s/.test(` ${part} `)).join(' ')
  const left = run.split(/[\s'"`;&|()=]+/).filter(word => SCRIPT.test(word)).map(word => resolve(cwd, word)).filter(isFile)
  while (left.length > 0 && seen.size < 500) {
    const file = left.pop()
    if (seen.has(file)) continue
    seen.add(file)
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { /* gone meanwhile */ }
    for (const [, , name] of text.replace(COMMENTS, '').matchAll(LOCAL_IMPORT)) {
      const path = resolve(dirname(file), name.replace(/[?#].*$/, ''))
      const bare = path.replace(/\.([cm]?)jsx?$/i, '.$1')
      const found = [path, ...['js', 'ts', 'tsx', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].map(ext => `${path}.${ext}`), ...(bare === path ? [] : [`${bare}ts`, `${bare}tsx`]), ...['js', 'ts', 'tsx', 'jsx', 'mjs'].map(ext => join(path, `index.${ext}`))].find(isFile)
      if (found !== undefined && SCRIPT.test(found)) left.push(found)
      else if (found !== undefined) seen.add(found)
    }
  }
  return seen
}

/**
 * Retro P4: whether a changed file is under one of a feature's `files` (path prefixes; `*` and `**` as in a glob).
 * @param {string} file - workspace-relative path with `/`.
 * @param {Array<string>} prefixes - the feature's files.
 * @returns {boolean}
 */
export function underPrefixes(file, prefixes) {
  return prefixes.some((raw) => {
    const prefix = String(raw).split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (prefix === '' || prefix === '.') return true
    if (!prefix.includes('*')) return file === prefix || file.startsWith(`${prefix}/`)
    const pattern = prefix.split(/(\*\*|\*)/).map(part => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('')
    return new RegExp(`^${pattern}(?:/|$)`).test(file)
  })
}

/**
 * GitHub #124 3.3: whether a change to `path` can be a change to a feature's `files`: it is under one of them, or it is a
 * submodule one of them leads into (git names the submodule, not the files in it).
 * @param {string} path - workspace-relative path with `/`.
 * @param {Array<string>} prefixes - the feature's files.
 * @returns {boolean}
 */
export function touchesPrefixes(path, prefixes) {
  return underPrefixes(path, prefixes) || prefixes.some(raw => String(raw).split('\\').join('/').replace(/^\.\//, '').startsWith(`${path}/`))
}

/** Retro P4: reflog entries of commits made in this workspace (not a checkout, reset, fast-forward or rebase start). */
const OWN_REFLOG = /^(?:commit(?: \([a-z]+\))?|cherry-pick|revert|[\w -]*\((?:pick|reword|edit|squash|fixup|continue)\)):/

/**
 * @private Retro P4: after a rebase (the base is no longer an ancestor of HEAD), the files of the commits since the base
 * that this workspace made: the commits on HEAD's side of their merge-base with the base, less the rebased copies of
 * commits the base already had (`--cherry-pick`), less those its HEAD reflog does not show it making (upstream work
 * the rebase put under them). Without a reflog the last filter is skipped.
 */
function rebasedOwnFiles(cwd, base, spec) {
  const run = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  let commits = run(['rev-list', '--cherry-pick', '--right-only', '--no-merges', `${base}...HEAD`]).split(/\r?\n/).filter(Boolean)
  let reflog = ''
  try { reflog = run(['reflog', 'show', '--format=%H %gs', 'HEAD']) } catch { /* no reflog */ }
  const own = new Set(reflog.split(/\r?\n/).map(line => /^([0-9a-f]+) (.*)$/.exec(line)).filter(match => match !== null && OWN_REFLOG.test(match[2])).map(match => match[1]))
  if (own.size > 0) commits = commits.filter(sha => own.has(sha))
  return commits.length === 0 ? [] : run(['log', '--no-walk=unsorted', '--name-only', '--relative', '--format=', ...commits, ...spec]).split(/\r?\n/)
}

/**
 * GitHub #47: the files changed in the workspace since a commit, committed or not, and the untracked ones, the truth
 * directory left out. GitHub #58: committed changes are those of the branch's own commits since then (first parent, no
 * merges), so main merged into the branch does not count its changes as the chain's; a base that is not an ancestor of
 * HEAD (the branch was rebased) counts the commits this workspace made since then (retro P4: `rebasedOwnFiles`), not
 * the difference of the two trees, which held all the upstream work the rebase brought in.
 * @param {string} cwd - workspace.
 * @param {string} base - the commit to compare with.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {Array<string>|null} the paths with `/`, or null when git cannot tell.
 */
export function changedFiles(cwd, base, exclude) {
  try {
    const rel = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    const spec = rel === '' || rel.startsWith('..') || isAbsolute(rel) ? ['--', '.'] : ['--', '.', `:(exclude)${rel}`]
    // GitHub #82 V12: no core.fsmonitor program from the repository's config (diff and ls-files refresh the index).
    const git = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args, ...spec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    let ancestor = true
    try { gitSync(['merge-base', '--is-ancestor', base, 'HEAD'], { cwd, stdio: 'ignore', windowsHide: true, timeout: 30_000 }) } catch { ancestor = false }
    const committed = ancestor
      ? [...git(['log', '--first-parent', '--no-merges', '--name-only', '--relative', '--format=', `${base}..HEAD`]).split(/\r?\n/), ...git(['diff', '--name-only', '--relative', 'HEAD']).split(/\r?\n/)]
      : [...rebasedOwnFiles(cwd, base, spec), ...git(['diff', '--name-only', '--relative', 'HEAD']).split(/\r?\n/)]
    const untracked = git(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean)
    // GitHub #67: which of them are untracked (a scratch script left in the workspace), for a caller that weighs them apart.
    return Object.defineProperty([...new Set([...committed, ...untracked].filter(Boolean))], 'untracked', { value: new Set(untracked) })
  } catch {
    return null
  }
}

/**
 * Review of 1.15.0 (H16): changedFiles without holding the event loop; the same files. A rebased branch (a base that is
 * not an ancestor of HEAD, rare) still reads its reflog synchronously (rebasedOwnFiles).
 */
export async function changedFilesAsync(cwd, base, exclude) {
  try {
    const rel = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    const spec = rel === '' || rel.startsWith('..') || isAbsolute(rel) ? ['--', '.'] : ['--', '.', `:(exclude)${rel}`]
    const options = { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }
    const git = async args => (await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args, ...spec], options)).stdout
    const ancestor = await gitAsync(['merge-base', '--is-ancestor', base, 'HEAD'], options).then(() => true, () => false)
    const [log, diff, others] = await Promise.all([
      ancestor ? git(['log', '--first-parent', '--no-merges', '--name-only', '--relative', '--format=', `${base}..HEAD`]) : Promise.resolve(null),
      git(['diff', '--name-only', '--relative', 'HEAD']),
      git(['ls-files', '--others', '--exclude-standard']),
    ])
    const committed = [...(log === null ? rebasedOwnFiles(cwd, base, spec) : log.split(/\r?\n/)), ...diff.split(/\r?\n/)]
    const untracked = others.split(/\r?\n/).filter(Boolean)
    return Object.defineProperty([...new Set([...committed, ...untracked].filter(Boolean))], 'untracked', { value: new Set(untracked) })
  } catch {
    return null
  }
}

/**
 * The commit a run verified, or null outside a git repository.
 * @param {string} cwd - workspace directory.
 * @returns {string|null} commit hash.
 */
export function gitHead(cwd) {
  try {
    return gitSync(['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10_000 }).trim() || null
  } catch {
    return null
  }
}

/** Review of 1.15.0 (H16): gitHead without holding the event loop. */
export async function gitHeadAsync(cwd) {
  try {
    return (await gitAsync(['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 })).stdout.trim() || null
  } catch {
    return null
  }
}

/** claude-longtask-relay #129: the repository a directory belongs to, the same for all its worktrees; the directory itself outside one. */
export async function projectOf(cwd) {
  try {
    return resolve(cwd, (await gitAsync(['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000 })).stdout.trim())
  } catch {
    return resolve(cwd)
  }
}

/** GitHub #99: a segment that changes what the next ones run in: they cannot be told apart from the text. */
const CONTEXT_SEGMENT = /^(?:cd|pushd|popd|export|source|\.|set|unset|alias|eval|exec|shift|trap|ulimit|umask)(?:\s|$)|^[A-Za-z_]\w*=\S*$/

/**
 * GitHub #99: the parts of a command joined by `&&` at its top level, when each runs the same wherever it stands: no
 * `;`, `|`, `||`, `&`, subshell, backtick, `$(` or line break outside quotes, and no part that changes the directory or
 * the environment of the next ones. Null when it cannot be told.
 * @param {string} command - command line.
 * @returns {string[]|null} the parts, trimmed.
 */
export function gateSegments(command) {
  const text = String(command ?? '').trim()
  const parts = []
  let current = ''
  let quote = null
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote !== null) {
      if (char === quote) quote = null
      else if (char === '\\' && quote === '"') {
        current += char + (text[index + 1] ?? '')
        index++
        continue
      }
      current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === '&' && text[index + 1] === '&') {
      parts.push(current.trim())
      current = ''
      index++
      continue
    }
    if (';|&()`\n\r'.includes(char) || (char === '$' && text[index + 1] === '(') || char === '\\') return null
    current += char
  }
  if (quote !== null) return null
  parts.push(current.trim())
  if (parts.some(part => part.length === 0 || CONTEXT_SEGMENT.test(part))) return null
  return parts
}

/**
 * GitHub #96: the files of the workspace not committed yet (changed tracked files and untracked ones), relative to
 * `cwd`, the truth directory left out; null when git cannot tell.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {string[]|null} the files.
 */
export function uncommittedFiles(cwd, exclude) {
  try {
    const git = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    const files = [...git(['diff', '--name-only', '--relative', 'HEAD', '--', '.']).split(/\r?\n/), ...git(['ls-files', '--others', '--exclude-standard', '--', '.']).split(/\r?\n/)]
    return [...new Set(files.filter(file => file.length > 0 && (skip === '' || skip.startsWith('..') || !(file === skip || file.startsWith(`${skip}/`)))))]
  } catch {
    return null
  }
}

/** Review of 1.15.0 (H16): uncommittedFiles without holding the event loop; the same files. */
export async function uncommittedFilesAsync(cwd, exclude) {
  try {
    const git = async args => (await gitAsync(['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout.split(/\r?\n/)
    const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    const files = (await Promise.all([git(['diff', '--name-only', '--relative', 'HEAD', '--', '.']), git(['ls-files', '--others', '--exclude-standard', '--', '.'])])).flat()
    return [...new Set(files.filter(file => file.length > 0 && (skip === '' || skip.startsWith('..') || !(file === skip || file.startsWith(`${skip}/`)))))]
  } catch {
    return null
  }
}

/**
 * GitHub #112: the files of `cwd` changed since commit `head` (committed since, not committed yet, and untracked),
 * relative to it, the truth directory left out; null when git cannot tell (that commit is gone, say).
 * @param {string} cwd - workspace.
 * @param {string} head - the commit.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {string[]|null} the files.
 */
export function filesChangedSince(cwd, head, exclude) {
  if (!/^[0-9a-f]{7,64}$/i.test(String(head ?? ''))) return null
  try {
    const git = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    // Review of #112: the whole repository, as contentFingerprint sees it: a file outside the workspace comes back as
    // ../path, which no feature owns (so everything runs again); no rename detection, or a file moved from one
    // feature's folder to another's would name only the second.
    const { prefix } = placeOf(cwd)
    const named = [...git(['diff', '--name-only', '--no-renames', '--ignore-submodules=none', head, '--', ':/']).split(/\r?\n/), ...git(['ls-files', '--others', '--exclude-standard', '--full-name', '--', ':/']).split(/\r?\n/)]
    const files = named.filter(file => file.length > 0).map(file => posix.relative(prefix, file))
    return [...new Set(files.filter(file => skip === '' || skip.startsWith('..') || !(file === skip || file.startsWith(`${skip}/`))))]
  } catch {
    return null
  }
}

/** Review of 1.15.0 (H16): filesChangedSince without holding the event loop; the same files. */
export async function filesChangedSinceAsync(cwd, head, exclude) {
  if (!/^[0-9a-f]{7,64}$/i.test(String(head ?? ''))) return null
  try {
    const git = async args => (await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout
    const skip = exclude === undefined ? '' : relative(resolve(cwd), resolve(exclude)).split('\\').join('/')
    const { prefix } = await placeOfAsync(cwd)
    const named = [...(await git(['diff', '--name-only', '--no-renames', '--ignore-submodules=none', head, '--', ':/'])).split(/\r?\n/), ...(await git(['ls-files', '--others', '--exclude-standard', '--full-name', '--', ':/'])).split(/\r?\n/)]
    const files = named.filter(file => file.length > 0).map(file => posix.relative(prefix, file))
    return [...new Set(files.filter(file => skip === '' || skip.startsWith('..') || !(file === skip || file.startsWith(`${skip}/`))))]
  } catch {
    return null
  }
}

/**
 * GitHub #96: the tracked files of `cwd` under `prefixes`, relative to it; [] when git cannot tell.
 * @param {string} cwd - workspace.
 * @param {string[]} prefixes - path prefixes.
 * @returns {string[]} the files.
 */
export function trackedUnder(cwd, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return []
  try {
    const spec = prefixes.map(raw => String(raw).split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '')).map(prefix => (prefix.includes('*') ? `:(glob)${prefix}` : prefix === '' ? '.' : prefix))
    return gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', 'ls-files', '--', ...spec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}

/** P44: trackedUnder with gitAsync (fs/promises/gitAsync path, no sync git on the host loop). */
export async function trackedUnderAsync(cwd, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return []
  try {
    const spec = prefixes.map(raw => String(raw).split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '')).map(prefix => (prefix.includes('*') ? `:(glob)${prefix}` : prefix === '' ? '.' : prefix))
    const result = await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', 'ls-files', '--', ...spec], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    return String(result.stdout ?? '').split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * GitHub #96: whether a verify run's output names `file`: as given, or by its last two path segments (a tool run in a
 * package directory prints paths from there).
 * @param {string} output - the run's output, slashes made forward.
 * @param {string} file - a workspace-relative path.
 * @returns {boolean}
 */
export function outputNames(output, file) {
  const parts = file.split('/')
  const tail = parts.length >= 2 ? parts.slice(-2).join('/') : file
  return output.includes(file) || (tail.length >= 5 && output.includes(tail))
}

/**
 * GitHub #82 V13: the files under a feature's `files` prefixes, by content (index, work tree, untracked files): what a
 * feature review judged, so its verdict does not lapse on work elsewhere in the workspace.
 * @param {string} cwd - workspace.
 * @param {Array<string>|undefined} prefixes - the feature's files.
 * @returns {string|null} the fingerprint, or null without prefixes or when it cannot be told.
 */
export function scopedFingerprint(cwd, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return null
  try {
    const git = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024 * 1024 })
    const spec = scopeSpec(prefixes)
    // By content (the index, and the work tree against it): a commit that changes nothing here changes nothing.
    const hash = createHash('sha256').update(git(['ls-files', '-s', ...spec])).update('\0').update(git(['diff', ...DIFF_CONTENT, ...spec]))
    for (const file of git(['ls-files', '--others', '--exclude-standard', '-z', ...spec]).toString('utf8').split('\0').filter(Boolean).sort()) {
      hash.update(`\0${file}\0`).update(readFileSync(join(cwd, file)))
    }
    if (hasSubmodules(cwd)) hash.update(submoduleContent(cwd, git(['ls-files', '-s', '-z']).toString('utf8'), prefixes))
    return hash.digest('hex')
  } catch {
    return null
  }
}

/**
 * @private A diff that says everything that differs. A submodule shows as its commit (and `-dirty`); what changed inside
 * it is added by submoduleContent (GitHub #124 3.3). Not `--submodule=diff`: git hands that diff to the submodule's own
 * git, which runs a `diff.external` its config names, `--no-ext-diff` notwithstanding (review of 1.15.0, M29).
 */
const DIFF_CONTENT = ['--binary', '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=none']

/** @private The pathspec of a feature's `files` prefixes. */
function scopeSpec(prefixes) {
  return ['--', ...prefixes.map(raw => String(raw).split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '')).map(prefix => (prefix.includes('*') ? `:(glob)${prefix}` : prefix === '' ? '.' : prefix))]
}

/**
 * GitHub #100: scopedFingerprint without holding the event loop (89 features took 14 s of a stopped relayd at a final
 * review's start); the same value.
 * @param {string} cwd - workspace.
 * @param {Array<string>|undefined} prefixes - the feature's files.
 * @returns {Promise<string|null>} the fingerprint, or null without prefixes or when it cannot be told.
 */
export async function scopedFingerprintAsync(cwd, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return null
  try {
    // F04: gitAsync keeps the repository-config guard async too (gitFile's guard reads config with sync fs).
    const git = args => gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'buffer', windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024 * 1024 }).then(result => result.stdout)
    const spec = scopeSpec(prefixes)
    const [listed, diff, untracked] = await Promise.all([git(['ls-files', '-s', ...spec]), git(['diff', ...DIFF_CONTENT, ...spec]), git(['ls-files', '--others', '--exclude-standard', '-z', ...spec])])
    const hash = createHash('sha256').update(listed).update('\0').update(diff)
    for (const file of untracked.toString('utf8').split('\0').filter(Boolean).sort()) {
      hash.update(`\0${file}\0`).update(await readFile(join(cwd, file)))
    }
    if (hasSubmodules(cwd)) hash.update(await submoduleContentAsync(cwd, (await git(['ls-files', '-s', '-z'])).toString('utf8'), prefixes))
    return hash.digest('hex')
  } catch {
    return null
  }
}

/**
 * Review of #99: the workspace by content alone: every file (tracked, or untracked and not ignored) with the blob id of
 * what is in the work tree now, the truth directory left out. Committing or staging the same content changes nothing;
 * any byte that differs does. Null when git cannot tell.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {string|null} the fingerprint.
 */
export function contentFingerprint(cwd, exclude) {
  return fingerprintOf(contentMap(cwd, exclude))
}

/**
 * #120 3.2: what contentFingerprint hashes: each file's path and blob id, from the index or, where the work tree
 * differs or the file is untracked, from the work tree.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {Map<string, string>|null} path → blob id, or null when it cannot be told.
 */
export function contentMap(cwd, exclude) {
  try {
    const run = (args, at, input) => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: at, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })
    const { top, below } = placeOf(cwd)
    const rel = exclude === undefined ? '' : below(exclude)
    const spec = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? ['--', '.', `:(exclude)${rel}`] : ['--', '.']
    const blobs = new Map()
    const modules = new Set()
    for (const line of run(['ls-files', '-s', '-z', ...spec], top).toString('utf8').split('\0')) {
      const tab = line.indexOf('\t')
      if (tab <= 0) continue
      const [mode, id] = line.slice(0, tab).split(' ')
      blobs.set(line.slice(tab + 1), id)
      if (mode === '160000') modules.add(line.slice(tab + 1))
    }
    // What differs from the index (changed, deleted) and what is not in it: hashed from the work tree.
    const changed = new Set([
      ...run(['diff', '--name-only', '-z', '--ignore-submodules=none', ...spec], top).toString('utf8').split('\0'),
      ...run(['ls-files', '--others', '--exclude-standard', '-z', ...spec], top).toString('utf8').split('\0'),
    ].filter(name => name.length > 0 && !name.endsWith('/')))
    const present = [...changed].filter(name => existsSync(join(top, name)) && statSync(join(top, name)).isFile())
    for (const name of changed) blobs.delete(name)
    // GitHub #124 3.3: a submodule that differs counts by the commit it is on, as staging it will name it, and by each file
    // not committed in it, under its own path: left out, every state of it but the staged one read the same.
    for (const name of changed) {
      const path = join(top, name)
      if (!modules.has(name) || !existsSync(join(path, '.git'))) continue
      blobs.set(name, run(['rev-parse', 'HEAD'], path).toString('utf8').trim())
      for (const [inner, id] of uncommittedIn(path)) blobs.set(`${name}/${inner}`, id)
    }
    if (present.length > 0) {
      const ids = run(['hash-object', '--stdin-paths'], top, present.join('\n') + '\n').toString('utf8').trim().split(/\r?\n/)
      present.forEach((name, index) => blobs.set(name, ids[index]))
    }
    return blobs
  } catch {
    return null
  }
}

/**
 * Review of 1.15.0 (H16): contentMap without holding the event loop (every git through gitAsync); the same map.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {Promise<Map<string, string>|null>} path → blob id, or null when it cannot be told.
 */
export async function contentMapAsync(cwd, exclude) {
  try {
    const run = async (args, at, input) => (await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: at, input, encoding: 'buffer', windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })).stdout
    const { top, below } = await placeOfAsync(cwd)
    const rel = exclude === undefined ? '' : below(exclude)
    const spec = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? ['--', '.', `:(exclude)${rel}`] : ['--', '.']
    const blobs = new Map()
    const modules = new Set()
    const [listed, diffed, others] = await Promise.all([
      run(['ls-files', '-s', '-z', ...spec], top),
      run(['diff', '--name-only', '-z', '--ignore-submodules=none', ...spec], top),
      run(['ls-files', '--others', '--exclude-standard', '-z', ...spec], top),
    ])
    for (const line of listed.toString('utf8').split('\0')) {
      const tab = line.indexOf('\t')
      if (tab <= 0) continue
      const [mode, id] = line.slice(0, tab).split(' ')
      blobs.set(line.slice(tab + 1), id)
      if (mode === '160000') modules.add(line.slice(tab + 1))
    }
    const changed = new Set([...diffed.toString('utf8').split('\0'), ...others.toString('utf8').split('\0')].filter(name => name.length > 0 && !name.endsWith('/')))
    const present = []
    for (const name of changed) {
      const info = await stat(join(top, name)).catch(() => null)
      if (info?.isFile()) present.push(name)
    }
    for (const name of changed) blobs.delete(name)
    for (const name of changed) {
      const path = join(top, name)
      if (!modules.has(name) || !existsSync(join(path, '.git'))) continue
      blobs.set(name, (await run(['rev-parse', 'HEAD'], path)).toString('utf8').trim())
      for (const [inner, id] of await uncommittedInAsync(path)) blobs.set(`${name}/${inner}`, id)
    }
    if (present.length > 0) {
      const ids = (await run(['hash-object', '--stdin-paths'], top, present.join('\n') + '\n')).toString('utf8').trim().split(/\r?\n/)
      present.forEach((name, index) => blobs.set(name, ids[index]))
    }
    return blobs
  } catch {
    return null
  }
}

/** @private uncommittedIn without holding the event loop. */
async function uncommittedInAsync(path) {
  const run = async args => (await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: path, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })).stdout
  if ((await run(['status', '--porcelain', '--ignore-submodules=none'])).length === 0) return []
  const committed = new Map((await run(['ls-tree', '-r', '-z', 'HEAD'])).split('\0').filter(Boolean).map(line => [line.slice(line.indexOf('\t') + 1), line.slice(0, line.indexOf('\t')).split(' ')[2]]))
  const now = await contentMapAsync(path)
  if (now === null) throw new Error(`what ${path} holds cannot be told`)
  return mapChanges(committed, now).sort().map(name => [name, now.get(name) ?? ''])
}

/**
 * @private GitHub #124 3.3: what differs in a submodule from the commit it is on, files not added yet too: each path with
 * its blob id, '' for one that is gone. Throws when it cannot be told.
 */
function uncommittedIn(path) {
  const run = args => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })
  if (run(['status', '--porcelain', '--ignore-submodules=none']).length === 0) return []
  const committed = new Map(run(['ls-tree', '-r', '-z', 'HEAD']).split('\0').filter(Boolean).map(line => [line.slice(line.indexOf('\t') + 1), line.slice(0, line.indexOf('\t')).split(' ')[2]]))
  const now = contentMap(path)
  if (now === null) throw new Error(`what ${path} holds cannot be told`)
  return mapChanges(committed, now).sort().map(name => [name, now.get(name) ?? ''])
}

/** @private Whether the repository `cwd` is in has submodules, from the disk alone: asked for every fingerprint. */
function hasSubmodules(cwd) {
  for (let at = resolve(cwd); ; at = dirname(at)) {
    if (existsSync(join(at, '.gitmodules'))) return true
    if (existsSync(join(at, '.git'))) return false
    if (dirname(at) === at) return true // a folder named through a link: git is asked
  }
}

/**
 * @private GitHub #124 3.3: the part of a fingerprint git's listing and diff of `cwd` leave out. Of a submodule under
 * `prefixes` (of each one, without them) what is not committed in it; of one that a prefix leads into, its files under it.
 * @param {string} cwd - where the paths start.
 * @param {string} listing - `git ls-files -s -z` there.
 * @param {Array<string>} [prefixes] - a feature's files.
 * @returns {string} what to hash; '' for nothing. Throws when it cannot be told.
 */
function submoduleContent(cwd, listing, prefixes) {
  const held = []
  for (const name of listing.split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1))) {
    const path = join(cwd, name)
    if ((prefixes !== undefined && !touchesPrefixes(name, prefixes)) || !existsSync(join(path, '.git'))) continue
    if (prefixes === undefined || underPrefixes(name, prefixes)) {
      held.push(...uncommittedIn(path).map(([file, id]) => `\0${name}/${file}\0${id}`))
      continue
    }
    const files = contentMap(path)
    if (files === null) throw new Error(`what ${path} holds cannot be told`)
    held.push(...[...files].filter(([file]) => touchesPrefixes(`${name}/${file}`, prefixes)).map(([file, id]) => `\0${name}/${file}\0${id}`).sort())
  }
  return held.join('')
}

/** @private F04: submoduleContent without holding the event loop; the same bytes to hash. */
async function submoduleContentAsync(cwd, listing, prefixes) {
  const held = []
  for (const name of listing.split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1))) {
    const path = join(cwd, name)
    if ((prefixes !== undefined && !touchesPrefixes(name, prefixes)) || !existsSync(join(path, '.git'))) continue
    if (prefixes === undefined || underPrefixes(name, prefixes)) {
      held.push(...(await uncommittedInAsync(path)).map(([file, id]) => `\0${name}/${file}\0${id}`))
      continue
    }
    const files = await contentMapAsync(path)
    if (files === null) throw new Error(`what ${path} holds cannot be told`)
    held.push(...[...files].filter(([file]) => touchesPrefixes(`${name}/${file}`, prefixes)).map(([file, id]) => `\0${name}/${file}\0${id}`).sort())
  }
  return held.join('')
}

/** #120 3.2: the fingerprint of a content map (contentMap), or null for none. */
export function fingerprintOf(map) {
  if (map == null) return null
  const hash = createHash('sha256')
  for (const name of [...map.keys()].sort()) hash.update(`${name}\0${map.get(name)}\0`)
  return hash.digest('hex')
}

// F01: a log file a verify command writes is a run output too: its changing ignored metadata must not void passes.
const RUN_OUTPUT_EXT = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|mp4|webm|mov|avi|mkv|pdf|log)$/i
const RUN_OUTPUT_DIRS = new Set(['screens', 'screenshots', '__screenshots__', 'snapshots', '__snapshots__', 'report', 'reports', 'test-results', 'playwright-report', 'coverage'])
// Review of #120: folders of those names hold code too (src/screens/Home.tsx, pages/report/index.vue). A source file is
// never a run output, nor is anything but a picture, a video or a PDF under a source folder, unless the folder's name can
// mean nothing else (src/__snapshots__).
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|n?vue|uvue|svelte|astro|py|go|rs|java|kts?|swift|c|cc|cpp|h|hpp|cs|rb|php|dart|lua|sql|sh|ps1|css|scss|sass|less|wxml|wxss|wxs)$/i
const SOURCE_DIRS = new Set(['src', 'pages', 'components'])

/**
 * #120 3.2: a file a verify command writes as its output (a screenshot, a video, a PDF, a report or coverage file),
 * not code: one rewritten during a final run does not void the passes.
 * @param {string} path - repository-relative, with forward slashes.
 * @returns {boolean} whether it is a run output.
 */
export function isRunOutput(path) {
  if (RUN_OUTPUT_EXT.test(path)) return true
  const dirs = String(path).split('/').slice(0, -1)
  const inSource = dirs.some(part => SOURCE_DIRS.has(part))
  return !SOURCE_EXT.test(path) && dirs.some(part => RUN_OUTPUT_DIRS.has(part) && (!inSource || part.startsWith('__')))
}

/**
 * codex-relay #8: the exit code of a verify command that stopped before it judged the feature, as what it needs was not
 * there (a stale build, a missing service, a file checked out with other line endings). Only the code says so: the
 * output is free text, and nothing in it lets a run off.
 */
export const PRECONDITION_EXIT = 75
export const preconditionFailed = run => (run?.exitCode === PRECONDITION_EXIT || notApproved(run)) && run.timedOut !== true && run.stoppedEarly !== true
/** GitHub #129: nor did one that waited its turn and was not run, as its approval no longer held. */
export const notApproved = run => run?.exitCode === null && /^\[relay\] not run: (a script it runs changed after|it is not approved|a script it runs cannot be read now|verification approval could not be checked|command or working directory is no longer listed)/.test(String(run.outputTail ?? ''))

/** codex-relay #8: runs that stopped at a precondition, one line per reason (the last line each printed) with its features. */
export function preconditionReasons(items) {
  const byReason = new Map()
  for (const item of items) {
    const reason = String(item.outputTail ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)?.slice(0, 200) ?? 'no reason printed'
    byReason.set(reason, [...(byReason.get(reason) ?? []), item.id])
  }
  return [...byReason].map(([reason, ids]) => `${reason} (${[...new Set(ids)].join(', ')})`)
}

/** #121 M1: text files a build or an install reads. */
const BUILD_TEXT = /(?:^|\/)(?:requirements[\w.-]*|constraints[\w.-]*|CMakeLists)\.txt$/i

/** Review of #120: a file whose change makes the delivery another one: not a run output, nor notes or a log. */
export function isDeliveredCode(path) {
  return !isRunOutput(path) && (BUILD_TEXT.test(path) || !/\.(?:mdx?|txt|log|tsbuildinfo)$/i.test(path))
}

/** A text file that is no code: a document when a feature is about it, a note otherwise. */
export function isDocument(path) {
  return /\.(?:mdx?|txt)$/i.test(path)
}

/**
 * Whether a document is part of the delivery: a feature's `files` name it, or a folder it is in (there, not one a
 * verify command writes, as under reports/).
 * @param {string} path - relative to the workspace, with forward slashes.
 * @param {string[]} named - the `files` of the features.
 * @returns {boolean} whether it is.
 */
export function isDeliveredDocument(path, named) {
  if (!isDocument(path)) return false
  return named.some(raw => String(raw).split('\\').join('/').replace(/^\.\//, '') === path) || (!isRunOutput(path) && underPrefixes(path, named))
}

/** #121 M1: what a file holds, as a short mark; 'gone' when it cannot be read (removed, a folder). */
export function contentMark(path) {
  try {
    return createHash('sha1').update(readFileSync(path)).digest('hex').slice(0, 16)
  } catch {
    return 'gone'
  }
}

/** F04: contentMark without holding the event loop (fs/promises); the same mark. */
export async function contentMarkAsync(path) {
  try {
    return createHash('sha1').update(await readFile(path)).digest('hex').slice(0, 16)
  } catch {
    return 'gone'
  }
}

/** #121 M1: the most uncommitted files a review notes as it opens; with more it notes only that, and each counts as changed since. */
const LOOSE_MAX = 50

/**
 * #121 M1: the commit a review opens on, and what was not committed then: from both, what changed since can be told.
 * @param {string} cwd - where the reviewer reads.
 * @param {string} exclude - the truth directory.
 * @returns {{ reviewHead?: string, reviewLoose?: Record<string, string>, reviewLooseMany?: true }} for its session record; {} without git.
 */
export function reviewedAt(cwd, exclude) {
  const reviewHead = gitHead(cwd)
  if (typeof reviewHead !== 'string') return {}
  const loose = (filesChangedSince(cwd, reviewHead, exclude) ?? []).filter(isDeliveredCode)
  return { reviewHead, ...(loose.length === 0 ? {} : loose.length > LOOSE_MAX ? { reviewLooseMany: true } : { reviewLoose: Object.fromEntries(loose.map(file => [file, contentMark(join(cwd, file))])) }) }
}

/** F04: reviewedAt without holding the event loop (gitAsync, fs/promises); the same record. */
export async function reviewedAtAsync(cwd, exclude) {
  const reviewHead = await gitHeadAsync(cwd)
  if (typeof reviewHead !== 'string') return {}
  const loose = ((await filesChangedSinceAsync(cwd, reviewHead, exclude)) ?? []).filter(isDeliveredCode)
  if (loose.length === 0) return { reviewHead }
  if (loose.length > LOOSE_MAX) return { reviewHead, reviewLooseMany: true }
  const limited = asyncLimit(16)
  const marks = await Promise.all(loose.map(file => limited(() => contentMarkAsync(join(cwd, file)))))
  return { reviewHead, reviewLoose: Object.fromEntries(loose.map((file, at) => [file, marks[at]])) }
}

/**
 * #121 M1: of the files that differ from the commit a review opened on, those that changed since it opened: one that was not
 * committed then and holds the same now (committed since, or still not) did not.
 * @param {string[]} files - what differs from that commit.
 * @param {Record<string, string>|undefined} loose - the review's reviewLoose.
 * @param {(file: string) => string} mark - what a file holds now (contentMark).
 * @returns {string[]} the files.
 */
export function movedSince(files, loose = {}, mark) {
  return [...new Set([...files, ...Object.keys(loose)])].filter(file => loose[file] === undefined || mark(file) !== loose[file])
}

/** F04: movedSince with an asynchronous mark (contentMarkAsync); the same files. */
export async function movedSinceAsync(files, loose = {}, mark) {
  const all = [...new Set([...files, ...Object.keys(loose)])]
  const limited = asyncLimit(16)
  const marks = await Promise.all(all.map(file => (loose[file] === undefined ? undefined : limited(() => mark(file)))))
  return all.filter((file, at) => loose[file] === undefined || marks[at] !== loose[file])
}

/** Review of #120: repository-relative paths (contentMap) as `filesChangedSince` names them, relative to the workspace. */
export function workspacePaths(cwd, paths) {
  if (paths.length === 0) return []
  const { prefix } = placeOf(cwd)
  return paths.map(path => posix.relative(prefix, path))
}

/**
 * @private GitHub #124 2.4: the repository's top and the workspace below it (`prefix`: '' or 'sub/') as git sees them, and
 * `below`, a path in the workspace as seen from that top: a workspace named through a junction or a link is not under
 * the top by its own path.
 */
function placeOf(cwd) {
  const [top, prefix = ''] = gitSync(['rev-parse', '--show-toplevel', '--show-prefix'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000 }).split(/\r?\n/)
  return { top: resolve(top), prefix, below: path => posix.join(prefix, relative(resolve(cwd), resolve(path)).split('\\').join('/')) }
}

/** @private placeOf without holding the event loop. */
async function placeOfAsync(cwd) {
  const [top, prefix = ''] = (await gitAsync(['rev-parse', '--show-toplevel', '--show-prefix'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 })).stdout.split(/\r?\n/)
  return { top: resolve(top), prefix, below: path => posix.join(prefix, relative(resolve(cwd), resolve(path)).split('\\').join('/')) }
}

/** #120 3.2: the paths added, removed or changed between two content maps. */
export function mapChanges(before, after) {
  const changed = []
  for (const [path, blob] of after) if (before.get(path) !== blob) changed.push(path)
  for (const path of before.keys()) if (!after.has(path)) changed.push(path)
  return changed
}

/**
 * #120 3.2: a content map with what earlier final runs rewrote counted as it was: a run output whose content is what a
 * run rewrote it to (left as it is, or committed as it is) counts as before; one restored is the same already; one
 * changed to a third content is a change.
 * @param {Map<string, string>} map - the content now.
 * @param {Record<string, [string|null, string|null]>} rewrote - path → [before, after] (null: no such file).
 * @returns {Map<string, string>} a new map.
 */
export function undoRewrites(map, rewrote) {
  const out = new Map(map)
  for (const [path, [before, after]] of Object.entries(rewrote ?? {})) {
    if ((out.get(path) ?? null) !== after) continue
    if (before === null) out.delete(path)
    else out.set(path, before)
  }
  return out
}

/**
 * Stricter worktree fingerprint for reusing a verify result: the tracked and
 * untracked content fingerprint plus ignored files that a verification could
 * read or run (`.env*`, generated sources, `dist/`), leaving out the truth
 * directory (hashed separately by the caller) and dependency/cache trees that
 * no verify command reads as source.
 * @param {string} cwd - working directory.
 * @param {string} [exclude] - the truth directory to leave out.
 * @returns {string|null} fingerprint, or null when it cannot be computed.
 */
// F04: dependency and tool cache trees are never source an ignored-input fingerprint needs, and are often huge
// (.venv, target, vendor, .gradle): left out in both the sync and the async walker. Build output trees (dist, build)
// are NOT skipped: generated code there can be an input, so they are walked asynchronously instead.
const FINGERPRINT_SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.turbo', '.vite', '.cache', '__pycache__', '.pytest_cache', '.parcel-cache', '.nuxt', '.svelte-kit', '.venv', 'venv', '.tox', '.mypy_cache', '.ruff_cache', '.eggs', 'target', 'vendor', '.gradle', '.yarn', '.pnpm-store', 'bower_components'])

/** @private The git listing of the ignored files and folders completeContentFingerprint starts from. */
const IGNORED_LISTING = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', '.']
const IGNORED_OPTIONS = { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }

/**
 * @private The ignored files completeContentFingerprint hashes, sorted, from `listed` (IGNORED_LISTING's output); null
 * when a directory cannot be read.
 */
function ignoredFingerprintFiles(top, excluded, listed) {
  const skipped = (name) => {
    if (name === '.git' || name.startsWith('.git/')) return true
    if (excluded !== null && (name === excluded || name.startsWith(`${excluded}/`))) return true
    return name.split('/').some(part => FINGERPRINT_SKIP_DIRS.has(part))
  }
  const files = new Set()
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(join(top, dir), { withFileTypes: true }) } catch { return false }
    for (const entry of entries) {
      if (entry.isDirectory() && FINGERPRINT_SKIP_DIRS.has(entry.name)) continue
      const name = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (excluded !== null && (name === excluded || name.startsWith(`${excluded}/`))) continue
        if (!walk(name)) return false
        continue
      }
      if (entry.isSymbolicLink()) {
        let target
        try { target = statSync(join(top, name)) } catch { continue }
        if (!target.isFile()) continue
      } else if (!entry.isFile()) continue
      files.add(name)
    }
    return true
  }
  for (const raw of listed.toString('utf8').split('\0').filter(Boolean)) {
    const name = raw.split('\\').join('/').replace(/\/+$/, '')
    if (name === '' || skipped(name)) continue
    let kind
    try { kind = lstatSync(join(top, name)) } catch { continue }
    if (kind.isSymbolicLink()) {
      let target
      try { target = statSync(join(top, name)) } catch { continue }
      if (target.isFile()) files.add(name)
      continue
    }
    if (kind.isDirectory()) {
      if (!walk(name)) return null
    } else if (kind.isFile()) {
      files.add(name)
    }
  }
  return [...files].sort()
}

/** @private F04: bounds how many fs/promises operations the async ignored-tree walk has in flight at once. */
function asyncLimit(width) {
  let active = 0
  const waiting = []
  return async (task) => {
    if (active < width) active += 1
    else await new Promise(resolve => waiting.push(resolve))
    try {
      return await task()
    } finally {
      // Hand the slot straight to the next waiter so the count never exceeds `width`.
      const next = waiting.shift()
      if (next !== undefined) next()
      else active -= 1
    }
  }
}

/**
 * @private F04: ignoredFingerprintFiles without holding the event loop: fs/promises only (no readdirSync/lstatSync),
 * a bounded number of operations at once, the same files as the sync one.
 */
async function ignoredFingerprintFilesAsync(top, excluded, listed) {
  const skipped = (name) => {
    if (name === '.git' || name.startsWith('.git/')) return true
    if (excluded !== null && (name === excluded || name.startsWith(`${excluded}/`))) return true
    return name.split('/').some(part => FINGERPRINT_SKIP_DIRS.has(part))
  }
  const limited = asyncLimit(16)
  const files = new Set()
  const walk = async (dir) => {
    let entries
    try { entries = await limited(() => readdir(join(top, dir), { withFileTypes: true })) } catch { return false }
    const deeper = []
    for (const entry of entries) {
      if (entry.isDirectory() && FINGERPRINT_SKIP_DIRS.has(entry.name)) continue
      const name = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (excluded !== null && (name === excluded || name.startsWith(`${excluded}/`))) continue
        deeper.push(name)
        continue
      }
      if (entry.isSymbolicLink()) {
        let target
        try { target = await limited(() => stat(join(top, name))) } catch { continue }
        if (!target.isFile()) continue
      } else if (!entry.isFile()) continue
      files.add(name)
    }
    if (deeper.length === 0) return true
    const done = await Promise.all(deeper.map(sub => walk(sub)))
    return done.every(Boolean)
  }
  const names = []
  for (const raw of listed.toString('utf8').split('\0').filter(Boolean)) {
    const name = raw.split('\\').join('/').replace(/\/+$/, '')
    if (name === '' || skipped(name)) continue
    names.push(name)
  }
  const done = await Promise.all(names.map(async (name) => {
    let kind
    try { kind = await limited(() => lstat(join(top, name))) } catch { return true }
    if (kind.isSymbolicLink()) {
      let target
      try { target = await limited(() => stat(join(top, name))) } catch { return true }
      if (target.isFile()) files.add(name)
      return true
    }
    if (kind.isDirectory()) return walk(name)
    if (kind.isFile()) files.add(name)
    return true
  }))
  if (done.some(ok => ok === false)) return null
  return [...files].sort()
}

/**
 * @private Review of 1.15.0 (H16): what completeContentFingerprint hashes for one ignored file, from its stat (bigint):
 * path, size, modification and change time, not its content. Reading every ignored file (a `dist/`, an `.env`) at every
 * verify run held the host. A write moves both times; the change time moves too when a program sets the modification
 * time back.
 */
const IGNORED_MARK = 'ignored:'

function ignoredMark(info) {
  return `${IGNORED_MARK}${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

/**
 * F01: whether a value of a complete content map is an ignored file's mark instead of a git blob id.
 * @param {string} value - a value of completeContentMap / completeContentMapAsync.
 * @returns {boolean} whether it is.
 */
export function isIgnoredMark(value) {
  return typeof value === 'string' && value.startsWith(IGNORED_MARK)
}

/**
 * F01: the fingerprint of only the ignored files of a complete content map, so a final run can tell whether an
 * ignored input changed since its passes (contentFingerprint sees tracked and untracked files only).
 * @param {Map<string, string>|null} map - completeContentMap / completeContentMapAsync.
 * @returns {string|null} the fingerprint, or null for none.
 */
export function ignoredFingerprintOf(map) {
  if (map == null) return null
  return fingerprintOf(new Map([...map].filter(([, value]) => isIgnoredMark(value))))
}

/** The tracked and untracked files of a complete content map: what contentMap gives. */
export const withoutIgnored = map => new Map([...map].filter(([, value]) => !isIgnoredMark(value)))

/** @private The part of a complete fingerprint outside the content map: the truth directory as placeOf's `below` names it. */
function excludedBelow(below, exclude) {
  const rel = exclude === undefined ? '' : below(exclude)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : null
}

/**
 * F01: the complete content of a workspace as one map: every tracked and untracked file (contentMap), and every
 * ignored file by its metadata mark (path, size, modification and change time), the truth directory left out. Of the
 * ignored files the run outputs (screenshots, reports, coverage, ...) are left out too; a tracked or untracked one
 * counts (DSH #6 S2: a snapshot, an svg or a report a test reads could be broken and the earlier pass stood).
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - the truth directory to leave out.
 * @returns {Map<string, string>|null} path → blob id or ignored mark, or null when it cannot be computed.
 */
export function completeContentMap(cwd, exclude) {
  const base = contentMap(cwd, exclude)
  if (base === null) return null
  try {
    const { top, below } = placeOf(cwd)
    const ignored = ignoredFingerprintFiles(top, excludedBelow(below, exclude), gitSync(IGNORED_LISTING, { cwd: top, ...IGNORED_OPTIONS }))
    if (ignored === null) return null
    const map = new Map(base)
    for (const name of ignored) {
      if (isRunOutput(name)) continue
      try { map.set(name, ignoredMark(statSync(join(top, name), { bigint: true }))) } catch { return null }
    }
    return map
  } catch {
    return null
  }
}

/**
 * F01: completeContentMap without holding the event loop (git through gitAsync, the files through fs/promises); the
 * same map as completeContentMap.
 * @param {string} cwd - working directory.
 * @param {string} [exclude] - the truth directory to leave out.
 * @returns {Promise<Map<string, string>|null>} path → blob id or ignored mark, or null when it cannot be computed.
 */
export async function completeContentMapAsync(cwd, exclude) {
  const base = await contentMapAsync(cwd, exclude)
  if (base === null) return null
  try {
    const { top, below } = await placeOfAsync(cwd)
    const listed = (await gitAsync(IGNORED_LISTING, { cwd: top, encoding: 'buffer', ...IGNORED_OPTIONS })).stdout
    const ignored = await ignoredFingerprintFilesAsync(top, excludedBelow(below, exclude), listed)
    if (ignored === null) return null
    const map = new Map(base)
    const wanted = ignored.filter(name => !isRunOutput(name))
    // F04: the metadata stats run a few at a time off the event loop, and the map keeps the sorted order of the sync one.
    const marks = new Map()
    let next = 0
    const lane = async () => {
      while (next < wanted.length) {
        const name = wanted[next++]
        try {
          marks.set(name, ignoredMark(await stat(join(top, name), { bigint: true })))
        } catch {
          marks.set(name, null)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(16, wanted.length) }, lane))
    for (const name of wanted) {
      const mark = marks.get(name)
      if (typeof mark !== 'string') return null
      map.set(name, mark)
    }
    return map
  } catch {
    return null
  }
}

export function completeContentFingerprint(cwd, exclude) {
  return fingerprintOf(completeContentMap(cwd, exclude))
}

/**
 * Review of 1.15.0 (H16): completeContentFingerprint without holding the event loop; the same value as the sync one.
 * @param {string} cwd - working directory.
 * @param {string} [exclude] - the truth directory to leave out.
 * @returns {Promise<string|null>} fingerprint, or null when it cannot be computed.
 */
export async function completeContentFingerprintAsync(cwd, exclude) {
  return fingerprintOf(await completeContentMapAsync(cwd, exclude))
}

/**
 * GitHub #68: the code a review read, not the commit it was in: HEAD's files (path and blob) and the tracked changes,
 * the truth directory left out. A commit of the truth files alone (a new verify command, PROGRESS) leaves it the same,
 * where HEAD's id would differ.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {string|null} the fingerprint, or null when it cannot be told.
 */
export function codeFingerprint(cwd, exclude) {
  try {
    // The whole repository, from its top, whatever subdirectory the session works in. The repository's own config
    // must not run anything or shape what is hashed: no fsmonitor, no external diff, no textconv.
    const run = (args, at) => gitSync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: at, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024 * 1024 })
    const { top, below } = placeOf(cwd)
    const git = args => run(args, top)
    const rel = exclude === undefined ? '' : below(exclude)
    const excluded = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? `${rel}/` : null
    const spec = excluded === null ? ['--', '.'] : ['--', '.', `:(exclude)${rel}`]
    const tree = git(['ls-tree', '-r', '--full-tree', 'HEAD']).toString('utf8').split('\n').filter(line => line !== '' && (excluded === null || !line.split('\t')[1]?.startsWith(excluded)))
    const hash = createHash('sha256').update(tree.join('\n')).update('\0').update(git(['diff', 'HEAD', ...DIFF_CONTENT, ...spec]))
    // Files not added yet are code too (a new module the tracked code imports): by content.
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z', ...spec]).toString('utf8').split('\0').filter(Boolean).sort()
    for (const file of untracked.filter(name => !name.endsWith('/'))) hash.update(`\0${file}\0`).update(createHash('sha256').update(readFileSync(join(top, file))).digest('hex'))
    if (hasSubmodules(top)) hash.update(submoduleContent(top, git(['ls-files', '-s', '-z']).toString('utf8')))
    return hash.digest('hex')
  } catch {
    return null
  }
}

/**
 * F04: codeFingerprint without holding the event loop (git through gitAsync, untracked files through fs/promises); the
 * same value as the sync one.
 * @param {string} cwd - workspace.
 * @param {string} [exclude] - a directory to leave out (the truth directory).
 * @returns {Promise<string|null>} the fingerprint, or null when it cannot be told.
 */
export async function codeFingerprintAsync(cwd, exclude) {
  try {
    const run = async (args, at) => (await gitAsync(['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: at, encoding: 'buffer', windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024 * 1024 })).stdout
    const { top, below } = await placeOfAsync(cwd)
    const git = args => run(args, top)
    const rel = exclude === undefined ? '' : below(exclude)
    const excluded = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? `${rel}/` : null
    const spec = excluded === null ? ['--', '.'] : ['--', '.', `:(exclude)${rel}`]
    const [treeRaw, diffRaw, untrackedRaw] = await Promise.all([
      git(['ls-tree', '-r', '--full-tree', 'HEAD']),
      git(['diff', 'HEAD', ...DIFF_CONTENT, ...spec]),
      git(['ls-files', '--others', '--exclude-standard', '-z', ...spec]),
    ])
    const tree = treeRaw.toString('utf8').split('\n').filter(line => line !== '' && (excluded === null || !line.split('\t')[1]?.startsWith(excluded)))
    const hash = createHash('sha256').update(tree.join('\n')).update('\0').update(diffRaw)
    // Files not added yet are code too (a new module the tracked code imports): by content.
    const untracked = untrackedRaw.toString('utf8').split('\0').filter(Boolean).sort()
    for (const file of untracked.filter(name => !name.endsWith('/'))) hash.update(`\0${file}\0`).update(createHash('sha256').update(await readFile(join(top, file))).digest('hex'))
    if (hasSubmodules(top)) hash.update(await submoduleContentAsync(top, (await git(['ls-files', '-s', '-z'])).toString('utf8')))
    return hash.digest('hex')
  } catch {
    return null
  }
}

/** K31: Git Bash found for verify runs on Windows; undefined until first looked up, null when there is none. */
let gitBash

/**
 * K31: the bash.exe of Git for Windows. It runs the verify commands of a chain started before the plugin ran them with
 * the host's PowerShell, and the commands approved with it (M28: DSH gives the model PowerShell on Windows). Looked up once: CLAUDE_CODE_GIT_BASH_PATH,
 * then next to the git on PATH, then the default install. Never System32's bash.exe, which is WSL.
 * @returns {string|null} path of bash.exe, or null when Git Bash is not installed.
 */
export function findGitBash() {
  if (gitBash !== undefined) return gitBash
  const candidates = []
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) candidates.push(process.env.CLAUDE_CODE_GIT_BASH_PATH)
  try {
    for (const git of execFileSync('where', ['git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10_000 }).split(/\r?\n/).filter(Boolean)) {
      candidates.push(join(dirname(git), '..', 'bin', 'bash.exe'), join(dirname(git), '..', '..', 'bin', 'bash.exe'))
    }
  } catch {}
  candidates.push(join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'))
  gitBash = candidates.find(path => existsSync(path)) ?? null
  return gitBash
}

/** M06: what a run the user stopped says: it neither passed nor failed. */
export const STOPPED_TEXT = '被停止，未判定 (stopped before it finished: neither passed nor failed)'

/**
 * Review of 1.15.0 (M28): the UTF-8 preamble and the environment the host's PowerShell gives every command
 * (dsh-pwsh-local), so a verify command runs as the model tried it with its pwsh tool.
 */
const PWSH_PREAMBLE = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
const PWSH_ENV = { NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' }

/**
 * M28: how the host's PowerShell runs one command line (dsh-pwsh-local `argv`). pwsh -Command reports a failing native
 * program as 1; the last line hands its own code on, so exit 75 still says a precondition is missing.
 * @param {string} executable - pwsh.exe or powershell.exe.
 * @param {string} command - command line.
 * @returns {string[]} argv.
 */
export function pwshArgv(executable, command) {
  return [executable, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${PWSH_PREAMBLE}${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }`]
}

/**
 * M28: the PowerShell to run with when the host names none: PowerShell 7 where it is installed, else Windows PowerShell.
 * @returns {string} executable.
 */
export function defaultPwsh() {
  const seven = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')
  return existsSync(seven) ? seven : 'powershell.exe'
}

/**
 * M28: the run failed because its shell could not parse the command line (bash, PowerShell or cmd.exe), not on the work.
 * @param {string} output - the run's output.
 * @returns {boolean}
 */
export function shellSyntaxError(output) {
  const text = String(output ?? '').replace(/\x1b\[[0-9;]*m/g, '')
  return /-c: line \d+: (?:syntax error|unexpected EOF while looking for matching)|^(?:\/bin\/)?sh: \d+: Syntax error:|^ParserError:|CategoryInfo\s*: ParserError|was unexpected at this time\.\s*$/m.test(text)
}

/**
 * Kill a child and everything it started.
 * @param {import('node:child_process').ChildProcess} child - running child.
 * @param {number} since - when it was started.
 */
function killTree(child, since, warn = () => {}) {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') {
      // Review of 1.15.0 (L08): said when taskkill cannot start (System32 off PATH).
      endTrees([child.pid], { since, missing: error => warn(`verify: taskkill could not start (${error.message}); stopped only the command's own process, what it started may still run`) })
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

/** K11: verify commands running now, with when each started, so a relayd that stops takes their process trees along. */
const running = new Map()
const cancelled = new WeakSet()

/**
 * K11: kill every verify command still running, with all it started. relayd calls it when it stops (engine
 * `dispose`), and it runs by itself when the process exits for any other reason (a crash); only a kill from
 * outside, which runs no code, leaves them.
 */
export function stopVerifyRuns() {
  const live = []
  for (const [child, startedAt] of running) {
    cancelled.add(child)
    // Review of 1.15.0 (L09): a run the host's subprocess service started is stopped with its whole managed range.
    if (typeof child.terminate === 'function') {
      try { child.terminate() } catch { /* gone */ }
      continue
    }
    // M27: a sandboxed run the host's shell started.
    if (typeof child.result === 'function') {
      try { child.kill() } catch { /* gone */ }
      continue
    }
    if (child.exitCode !== null || child.signalCode !== null) continue
    if (process.platform === 'win32') {
      live.push({ pid: child.pid, startedAt })
      continue
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }
  if (live.length > 0) endTrees(live.map(run => run.pid), { since: Math.min(...live.map(run => run.startedAt)), wait: true })
  running.clear()
}
process.on('exit', stopVerifyRuns)

/**
 * K9: temporary directories of verify runs (and of background sessions, K10) that are a day old: a run whose
 * directory could not be removed (a process it left holds a file there) left it behind. relayd sweeps them at start;
 * a day is longer than any run or session that could still use one.
 * @param {number} [maxAgeMs] - age from which a directory counts as left behind.
 * @returns {Promise<number>} how many were removed.
 */
export async function sweepStaleTemp(maxAgeMs = 24 * 60 * 60_000) {
  let removed = 0
  let names = []
  try { names = await readdir(tmpdir()) } catch { return 0 }
  for (const name of names) {
    if (!/^relay-(verify|session)-/.test(name)) continue
    const path = join(tmpdir(), name)
    try {
      if (Date.now() - (await stat(path)).mtimeMs < maxAgeMs) continue
      await rm(path, { recursive: true, force: true })
      removed += 1
    } catch { /* held or gone: the next start tries again */ }
  }
  return removed
}

/**
 * Review of 1.15.0 (M27): what a verify command may see of the host's environment. Names that look like credentials
 * (KEY, PASSWORD, SECRET, TOKEN, any case) and every DSH_* name are left out, as the host's own scrubbedParentEnv does
 * for every process it starts (dsh-subprocess); PATH, HOME, locale and proxy settings stay. A name the verifyPassEnv
 * setting lists comes back as an explicit entry (the engine's runCommand), and RELAY_BASE is always explicit. Those that
 * name one repository (GIT_DIR, ...) are out too: the command works in the folder it runs in.
 * @returns {Record<string, string>} the environment without them.
 */
export function scrubbedVerifyEnv() {
  return Object.fromEntries(Object.entries(withoutRepository(process.env)).filter(([key, value]) => value !== undefined && !/KEY|PASSWORD|SECRET|TOKEN/i.test(key) && !key.toUpperCase().startsWith('DSH_')))
}

/** A command that drops the names of a repository itself, for a shell that starts with the host's own environment. */
function withoutRepositoryNames(command, dialect) {
  const names = repositoryNames(process.env)
  if (names.length === 0) return command
  return dialect === 'pwsh' ? `Remove-Item ${names.map(name => `Env:${name}`).join(',')}; ${command}` : `unset ${names.join(' ')}\n${command}`
}

/**
 * How a verify command is started, with its own temporary directory. Git Bash is started with the inherited TEMP and
 * hands the run's directory to the command by export: the first Git Bash process of a user mounts /tmp on its TEMP
 * for every Git Bash process after it, so one started on a run's directory left /tmp pointing at a removed
 * directory, for the whole machine, once the run ended.
 * @param {{ command: string, bash: string|null, temp: string|null, extra?: Record<string, string>, base?: Record<string, string> }} input -
 *   what to run; `base` the environment it starts from (the host's own, scrubbed).
 * @returns {{ file: string, args: string[], env: Record<string, string|undefined> }} how to spawn it.
 */
export function verifyLaunch({ command, bash, temp, extra = {}, base = scrubbedVerifyEnv() }) {
  if (temp === null) return { file: bash ?? command, args: bash === null ? [] : ['-c', command], env: { ...base, ...extra } }
  if (bash !== null) {
    const quoted = `'${temp.replace(/'/g, `'\\''`)}'`
    return { file: bash, args: ['-c', `export TEMP=${quoted} TMP=${quoted} TMPDIR=${quoted}\n${command}`], env: { ...base, ...extra } }
  }
  return {
    file: command,
    args: [],
    env: {
      ...Object.fromEntries(Object.entries(base).filter(([key]) => !/^(TEMP|TMP|TMPDIR)$/i.test(key))),
      TEMP: temp, TMP: temp, TMPDIR: temp,
      ...extra,
    },
  }
}

/**
 * Run one command line through the platform shell; on Windows through Git Bash when it is installed (K31), else cmd.exe;
 * with `pwsh` (M28), through that PowerShell the way the host's own pwsh tool runs it.
 * @param {string} command - command line.
 * @param {{ cwd: string, timeoutMs: number, signal?: AbortSignal }} options - where, how long, and (M06) the caller's stop:
 *   aborted, the command's process tree is killed and the run is `stopped` (exitCode null), no verdict on the code.
 * @returns {Promise<{ command: string, exitCode: number|null, timedOut: boolean, stopped?: true, durationMs: number, outputTail: string, head: string|null, at: string, by: 'plugin' }>} run record.
 */
let windowsCodePageLabel
let windowsCodePageResolved = false

/** The console output code page on Windows (GBK on a Simplified Chinese system), decoded with TextDecoder. */
function windowsOutputDecoder() {
  if (!windowsCodePageResolved) {
    windowsCodePageResolved = true
    let codePage = 0
    try {
      const raw = execFileSync('chcp.com', [], { encoding: 'buffer', windowsHide: true, timeout: 5000 }).toString('latin1')
      const match = raw.match(/\d+/)
      if (match !== null) codePage = Number(match[0])
    } catch { /* no console: use the common fallback */ }
    windowsCodePageLabel = codePageLabel(codePage)
  }
  return new TextDecoder(windowsCodePageLabel)
}

/**
 * The TextDecoder label of a Windows code page. Review of 1.15.0 (L06): a code page outside the table (850, 437, 852,
 * what a hidden console's chcp reports) is decoded as lenient UTF-8, not GBK; only an unknown one (0, chcp failed)
 * keeps the GBK fallback.
 */
export function codePageLabel(codePage) {
  const labels = { 936: 'gbk', 54936: 'gb18030', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr', 874: 'windows-874', 1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253', 1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258' }
  if (codePage === 65001) return 'utf-8'
  if (codePage === 0) return 'gbk'
  return labels[codePage] ?? 'utf-8'
}

/**
 * Decode one command's bytes. UTF-8 is tried strictly per line so a Windows program that writes in the console
 * code page (PowerShell/cmd on a Chinese system writes GBK) is still readable, and a multi-byte character split
 * across stream chunks is decoded only after all bytes are collected.
 */
export function decodeVerifyOutput(buffer, { truncated = false, codePage } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return ''
  // Review of 1.15.0 (L06): output cut from the front can start inside a UTF-8 character; its continuation bytes would
  // fail the strict decode and turn the whole line into GBK.
  if (truncated) {
    let skip = 0
    while (skip < 3 && skip < buffer.length && (buffer[skip] & 0xc0) === 0x80) skip += 1
    buffer = buffer.subarray(skip)
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer.subarray(2))
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer.subarray(2))
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return new TextDecoder('utf-8').decode(buffer.subarray(3))
  if (process.platform !== 'win32') return new TextDecoder('utf-8').decode(buffer)
  const fallback = codePage === undefined ? windowsOutputDecoder() : new TextDecoder(codePageLabel(codePage))
  const strict = new TextDecoder('utf-8', { fatal: true })
  const decodeLine = (line) => {
    try { return strict.decode(line) } catch { return fallback.decode(line) }
  }
  const parts = []
  let start = 0
  // L06: a progress bar redrawn with \r is a line of its own, so UTF-8 before it is not decoded with the GBK after it.
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0a && buffer[index] !== 0x0d) continue
    parts.push(decodeLine(buffer.subarray(start, index + 1)))
    start = index + 1
  }
  if (start < buffer.length) parts.push(decodeLine(buffer.subarray(start)))
  return parts.join('')
}

export async function runVerifyCommand(command, { cwd, timeoutMs, env: extra = {}, subprocess, shellArgv, pwsh, sandbox, warn = () => {}, signal, gitHead = gitHeadAsync }) {
  const startedAt = Date.now()
  const at = new Date(startedAt).toISOString()
  // M06: stopped before it started (it waited in the chain's verify queue): nothing runs.
  if (signal?.aborted === true) return Promise.resolve({ command, exitCode: null, timedOut: false, stopped: true, durationMs: 0, outputTail: `[relay] ${STOPPED_TEXT}: not started`, outputLog: '', head: null, at, by: 'plugin', shell: null })
  // Review of 1.15.0 (H16): asked without holding the host, once per command run.
  const head = await gitHead(cwd)
  // M1: the caller's stop can arrive while git is asked for HEAD; never start the command after that.
  if (signal?.aborted === true) return { command, exitCode: null, timedOut: false, stopped: true, durationMs: Date.now() - startedAt, outputTail: `[relay] ${STOPPED_TEXT}: not started`, outputLog: '', head, at, by: 'plugin', shell: null }
  // The command's own temporary directory, removed after the run: test suites that never clean up
  // after themselves would otherwise leave every run's directories in the system temp directory.
  // Without one (a full disk) the command runs with the inherited environment.
  let temp = null
  try { temp = mkdtempSync(join(tmpdir(), 'relay-verify-')) } catch {}
  return new Promise((resolvePromise) => {
    let chunks = []
    let bufferedBytes = 0
    let cut = false
    let timedOut = false
    let userStopped = false
    let settled = false
    let timer
    let backstop
    const keep = (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      chunks.push(bytes)
      bufferedBytes += bytes.length
      // Keep four bytes per output character so a multi-byte character is never cut in half.
      while (bufferedBytes > OUTPUT_LOG * 4 && chunks.length > 1) {
        bufferedBytes -= chunks[0].length
        chunks.shift()
        cut = true
      }
      if (chunks.length === 1 && bufferedBytes > OUTPUT_LOG * 4) {
        chunks[0] = chunks[0].subarray(-OUTPUT_LOG * 4)
        bufferedBytes = chunks[0].length
        cut = true
      }
    }
    const finish = (exitCode, extra = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(backstop)
      signal?.removeEventListener('abort', onAbort)
      if (child !== undefined) running.delete(child)
      // The shell can exit successfully even when shutdown interrupted its children.
      const stopped = cancelled.has(child)
      let output = decodeVerifyOutput(Buffer.concat(chunks), { truncated: cut })
      if (output.length > OUTPUT_LOG * 2) output = output.slice(-OUTPUT_LOG)
      const text = `${output}${extra}${stopped ? '\n[relay] verification cancelled during shutdown' : ''}${userStopped ? `\n[relay] ${STOPPED_TEXT}` : ''}`
      // A process the command left behind may still hold files here; what it holds stays (K9: swept at the next
      // relayd start). Removed without blocking relayd, before the run is reported.
      const removed = temp === null ? Promise.resolve() : rm(temp, { recursive: true, force: true }).catch(() => {})
      void removed.then(() => resolvePromise({
        command,
        exitCode: stopped || userStopped ? null : exitCode,
        timedOut,
        ...(userStopped ? { stopped: true } : {}),
        durationMs: Date.now() - startedAt,
        outputTail: text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text,
        // GitHub #112: the longer end, for the file a failed final run leaves (never stored on a record).
        outputLog: text.length > OUTPUT_LOG ? text.slice(-OUTPUT_LOG) : text,
        head,
        at,
        by: 'plugin',
        shell,
      }))
    }
    let child
    let shell = null
    // M06: the caller (a tool call the user stopped) aborts: the whole process tree goes, and the run is no verdict.
    const onAbort = () => {
      if (settled || userStopped) return
      userStopped = true
      if (child === undefined) return
      if (typeof child.terminate === 'function') child.terminate()
      else if (sandbox !== undefined) child.kill?.()
      else killTree(child, startedAt, warn)
    }
    if (sandbox !== undefined) {
      // Review of 1.15.0 (M27, verifySandbox): through the host's shell under the chain head's sandbox policy, the way
      // the head's own commands run; the run's directory and its temporary directory are writable on top of it.
      shell = `host-${sandbox.shell?.program?.dialect ?? 'shell'}`
      if (typeof sandbox.shell?.execute !== 'function' || sandbox.policy === undefined) {
        finish(null, '\n[relay] not run: verifySandbox is on, but the host has no shell or sandbox policy to run it under')
        return
      }
      if (signal?.aborted === true) {
        userStopped = true
        finish(null)
        return
      }
      const roots = [...(sandbox.policy.additionalWritableRoots ?? []), cwd, ...(temp === null ? [] : [temp])]
      const env = temp === null ? { ...extra } : { TEMP: temp, TMP: temp, TMPDIR: temp, ...extra }
      backstop = setTimeout(() => {
        child?.kill?.()
        finish(null, '\n[relay] no exit reported; counted as failed')
      }, timeoutMs + 10_000)
      backstop.unref?.()
      // F32: listen for the caller's abort during the startup window too. The backstop can finish this run before
      // shell.execute resolves; without the listener attached here the stop would be recorded as a plain failure.
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted === true) onAbort()
      void (async () => {
        let execution
        try {
          execution = await sandbox.shell.execute(sandbox.shell.resolve({ command: withoutRepositoryNames(command, sandbox.shell.program?.dialect), workdir: cwd, timeoutMs, onExpiry: 'none', stdoutMaxBytes: OUTPUT_LOG * 4, env, sandboxPolicy: { ...sandbox.policy, additionalWritableRoots: roots } }))
        } catch (error) {
          finish(null, `\n[relay] could not start: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        child = execution
        // F03: the backstop (or the host stopping) finished this run while shell.execute was still starting it: stop the
        // execution at once; it never enters the running map and starts no timer.
        if (settled) {
          try { execution.kill?.() } catch { /* gone */ }
          return
        }
        if (signal?.aborted === true) {
          // F03: stopped while it was still being started: terminate it now that it exists, and keep it out of the
          // running map (nothing is left behind for stopVerifyRuns to find); no time limit timer is started for it.
          userStopped = true
          try { execution.kill?.() } catch { /* gone */ }
        } else {
          running.set(execution, startedAt)
          signal?.addEventListener('abort', onAbort, { once: true })
          timer = setTimeout(() => {
            timedOut = true
            execution.kill()
          }, timeoutMs)
        }
        try {
          const result = await execution.result()
          for (const part of [result.stdout?.text, result.stderr?.text]) if (typeof part === 'string' && part.length > 0) keep(Buffer.from(part, 'utf8'))
          finish(timedOut ? null : result.exitCode, timedOut ? `\n[relay] killed after ${Math.round(timeoutMs / 1000)}s` : '')
        } catch (error) {
          finish(null, `\n[relay] could not start: ${error instanceof Error ? error.message : String(error)}`)
        }
      })()
      return
    }
    let argv = null
    let launch
    if (signal?.aborted === true) {
      userStopped = true
      finish(null)
      return
    }
    // M28: a command recorded with Git Bash on Windows: what it starts breaks away from the host's Job (see below). Said
    // when something may have stayed: at the time limit, or when a process still held the output after the exit.
    let leftNote = ''
    try {
      const bash = process.platform === 'win32' && typeof pwsh !== 'string' ? findGitBash() : null
      shell = typeof pwsh === 'string' ? 'pwsh' : bash === null ? (process.platform === 'win32' ? 'cmd.exe' : 'sh') : 'git-bash'
      if (shell === 'git-bash') leftNote = '\n[relay] ran through Git Bash, the shell this command was recorded with: a background service it started is not stopped when it ends'
      launch = verifyLaunch({ command, bash, temp, extra: typeof pwsh === 'string' ? { ...PWSH_ENV, ...extra } : extra })
      // Review of 1.15.0 (L08, L09): through the host's subprocess service when it has one. It owns the command and
      // everything it starts as one range (a Linux scope, a Windows Job), detached services included, and stops the
      // range without a taskkill of ours. Windows stays on Node's spawn and taskkill for now: Git Bash (msys) starts
      // every program with CREATE_BREAKAWAY_FROM_JOB because the host's Job allows breakaway, so the Job would hold
      // only bash.exe and a time limit would leave the rest running; and the service quotes arguments the MSVC way,
      // which cmd.exe does not read back. `shellArgv` (a shell that stays in the Job, such as the host's own) puts a
      // Windows command in the range too. M28: so does the host's PowerShell, which a new chain on Windows runs with.
      if (typeof subprocess?.spawn === 'function') {
        // The service hands on the host's own environment, so the command drops the names of a repository itself.
        if (typeof pwsh === 'string') argv = pwshArgv(pwsh, withoutRepositoryNames(command, 'pwsh'))
        else if (Array.isArray(shellArgv)) argv = [...shellArgv, command]
        else if (process.platform !== 'win32') argv = ['/bin/sh', '-c', withoutRepositoryNames(launch.file, 'sh')]
      }
      if (argv !== null) {
        // The service lays these on its own environment, from which it took credentials and DSH_* out.
        const env = temp === null ? { ...extra } : { TEMP: temp, TMP: temp, TMPDIR: temp, ...extra }
        child = subprocess.spawn({ argv, cwd, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000, env: typeof pwsh === 'string' ? { ...PWSH_ENV, ...env } : env })
        running.set(child, startedAt)
      } else if (typeof pwsh === 'string') {
        // No subprocess service (a bare host): PowerShell through Node, killed as a tree like any other.
        const [file, ...args] = pwshArgv(pwsh, command)
        child = spawn(file, args, { cwd, env: launch.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        if (child.pid !== undefined) running.set(child, startedAt)
      } else {
        child = spawn(launch.file, launch.args, {
          cwd,
          env: launch.env,
          shell: bash === null,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
        if (child.pid !== undefined) running.set(child, startedAt)
      }
    } catch (error) {
      finish(null, `\n[relay] could not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    // P65: stopped while git was asked for HEAD, before the process started: a listener added now never fires.
    if (signal?.aborted === true) onAbort()
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    // The exit code decides as soon as the command exits. A background process it left behind
    // can keep the output pipes open forever, so 'close' only gets a short grace for the tail.
    const release = () => {
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    // A last resort for a child whose exit is never reported: the run counts as failed.
    backstop = setTimeout(() => {
      release()
      finish(null, '\n[relay] no exit reported; counted as failed')
    }, timeoutMs + 10_000)
    backstop.unref?.()
    if (argv !== null) {
      const handle = child
      timer = setTimeout(() => {
        timedOut = true
        handle.terminate()
      }, timeoutMs)
      // The service drains the pipes for graceMs after the command exits, then reports it even when a process it left
      // holds them.
      const rangeEmpty = ms => handle.waitForExit(AbortSignal.timeout(ms)).catch(() => false)
      handle.done.then(async ({ exitCode }) => {
        let note = timedOut ? `\n[relay] killed after ${Math.round(timeoutMs / 1000)}s` : ''
        // L09: what the command left running (a service started detached) is stopped with the rest of its range.
        if (!timedOut && !(await rangeEmpty(200))) {
          handle.terminate()
          await rangeEmpty(10_000)
          note += '\n[relay] the command left processes running (a background service?); they were stopped when it ended'
        }
        release()
        finish(timedOut ? null : exitCode, note)
      }, (error) => {
        handle.terminate()
        release()
        finish(null, `\n[relay] could not start: ${error instanceof Error ? error.message : String(error)}`)
      })
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      killTree(child, startedAt, warn)
    }, timeoutMs)
    child.on('error', (error) => finish(null, `\n[relay] could not start: ${error.message}`))
    child.on('exit', (code) => {
      const result = timedOut || userStopped ? null : code
      const extra = timedOut ? `\n[relay] killed after ${Math.round(timeoutMs / 1000)}s${leftNote}` : ''
      const grace = setTimeout(() => {
        release()
        finish(result, `${extra}\n[relay] output closed after exit; a process the command started may still run${timedOut ? '' : leftNote}`)
      }, 1000)
      child.once('close', () => {
        clearTimeout(grace)
        finish(result, extra)
      })
    })
  })
}
