// Run live scenarios: the real DSH host, the real plugin, a fake model in the host process (test/live/driver).
// usage: node test/live/run.mjs <scenario...> | --all | --list
// Exit 0 when every scenario's expectations hold, 1 when one does not (its log is printed and its run directory kept),
// 75 when no host is installed (node test/live/install.mjs; DSH_LIVE_HOST says where), or when a scenario that drives a
// browser (export browser = true; test/live/browser.mjs) finds no Edge or Chrome (LIVE_BROWSER says where).
// Env: DSH_LIVE_HOST, DSH_LIVE_NODE (a node other than the host's), LIVE_PLUGIN (another plugin tree, e.g. an old
// release, instead of this repository), LIVE_KEEP=1 (keep run directories after a pass).
//
// A scenario (test/live/scenarios/<name>.mjs) exports:
//   default(kit) or phases: [kit => ..., ...]  each phase is a new host process over the same DSH_HOME (a restart)
//   hosts       how many hosts run each phase at once over the same DSH_HOME (default 1); kit.hostIndex tells them apart
//   startAfter  { <host index>: <signal> }: that host starts only once another host gave kit.signal(<signal>)
//   config      the plugin's row config      timeout   seconds per phase (default 120)      sources   review ids it covers
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findHost, here, repo } from './paths.mjs'
import { findBrowser } from './browser.mjs'

const scenariosDir = join(here, 'scenarios')
const listScenarios = () => readdirSync(scenariosDir).filter(name => name.endsWith('.mjs')).map(name => name.slice(0, -4)).sort()

const args = process.argv.slice(2)
if (args.includes('--list')) {
  for (const name of listScenarios()) {
    const scenario = await import(pathToFileURL(join(scenariosDir, `${name}.mjs`)).href)
    console.log(`${name}${scenario.sources?.length ? `  [${scenario.sources.join(', ')}]` : ''}`)
  }
  process.exit(0)
}
const names = args.includes('--all') ? listScenarios() : args.filter(arg => !arg.startsWith('--'))
if (names.length === 0) {
  console.log('usage: node test/live/run.mjs <scenario...> | --all | --list')
  process.exit(2)
}
for (const name of names) {
  if (!existsSync(join(scenariosDir, `${name}.mjs`))) {
    console.log(`no scenario ${name}; there are: ${listScenarios().join(', ')}`)
    process.exit(2)
  }
}
for (const name of names) {
  const scenario = await import(pathToFileURL(join(scenariosDir, `${name}.mjs`)).href)
  if (scenario.browser === true && findBrowser() === undefined) {
    console.log(`live scenario ${name} cannot run: it drives a browser and no Edge or Chrome was found (set LIVE_BROWSER)`)
    process.exit(75)
  }
}
const found = findHost()
if ('missing' in found) {
  console.log(`live scenarios cannot run: ${found.missing}`)
  process.exit(75)
}
const plugin = resolve(process.env.LIVE_PLUGIN || repo)
if (!existsSync(join(plugin, 'node_modules', '@larksuiteoapi'))) {
  console.log(`live scenarios cannot run: the plugin at ${plugin} has no dependencies installed (run npm ci there)`)
  process.exit(75)
}

const freePort = () => new Promise((done, fail) => {
  const server = createServer()
  server.once('error', fail)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => done(port))
  })
})

/** A throwaway DSH_HOME whose `web` profile mounts the plugin and the driver, and a small git workspace. */
function setup(run, config, { workspaceAsDefault = false } = {}) {
  const profile = join(run, 'home', 'profiles', 'web')
  const modules = join(profile, 'node_modules')
  mkdirSync(modules, { recursive: true })
  const skip = /^[\\/](\.git|\.relay|test|docs|market|node_modules)([\\/]|$)/
  cpSync(plugin, join(modules, 'dsh-longtask-relay'), { recursive: true, filter: source => !skip.test(source.slice(plugin.length)) })
  symlinkSync(join(plugin, 'node_modules'), join(modules, 'dsh-longtask-relay', 'node_modules'), 'junction')
  cpSync(join(here, 'driver'), join(modules, 'relay-live-driver'), { recursive: true })
  const version = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8')).version
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'dsh-longtask-relay': version, 'relay-live-driver': '1.0.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-longtask-relay', 'relay-live-driver'] } },
  }, null, 2))
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  // The host's first-use workspace sits under the account's Documents folder; here it goes under the run directory, so
  // no scenario writes into the real one.
  const documents = join(run, 'documents')
  mkdirSync(documents, { recursive: true })
  const rows = [`- id: workspace-controller\n  name: '@deepseek-ai/dsh-api-workspace-controller'\n  config: ${JSON.stringify({ documentsDirectory: documents })}\n`]
  // The run directory sits on the temporary disk: the finish's free-space floor would judge this machine, not the plugin
  // (as in test/smoke.mjs). A scenario that sets finishMinFreeGiB keeps its own.
  config = { finishMinFreeGiB: 0, ...config }
  if (Object.keys(config).length > 0) rows.unshift(`- id: longtask-relay\n  name: 'dsh-longtask-relay'\n  config: ${JSON.stringify(config)}\n`)
  writeFileSync(join(profile, 'cordis.patch.yml'), rows.join(''))
  const ws = join(run, 'ws')
  mkdirSync(join(ws, 'src'), { recursive: true })
  writeFileSync(join(ws, 'package.json'), '{"name":"demo","version":"1.0.0"}\n')
  writeFileSync(join(ws, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(ws, 'check.js'), 'process.exit(0)\n')
  const git = (...rest) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...rest], { cwd: ws, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'live@example.invalid')
  git('config', 'user.name', 'live')
  git('config', 'core.autocrlf', 'false')
  git('add', 'package.json', 'src', 'check.js')
  git('commit', '-q', '-m', 'init')
  // A scenario that starts on the web app's first screen: the person's project is the workspace it offers first.
  if (workspaceAsDefault) {
    mkdirSync(join(documents, 'deepseek-harness'), { recursive: true })
    symlinkSync(ws, join(documents, 'deepseek-harness', 'default-workspace'), 'junction')
  }
}

/** Processes started by `pid` (and theirs), still alive. */
function descendants(pid, since) {
  try {
    if (process.platform === 'win32') {
      const script = `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '1970-01-01T00:00:00Z' }) $($_.Name)" }`
      const rows = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean).map((line) => {
        const [id, parent, created, ...rest] = line.split(' ')
        return { pid: Number(id), parent: Number(parent), created: Date.parse(created), name: rest.join(' ') }
      })
      const out = []
      const walk = (parent) => {
        for (const row of rows) {
          if (row.parent === parent && row.created >= since - 1000 && !out.some(item => item.pid === row.pid)) {
            out.push(row)
            walk(row.pid)
          }
        }
      }
      walk(pid)
      return out
    }
    return execFileSync('ps', ['-o', 'pid=,comm=', '-g', String(pid)], { encoding: 'utf8' }).split('\n').filter(Boolean)
      .map(line => line.trim().split(/\s+/)).map(([id, ...rest]) => ({ pid: Number(id), name: rest.join(' ') })).filter(row => row.pid !== pid)
  } catch {
    return []
  }
}

const killTree = (pid) => {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' })
    else process.kill(-pid, 'SIGKILL')
  } catch { /* already gone */ }
}

/** One host process running one phase of a scenario. */
async function runHost({ name, run, phase, index, timeout, after }) {
  if (after !== undefined) {
    const signal = join(run, `signal-${after}`)
    const until = Date.now() + timeout * 1000
    while (!existsSync(signal) && Date.now() < until) await new Promise(done => setTimeout(done, 200))
    if (!existsSync(signal)) return { problems: [`host ${index} phase ${phase}: signal ${after} never came, so the host did not start`], cleaned: 0 }
  }
  const port = await freePort()
  const log = join(run, `host-${index}-${phase}.log`)
  const started = Date.now()
  const env = {
    ...process.env,
    DSH_HOME: join(run, 'home'),
    DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: 'fake-key',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
    LIVE_PORT: String(port),
    LIVE_RUN: run,
    LIVE_PHASE: String(phase),
    LIVE_HOST_INDEX: String(index),
    LIVE_SCENARIO: join(scenariosDir, `${name}.mjs`),
  }
  const child = spawn(found.node, [found.bin, '--profile', 'web', '--no-open', '--port', '0'], { cwd: join(run, 'ws'), env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; killTree(child.pid) }, timeout * 1000)
  const code = await new Promise(done => child.on('close', (exit, signal) => done(exit ?? signal)))
  clearTimeout(timer)
  writeFileSync(log, output)
  const left = descendants(child.pid, started)
  for (const row of left) killTree(row.pid)
  // A killed process takes a moment to go (a browser's helpers several seconds): look again for up to 10 s before
  // calling what is left a leftover.
  let still = left.length > 0 ? descendants(child.pid, started) : []
  for (const until = Date.now() + 10_000; still.length > 0 && Date.now() < until;) {
    for (const row of still) killTree(row.pid)
    await new Promise(done => setTimeout(done, 500))
    still = descendants(child.pid, started)
  }
  const resultFile = join(run, `result-${index}-${phase}.json`)
  const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : undefined
  const problems = []
  if (timedOut) problems.push(`host ${index} phase ${phase}: timed out after ${timeout}s`)
  else if (result === undefined) problems.push(`host ${index} phase ${phase}: the host exited (code ${code}) before the scenario ended`)
  else if (code !== 0) problems.push(`host ${index} phase ${phase}: the host exited with code ${code}`)
  if (result?.threw) problems.push(`host ${index} phase ${phase}: the scenario threw: ${result.threw.split('\n')[0]}`)
  for (const failure of result?.failures ?? []) problems.push(`host ${index} phase ${phase}: ${failure}`)
  if (still.length > 0) problems.push(`host ${index} phase ${phase}: processes left running: ${still.map(row => `${row.pid} ${row.name}`).join(', ')}`)
  return { problems, cleaned: left.length }
}

async function runScenario(name) {
  const scenario = await import(pathToFileURL(join(scenariosDir, `${name}.mjs`)).href)
  const phases = scenario.phases?.length ?? 1
  const hosts = scenario.hosts ?? 1
  const timeout = scenario.timeout ?? 120
  const run = mkdtempSync(join(tmpdir(), `relay-live-${name}-`))
  const started = Date.now()
  setup(run, scenario.config ?? {}, { workspaceAsDefault: scenario.workspaceAsDefault === true })
  const problems = []
  let cleaned = 0
  for (let phase = 1; phase <= phases && problems.length === 0; phase += 1) {
    const results = await Promise.all(Array.from({ length: hosts }, (_, at) => runHost({ name, run, phase, index: at + 1, timeout, after: scenario.startAfter?.[at + 1] })))
    for (const result of results) {
      problems.push(...result.problems)
      cleaned += result.cleaned
    }
  }
  const seconds = Math.round((Date.now() - started) / 1000)
  if (problems.length === 0) {
    console.log(`PASS ${name} (${seconds}s${cleaned > 0 ? `, ${cleaned} leftover process(es) stopped` : ''})`)
    if (!process.env.LIVE_KEEP) rmSync(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    else console.log(`     kept ${run}`)
    return true
  }
  console.log(`FAIL ${name} (${seconds}s)`)
  for (const problem of problems) console.log(`     ${problem}`)
  const live = join(run, 'live.log')
  if (existsSync(live)) console.log(`--- ${name}: live.log\n${readFileSync(live, 'utf8').split('\n').map(line => line.slice(0, 600)).join('\n')}`)
  for (const file of readdirSync(run).filter(item => /^host-.*\.log$/.test(item))) {
    const tail = readFileSync(join(run, file), 'utf8').split('\n').slice(-15).map(line => line.slice(0, 400)).join('\n')
    console.log(`--- ${name}: ${file} (last lines)\n${tail}`)
  }
  // What the plugin recorded: a CI run keeps nothing else of the chains.
  for (const file of readdirSync(run, { recursive: true }).filter(item => /[\\/]\.relay[\\/]chain-[^\\/]+[\\/]audit\.jsonl$/.test(item))) {
    const tail = readFileSync(join(run, file), 'utf8').trimEnd().split('\n').slice(-25).map(line => line.slice(0, 400)).join('\n')
    console.log(`--- ${name}: ${file} (last records)\n${tail}`)
  }
  console.log(`--- ${name}: run directory kept at ${run}`)
  // Again at the end: a caller that keeps only the tail of the output (a relay verify) still sees what failed.
  console.log(`--- ${name}: failed\n${problems.map(problem => `     ${problem}`).join('\n')}`)
  return false
}

let failed = 0
for (const name of names) {
  if (!(await runScenario(name))) failed += 1
}
console.log(`\nlive: ${names.length - failed}/${names.length} scenarios passed (host ${basename(found.host)})`)
process.exit(failed > 0 ? 1 : 0)
