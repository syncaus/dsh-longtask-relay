// Install the real host the live scenarios run on: @deepseek-ai/dsh at DSH_VERSION and a Node that meets its engines.
// usage: node test/live/install.mjs [dir]
// dir defaults to DSH_LIVE_HOST, else test/live/.host. Nothing is read from a global npm cache (the cache sits in dir);
// what is already there is kept, so running it again only fills in what is missing.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DSH_VERSION, defaultHostDir, nodeIn, satisfies } from './paths.mjs'

const dir = resolve(process.argv[2] ?? defaultHostDir())
mkdirSync(dir, { recursive: true })
const log = text => console.log(`[install] ${text}`)

// 1. The host package.
const manifest = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
const installed = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : undefined
if (installed === DSH_VERSION) log(`@deepseek-ai/dsh ${DSH_VERSION} is already in ${dir}`)
else {
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'dsh-live-host', private: true }, null, 2)}\n`)
  log(`installing @deepseek-ai/dsh@${DSH_VERSION} into ${dir}`)
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  execFileSync(npm, ['install', '--prefix', dir, `@deepseek-ai/dsh@${DSH_VERSION}`, '--cache', join(dir, '.npm-cache'), '--no-audit', '--no-fund', '--save-exact'], { stdio: 'inherit', shell: process.platform === 'win32' })
}

// 2. A Node its engines accept: this one when it does, else the version the range starts at, downloaded into dir/node.
const range = JSON.parse(readFileSync(manifest, 'utf8')).engines?.node ?? '>=0.0.0'
if (nodeIn(dir) !== undefined) log(`node is already in ${join(dir, 'node')}`)
else if (satisfies(process.versions.node, range)) log(`this node ${process.versions.node} meets ${range}; the scenarios use it`)
else {
  const version = /(\d+\.\d+\.\d+)/.exec(range)?.[1]
  if (version === undefined) throw new Error(`cannot read a version out of the engines range ${range}`)
  const platform = process.platform === 'win32' ? 'win' : process.platform
  const arch = process.arch
  const name = `node-v${version}-${platform}-${arch}`
  const archive = platform === 'win' ? `${name}.zip` : `${name}.tar.xz`
  const url = `https://nodejs.org/dist/v${version}/${archive}`
  const download = join(dir, archive)
  log(`downloading ${url} (this node ${process.versions.node} does not meet ${range})`)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  writeFileSync(download, Buffer.from(await response.arrayBuffer()))
  const unpack = join(dir, '.node-unpack')
  rmSync(unpack, { recursive: true, force: true })
  mkdirSync(unpack, { recursive: true })
  // Windows' own bsdtar unpacks zip; a GNU tar earlier on PATH (Git Bash) reads `D:` as a remote host.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
  execFileSync(tar, ['-xf', download, '-C', unpack], { stdio: 'inherit' })
  renameSync(join(unpack, readdirSync(unpack)[0]), join(dir, 'node'))
  rmSync(unpack, { recursive: true, force: true })
  rmSync(download, { force: true })
  if (nodeIn(dir) === undefined) throw new Error(`no node binary under ${join(dir, 'node')} after unpacking`)
  log(`node ${version} is in ${join(dir, 'node')}`)
}
log(`done. Run the scenarios with DSH_LIVE_HOST=${dir} node ${join(dirname(fileURLToPath(import.meta.url)), 'run.mjs')} --all`)
