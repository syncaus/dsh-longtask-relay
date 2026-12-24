// The live harness (test/live) in the parts that need no host: how it refuses to run, what it lists, what its scenarios
// export, that no machine's own paths are written into it, and the CI workflow that runs it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { here, repo, satisfies } from '../live/paths.mjs'
import { tmpdir } from '../tmp.mjs'

const run = (args, env = {}) => spawnSync(process.execPath, [join(here, 'run.mjs'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })
const scenarioNames = readdirSync(join(here, 'scenarios')).filter(name => name.endsWith('.mjs')).map(name => name.slice(0, -4))

test('without a host the runner says why and exits 75', () => {
  const empty = mkdtempSync(join(tmpdir(), 'relay-no-host-'))
  const result = run(['main-flow'], { DSH_LIVE_HOST: empty })
  assert.equal(result.status, 75, result.stdout + result.stderr)
  assert.match(result.stdout, /live scenarios cannot run: no DSH host at .*install\.mjs/)
})

test('an unknown scenario is refused before anything runs', () => {
  const result = run(['no-such-scenario'])
  assert.equal(result.status, 2)
  assert.match(result.stdout, /no scenario no-such-scenario/)
})

test('--list names every scenario with the review ids it covers', () => {
  const result = run(['--list'])
  assert.equal(result.status, 0, result.stderr)
  for (const name of scenarioNames) assert.match(result.stdout, new RegExp(`^${name}\\b`, 'm'))
  assert.match(result.stdout, /^main-flow$/m)
  assert.match(result.stdout, /^h01-host-exit {2}\[H01\]$/m)
})

test('every scenario exports what the runner reads', async () => {
  assert.ok(scenarioNames.length >= 2)
  for (const name of scenarioNames) {
    const scenario = await import(pathToFileURL(join(here, 'scenarios', `${name}.mjs`)).href)
    const phases = scenario.phases ?? [scenario.default]
    assert.ok(phases.length > 0 && phases.every(phase => typeof phase === 'function'), `${name}: default or phases`)
    if (scenario.hosts !== undefined) assert.ok(Number.isInteger(scenario.hosts) && scenario.hosts >= 1, `${name}: hosts`)
    if (scenario.timeout !== undefined) assert.ok(scenario.timeout > 0, `${name}: timeout`)
    for (const id of scenario.sources ?? []) assert.match(id, /^[HLMNPTX]\d{2}$/, `${name}: source ${id}`)
  }
})

test('the Node range check reads the host\'s engines the way npm does for ^ and >=', () => {
  const range = '^24.22.3 || >=26.13.1'
  assert.equal(satisfies('24.22.3', range), true)
  assert.equal(satisfies('24.30.0', range), true)
  assert.equal(satisfies('24.14.1', range), false)
  assert.equal(satisfies('25.0.0', range), false)
  assert.equal(satisfies('26.13.1', range), true)
  assert.equal(satisfies('27.0.0', range), true)
})

test('no machine\'s own paths are written into the harness or the workflows', () => {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === '.host' || name === 'node_modules') continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files.push(path)
    }
  }
  walk(here)
  walk(join(repo, '.github'))
  assert.ok(files.length > 5, `scanned ${files.length} files`)
  const local = /(?<![\w$])[A-Za-z]:[\\/](?!\/)|\/c\/Users\/|\/Users\/[a-z]|\/home\/[a-z]|AppData[\\/]/
  for (const file of files) {
    const hit = readFileSync(file, 'utf8').split('\n').find(line => local.test(line))
    assert.equal(hit, undefined, `${file}: ${hit}`)
  }
  assert.ok(local.test('const host = \'D:/dsh-live/host-rc4\''), 'the check itself catches a drive path')
})

test('the CI workflow runs npm test, the unit tests and every live scenario on Windows', () => {
  const file = join(repo, '.github', 'workflows', 'test.yml')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /runs-on: windows-latest/)
  assert.match(text, /run: node test\/live\/install\.mjs/)
  assert.match(text, /run: npm test/)
  assert.match(text, /run: node --test "test\/unit\/\*\.test\.mjs"/)
  assert.match(text, /run: node test\/live\/run\.mjs --all/)
  assert.match(text, /actionlint/)
})

const actionlint = process.env.ACTIONLINT || ['actionlint', 'actionlint.exe'].find((name) => {
  try { execFileSync(name, ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})
test('actionlint accepts the workflows', { skip: actionlint === undefined && 'actionlint is not installed (set ACTIONLINT; CI runs it in its own job)' }, () => {
  const result = spawnSync(actionlint, ['-no-color'], { cwd: repo, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('the docs say how to run the live scenarios on this machine', () => {
  const docs = ['README.md', join('docs', 'DETAIL.md')].map(name => join(repo, name)).filter(existsSync).map(path => readFileSync(path, 'utf8')).join('\n')
  assert.match(docs, /node test\/live\/install\.mjs/)
  assert.match(docs, /node test\/live\/run\.mjs/)
  assert.match(docs, /DSH_LIVE_HOST/)
})
