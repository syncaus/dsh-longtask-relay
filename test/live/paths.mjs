// Where the live harness finds the host, its Node and the plugin. No machine's own paths: everything comes from
// environment variables or sits next to this file.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DSH_VERSION = '0.3.0-rc.4'
export const here = dirname(fileURLToPath(import.meta.url))
export const repo = resolve(here, '..', '..')

/** DSH_LIVE_HOST, else test/live/.host (ignored by git). */
export function defaultHostDir() {
  return resolve(process.env.DSH_LIVE_HOST || join(here, '.host'))
}

/** The node binary install.mjs put in dir/node, if any. */
export function nodeIn(dir) {
  const candidates = process.platform === 'win32' ? [join(dir, 'node', 'node.exe')] : [join(dir, 'node', 'bin', 'node')]
  return candidates.find(existsSync)
}

/** Whether a version meets a range made of `^x.y.z` and `>=x.y.z` parts joined by `||`. */
export function satisfies(version, range) {
  const parse = text => text.split('.').map(Number)
  const compare = (a, b) => {
    for (let at = 0; at < 3; at += 1) if (a[at] !== b[at]) return a[at] - b[at]
    return 0
  }
  const v = parse(version)
  return range.split('||').map(part => part.trim()).some((part) => {
    const caret = /^\^(\d+\.\d+\.\d+)$/.exec(part)
    if (caret) {
      const floor = parse(caret[1])
      return v[0] === floor[0] && compare(v, floor) >= 0
    }
    const atLeast = /^>=\s*(\d+\.\d+\.\d+)$/.exec(part)
    if (atLeast) return compare(v, parse(atLeast[1])) >= 0
    return false
  })
}

/**
 * What the scenarios run on, or why they cannot run.
 * @returns {{ host: string, bin: string, node: string } | { missing: string }}
 */
export function findHost() {
  const host = defaultHostDir()
  const bin = join(host, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(bin)) return { missing: `no DSH host at ${host} (set DSH_LIVE_HOST, or run: node test/live/install.mjs)` }
  let node = process.env.DSH_LIVE_NODE || nodeIn(host)
  if (node === undefined) node = process.execPath
  let version
  try {
    version = execFileSync(node, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim()
  } catch (error) {
    return { missing: `cannot run node at ${node}: ${error.message}` }
  }
  const range = JSON.parse(readFileSync(join(host, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).engines?.node ?? '>=0.0.0'
  if (!satisfies(version, range)) return { missing: `node ${version} at ${node} does not meet the host's ${range} (run: node test/live/install.mjs)` }
  return { host, bin, node }
}
