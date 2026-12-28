// Groups, batches and the check after a merge (u11..u15): a real engine over a real repository, its sessions records
// without a model. The host parts are the few services the engine reads. Import this module first: it points DSH_HOME at
// a throwaway directory before the plugin is loaded.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from '../tmp.mjs'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'relay-group-home-'))
const lib = name => import(new URL(`../../lib/${name}`, import.meta.url).href)
const { ChainStore, ChainIndex, ChainTrashIndex } = await lib('chain-store.js')
const { resolveConfig } = await lib('config.js')
const { RelayEngine } = await lib('engine.js')
const { ChainFingerprints } = await lib('fingerprints.js')
const { SealStore } = await lib('seals.js')
// A plan a test did not launch itself stays unlaunched.
RelayEngine.prototype.maybeAutoLaunch = async () => false

export const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
export const commit = (cwd, path, text) => { writeFileSync(join(cwd, path), text); git(cwd, 'add', path); git(cwd, 'commit', '-q', '-m', path) }

/** A repository with a file under a/ and one under b/, committed. */
export function repository() {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-group-ws-'))
  git(cwd, 'init', '-q', '-b', 'main')
  // The plugin's own merges take the repository's identity; a CI machine has no global one.
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@t'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) git(cwd, 'config', key, value)
  writeFileSync(join(cwd, '.gitignore'), '.relay/\nruns.log\n')
  for (const dir of ['a', 'b']) { mkdirSync(join(cwd, dir)); writeFileSync(join(cwd, dir, 'x.js'), `${dir}\n`) }
  git(cwd, 'add', '.gitignore', 'a/x.js', 'b/x.js')
  git(cwd, 'commit', '-q', '-m', 'base')
  return cwd
}

export const feature = (id, extra = {}) => ({ id, title: id, acceptance: [id], verify: 'node -e 0', passes: false, coverage: 'full', files: [], dependsOn: [], ...extra })
export const file = (path, extra = {}) => ({ files: [path], ...extra })
export const group = (title, ...features) => ({ title, features, isolation: 'worktree', reason: 'its own files' })
export const until = async (holds, ms = 15_000) => { for (let t = 0; !holds() && t < ms; t += 20) await new Promise(resolve => setTimeout(resolve, 20)); return holds() }

/** An engine over the indexes in `home`, as a plugin loaded there would have it, on a host of sessions that only listen. */
export function engineOn(home, { config = {} } = {}) {
  const warnings = []
  const records = new Map()
  const seen = ({ id, cwd }) => {
    const record = { cwd, status: 'running', outbox: [] }
    record.agent = {
      id,
      session: { id, header: { cwd }, events: [] },
      get status() { return record.status },
      get inbox() { return { nextTurn: record.outbox, nextStep: [] } },
      cancel() { record.status = 'idle' },
      followup() {}, steer() {}, inject() {},
    }
    records.set(id, record)
    return id
  }
  const controller = { create: async () => { throw new Error('no session can be opened here') }, prompt: async () => {} }
  const services = {
    agents: { get: id => records.get(id)?.agent },
    sessions: { flush: async () => true },
    sessionProjections: { getProjections: () => ({ values: {} }) },
    tokenMeter: { contextPressure: () => ({ pressureTokens: 0, contextWindow: 1000 }), measure: () => ({ totalTokens: 0 }) },
    sessionController: controller,
  }
  const settings = resolveConfig({ cooldownMs: 0, independentReview: false, featureReview: false, requireAcceptance: false, requireCommandApproval: false, requireStrongEvidence: false, ...config })
  const ctx = { logger: { warn: message => warnings.push(String(message)) }, get: name => services[name] }
  const engine = new RelayEngine(ctx, settings, {
    chainIndex: new ChainIndex(home), trashIndex: new ChainTrashIndex(home), fingerprints: new ChainFingerprints(home), seals: new SealStore(home),
  })
  return { host: { records, seen, controller, ctx }, engine, warnings, settings }
}

let heads = 0
/** A chain of a head over `features`, active, its list frozen. */
export function world({ features, mode = 'relay', config, cwd = repository(), frozen = true, root = {}, record = () => {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'relay-group-idx-'))
  const { host, engine, warnings, settings } = engineOn(home, { config })
  const headId = host.seen({ id: `head-${heads += 1}`, cwd })
  const agent = host.records.get(headId).agent
  const told = []
  const listen = (id = headId, into = told, on = host) => { on.records.get(id).agent.followup = (message) => { into.push(message.content[0].text) } }
  listen()
  const { chainId } = mode === 'cluster' ? engine.startCluster({ agent, objective: 'objective', cwd }) : engine.start({ agent, objective: 'objective', cwd })
  const store = ChainStore.forCwd(cwd)
  engine.attach(store)
  store.update(chainId, (chain) => { if (frozen) chain.status = 'active'; record(chain) })
  store.writeFeatures(chainId, { version: 1, objective: 'objective', ...root, features })
  const freeze = () => engine.fingerprints.set(chainId, store.readFeatures(chainId).features.map(entry => ({ id: entry.id, title: entry.title })))
  if (frozen) freeze()
  const idle = (id = headId) => { const session = host.records.get(id); session.outbox.length = 0; session.status = 'idle' }
  idle()
  return {
    home, cwd, host, engine, warnings, settings, chainId, store, agent, headId, told, listen, idle, freeze,
    chain: () => store.readChain(chainId),
    feature: id => store.readFeatures(chainId).features.find(entry => entry.id === id),
    audit: kind => engine.audit(chainId, 500).filter(entry => kind === undefined || entry.kind === kind),
    checkpoint: async (args = {}, by = agent) => {
      const passing = (args.features ?? []).filter(entry => entry.passes === true)
      const { verified } = passing.length === 0 ? {} : await engine.verifyFeatures({ agent: by, chainId, ids: passing.map(entry => entry.id), updates: args.features })
      return engine.checkpoint({ agent: by, chainId, ...args, ...(verified === undefined ? {} : { verified }) })
    },
  }
}

/** A cluster chain whose workers only listen: `sent` has what each was told, `state.open` may hold an opening back. */
export function cluster({ features, groups, cwd, config = {} }) {
  const w = world({ features, mode: 'cluster', frozen: false, config, ...(cwd === undefined ? {} : { cwd }) })
  const sent = []
  const state = { open: async () => {} }
  let next = 0
  const wire = (host) => {
    host.controller.create = async (request) => {
      await state.open(request)
      const id = `worker-${next += 1}`
      host.seen({ id, cwd: request.cwd })
      const hears = (message) => { sent.push({ to: id, text: message.content[0].text }) }
      Object.assign(host.records.get(id).agent, { followup: hears, steer: hears })
      return { sessionId: id }
    }
    host.controller.prompt = async ({ sessionId, content }) => { sent.push({ to: sessionId, text: content[0].text }) }
  }
  wire(w.host)
  w.engine.proposeCluster({ agent: w.agent, groups })
  return {
    ...w, sent, state, wire,
    results: () => w.chain().launchPlan.results,
    agentOf: id => w.host.records.get(id)?.agent,
    launch: () => w.engine.launchCluster({ chainId: w.chainId }),
    pass: (...ids) => w.store.patchFeatures(w.chainId, ids.map(id => ({ id, passes: true, evidence: 'x' }))),
  }
}
