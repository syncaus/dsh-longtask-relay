#!/usr/bin/env node
/**
 * Count which declarations of client.js no entry reaches (L23).
 *
 * The entries are the code that runs on its own: the factory body and
 * `apply(ctx)` outside any named declaration, which is where every slot is
 * registered (`ctx.slots.register(..., Component)`). From there it follows
 * identifier references through the named declarations of those two scopes
 * (`function X`, `const X =`). A declaration no path reaches is printed with
 * its line range; the exit code is 1 when there is one.
 *
 * Strings and comments are blanked first, so a name inside a string or a
 * comment does not count as a use. Usage: node scripts/dead-components.mjs [file] [--json]
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/** Replace comments and the literal parts of strings with spaces; keep newlines and `${}` code. */
export function blank(src) {
  const out = src.split('')
  const stack = [] // template nesting: each entry is the brace depth at which its ${ opened
  let depth = 0
  let i = 0
  let lastSig = ''
  const wipe = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ' }
  const regexAllowed = () => lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) || /\b(return|typeof|case|in|of|delete|void|throw|new)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd())
  const readTemplate = () => {
    // i is just past a backtick or a closing } of ${}
    const start = i
    while (i < src.length) {
      const c = src[i]
      if (c === '\\') { i += 2; continue }
      if (c === '`') { wipe(start, i); i++; lastSig = 'x'; return }
      if (c === '$' && src[i + 1] === '{') { wipe(start, i); i += 2; stack.push(depth); depth++; lastSig = '{'; return }
      i++
    }
    wipe(start, i)
  }
  while (i < src.length) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; wipe(i, end); i = end; continue }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; wipe(i, end); i = end; continue }
    if (c === '\'' || c === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
      wipe(i + 1, j); i = j + 1; lastSig = 'x'; continue
    }
    if (c === '`') { i++; readTemplate(); continue }
    if (c === '/' && regexAllowed()) {
      let j = i + 1
      let cls = false
      while (j < src.length && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '[') cls = true
        else if (src[j] === ']') cls = false
        else if (src[j] === '/' && !cls) break
        j++
      }
      wipe(i + 1, j); i = j + 1; lastSig = 'x'; continue
    }
    if (c === '{') depth++
    if (c === '}') {
      depth--
      if (stack.length > 0 && stack[stack.length - 1] === depth) { stack.pop(); i++; readTemplate(); continue }
    }
    if (!/\s/.test(c)) lastSig = /[A-Za-z0-9_$)\]]/.test(c) ? (c === ')' || c === ']' ? 'x' : 'x') : c
    if (/[A-Za-z_$]/.test(c)) {
      let j = i
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++
      const word = src.slice(i, j)
      lastSig = /^(return|typeof|case|in|of|delete|void|throw|new)$/.test(word) ? '(' : 'x'
      i = j
      continue
    }
    i++
  }
  return out.join('')
}

/** Brace depth (of {} only) at the start of every offset, computed on blanked code. */
function depthsOf(code) {
  const depth = new Int32Array(code.length + 1)
  let d = 0
  for (let i = 0; i < code.length; i++) {
    depth[i] = d
    if (code[i] === '{') d++
    else if (code[i] === '}') d--
  }
  depth[code.length] = d
  return depth
}

/** The named declarations of the factory and apply scopes, each with its source span. */
export function analyse(src) {
  const code = blank(src)
  const depth = depthsOf(code)
  const factory = code.indexOf('factory(require) {')
  const apply = code.indexOf('apply(ctx) {')
  if (factory < 0 || apply < 0) throw new Error('client.js layout changed: factory(require) / apply(ctx) not found')
  const scopeDepths = new Set([depth[factory] + 1, depth[apply] + 1])
  const decls = []
  const re = /^[ \t]*(?:(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)/gm
  let m
  while ((m = re.exec(code)) !== null) {
    const start = m.index + m[0].length - m[0].trimStart().length
    if (start < factory || !scopeDepths.has(depth[start])) continue
    const name = m[1] ?? m[2]
    let end
    if (m[1]) {
      // function: to the brace that closes its body
      const open = code.indexOf('{', code.indexOf(')', start))
      end = open
      while (end < code.length && !(code[end] === '}' && depth[end] === depth[open] + 1)) end++
      end++
    } else {
      // const: to the end of the statement (all brackets closed, next line not a continuation)
      let j = start
      let b = 0
      for (; j < code.length; j++) {
        const c = code[j]
        if ('([{'.includes(c)) b++
        else if (')]}'.includes(c)) { b--; if (b < 0) break }
        else if (c === '\n' && b === 0) {
          const rest = code.slice(j + 1).match(/^\s*(\S)(\S?)/)
          if (rest === null || !/[.?:+\-*/&|=,]/.test(rest[1]) || (rest[1] === '/' && false)) break
        }
      }
      end = j
    }
    decls.push({ name, start, end })
  }
  const byName = new Map()
  for (const d of decls) {
    if (byName.has(d.name)) d.dup = true
    else byName.set(d.name, d)
  }
  const lineOf = off => src.slice(0, off).split('\n').length
  const idents = text => new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? [])
  // Root: the factory body with every declaration span cut out.
  const factoryEnd = (() => { let j = code.indexOf('{', factory); const d0 = depth[j]; j++; while (j < code.length && !(code[j] === '}' && depth[j] === d0 + 1)) j++; return j })()
  const top = decls.filter(d => !decls.some(o => o !== d && o.start < d.start && o.end >= d.end))
  let root = ''
  let at = code.indexOf('{', factory) + 1
  for (const d of [...top].sort((a, b) => a.start - b.start)) { root += code.slice(at, d.start) + ' '; at = Math.max(at, d.end) }
  root += code.slice(at, factoryEnd)
  const reached = new Set()
  const queue = [...idents(root)]
  while (queue.length > 0) {
    const name = queue.pop()
    if (reached.has(name) || !byName.has(name)) continue
    reached.add(name)
    const d = byName.get(name)
    for (const id of idents(code.slice(d.start, d.end))) if (id !== name) queue.push(id)
  }
  const dead = decls
    .filter(d => !d.dup && !reached.has(d.name))
    .map(d => ({ name: d.name, from: lineOf(d.start), to: lineOf(d.end), lines: lineOf(d.end) - lineOf(d.start) + 1 }))
  return { declarations: decls.length, reached: reached.size, dead }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const file = args.find(a => !a.startsWith('--')) ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')
  const result = analyse(readFileSync(file, 'utf8'))
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else {
    for (const d of result.dead) console.log(`${d.name}\t${d.from}-${d.to}\t${d.lines}`)
    console.log(`declarations ${result.declarations}, reached ${result.reached}, unreachable ${result.dead.length} (${result.dead.reduce((s, d) => s + d.lines, 0)} lines)`)
  }
  process.exitCode = result.dead.length > 0 ? 1 : 0
}
