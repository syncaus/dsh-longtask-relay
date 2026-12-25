// A real git workspace with a real engine over it, for the verify, fingerprint and finish cases (v01..v05). The fake
// host parts are the few services the engine reads; the plugin's own code runs as shipped. Import this module first:
// it points DSH_HOME at a throwaway directory before the plugin is loaded.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from '../tmp.mjs'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-verify-home-'))
const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { ChainStore, ChainIndex, ChainTrashIndex } = await lib('chain-store.js')
const { resolveConfig } = await lib('config.js')
const { RelayEngine } = await lib('engine.js')
const { ChainFingerprints } = await lib('fingerprints.js')
const { SealStore } = await lib('seals.js')
const { registerTools } = await lib('tools.js')
const { RelayRemote } = await lib('remote.js')
// A plan a test did not launch itself stays unlaunched.
RelayEngine.prototype.maybeAutoLaunch = async () => false

export const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
export const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
export const tmp = prefix => mkdtempSync(join(tmpdir(), prefix))

/** A node command that exits 1 when `file` (relative to where it runs) says `bad`, else 0. */
export const checkFile = file => `node -e "process.exit(require('fs').readFileSync('${file}','utf8').includes('bad')?1:0)"`

/**
 * @param {object} [options]
 * @param {Record<string,string>} [options.files] - committed before the chain starts (.gitignore defaults to `.relay/`).
 * @param {object} [options.document] - features.json fields (features, verifyFull, remoteGate, ...).
 * @param {object} [options.config] - plugin settings over the shipped defaults (review off: these cases are about runs).
 * @param {string} [options.subdir] - the workspace is this folder of the repository (one package of a monorepo).
 * @param {(cwd: string) => void} [options.before] - run on the repository before the first commit (a submodule, say).
 */
export function gitWorld({ files = {}, document = {}, config: overrides = {}, subdir = '', before } = {}) {
  const root = tmp('relay-ws-')
  git(root, 'init', '-q', '-b', 'main')
  // The plugin's own merges take the repository's identity; a CI machine has no global one.
  git(root, 'config', 'user.name', 't')
  git(root, 'config', 'user.email', 't@t')
  git(root, 'config', 'core.autocrlf', 'false')
  for (const [path, text] of Object.entries(files)) write(root, path, text)
  write(root, '.gitignore', files['.gitignore'] ?? '.relay/\n')
  before?.(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  const cwd = subdir === '' ? root : join(root, subdir)
  const config = resolveConfig({ cooldownMs: 0, independentReview: false, featureReview: false, requireAcceptance: false, ...overrides })
  const local = ChainStore.forCwd(cwd)
  const chain = local.create({ objective: 'engine objective', cwd, maxHandoffs: 4 })
  const calls = []
  const make = id => ({
    id,
    session: { id, header: { cwd }, events: [] },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) { calls.push({ kind: 'followup', id, text: message.content[0].text }) },
    inject(message) { calls.push({ kind: 'inject', id, text: message.content[0].text }) },
    steer(message) { calls.push({ kind: 'steer', id, text: message.content[0].text }) },
  })
  const head = make('session-old')
  const next = make('session-new')
  const services = {
    tokenMeter: { contextPressure: () => ({ pressureTokens: 200, contextWindow: 1000 }), measure: () => ({ totalTokens: 200 }) },
    sessionProjections: { getProjections: () => ({ values: {} }) },
    agents: { get: id => (id === 'session-new' ? next : id === 'session-old' ? head : undefined) },
    sessions: { flush: async () => true },
    sessionController: {
      async create(request) { calls.push({ kind: 'create', cwd: request.cwd }); return { sessionId: 'session-new' } },
      async prompt(request) { calls.push({ kind: 'prompt', sessionId: request.sessionId, text: request.content[0].text }); return { accepted: true } },
    },
  }
  const warns = []
  const ctx = { logger: { warn: message => warns.push(String(message)) }, get: name => services[name] }
  const home = tmp('relay-host-')
  const engine = new RelayEngine(ctx, config, {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals: new SealStore(home),
  })
  engine.attach(local)
  local.writeFeatures(chain.chainId, { version: 1, objective: 'engine objective', features: [], ...document })
  local.update(chain.chainId, (record) => {
    record.sessions.push({ sessionId: 'session-old', role: 'initializer', index: 0, joinedAt: new Date().toISOString() })
    record.currentSessionId = 'session-old'
    record.status = 'active'
  })
  local.writeHandoff(chain.chainId, '# HANDOFF\n\n<!-- relay:state -->\n- step: start\n<!-- /relay:state -->\n')
  engine.members.set('session-old', { chainId: chain.chainId, truthDir: local.truthDir })
  engine.remember(local.readChain(chain.chainId), local)
  local.writeText(local.paths(chain.chainId).spec, '# SPEC\n\n- first\n')
  engine.checkpoint({ agent: head, note: 'list ready' })
  const registered = new Map()
  registerTools({ tools: { include: registry => { for (const definition of registry.getAll()) registered.set(definition.name, definition); return () => {} } } }, engine)
  const remote = new RelayRemote(engine)
  const ran = []
  const realRun = engine.runCommand
  engine.runCommand = (command, options) => { ran.push(command); return realRun.call(engine, command, options) }
  return {
    root, cwd, home, engine, local, chain, calls, warns, head, remote, config, ran, services,
    chainId: chain.chainId,
    call: (name, input, agent = head) => registered.get(name).execute(input, { agent }),
    feature: id => local.readFeatures(chain.chainId).features.find(entry => entry.id === id),
    status: () => local.readChain(chain.chainId).status,
    audit: (kind, limit = 400) => local.readAudit(chain.chainId, limit).filter(record => kind === undefined || record.kind === kind),
    approveAll: () => {
      const { commands } = engine.commandsOf(chain.chainId, local.readFeatures(chain.chainId))
      const pending = commands.filter(entry => entry.approved !== true).map(entry => entry.command)
      if (pending.length > 0) remote.approveCommands(chain.chainId, pending)
      return pending
    },
    commit: (message = 'work') => { git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', message) },
  }
}
