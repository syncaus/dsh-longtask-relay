/**
 * Render-level checks for the session tabs, the launch dock and the redesigned
 * panel. A minimal React stand-in enforces hook order across renders, drives
 * effects and lets tests click the rendered buttons.
 *
 * Run with: node test/hooks-render.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { waitingItems } from '../lib/inbox.js'
import { DEFAULT_CONFIG } from '../lib/config.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

function createFakeReact() {
  const stores = new Map()
  const storeFor = (component) => {
    let store = stores.get(component)
    if (store === undefined) {
      store = { cells: [], previousCount: -1, pending: false, cleanups: [] }
      stores.set(component, store)
    }
    return store
  }
  let store
  let cursor = 0
  let effectQueue = []
  const write = (ownStore, index, next) => {
    const cell = ownStore.cells[index]
    cell.value = typeof next === 'function' ? next(cell.value) : next
    ownStore.pending = true
  }
  function useState(initial) {
    const index = cursor++
    const ownStore = store
    if (ownStore.cells[index] === undefined) ownStore.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    return [ownStore.cells[index].value, (next) => write(ownStore, index, next)]
  }
  function useRef(initial) {
    const index = cursor++
    if (store.cells[index] === undefined) store.cells[index] = { value: { current: initial } }
    return store.cells[index].value
  }
  function useCallback(fn) { cursor++; return fn }
  function useEffect(fn, deps) {
    const index = cursor++
    const previous = store.cells[index]
    const nextDeps = Array.isArray(deps) ? deps : null
    const changed = previous === undefined || previous.deps === null || nextDeps === null || previous.deps.length !== nextDeps.length || previous.deps.some((value, position) => value !== nextDeps[position])
    store.cells[index] = { deps: nextDeps, fn }
    if (changed) effectQueue.push(fn)
  }
  const createElement = (type, props, ...children) => {
    const merged = { ...props }
    if (!('children' in merged) && children.length > 0) merged.children = children.length === 1 ? children[0] : children
    return { type, props: merged, children }
  }
  function render(component, props) {
    store = storeFor(component)
    cursor = 0
    effectQueue = []
    for (const cleanup of store.cleanups) cleanup()
    store.cleanups = []
    const tree = component(props)
    if (store.previousCount >= 0 && cursor !== store.previousCount) {
      throw new Error(`hook count changed between renders (${store.previousCount} → ${cursor})`)
    }
    store.previousCount = cursor
    for (const effect of effectQueue) {
      const cleanup = effect()
      if (typeof cleanup === 'function') store.cleanups.push(cleanup)
    }
    return tree
  }
  async function settle(component, props) {
    let tree = render(component, props)
    const target = storeFor(component)
    let idle = 0
    for (let round = 0; round < 20 && idle < 3; round += 1) {
      target.pending = false
      await new Promise(resolve => setImmediate(resolve))
      if (target.pending) {
        tree = render(component, props)
        idle = 0
      } else {
        idle += 1
      }
    }
    for (const cleanup of storeFor(component).cleanups) cleanup()
    storeFor(component).cleanups = []
    return tree
  }
  /** Render one child component during a read-only traversal, with its own hook store. */
  function renderChild(component, props) {
    const outer = { store, cursor, effectQueue }
    store = storeFor(component)
    cursor = 0
    effectQueue = []
    try {
      const tree = component(props)
      if (store.previousCount >= 0 && cursor !== store.previousCount) {
        throw new Error(`hook count changed between renders (${store.previousCount} → ${cursor})`)
      }
      store.previousCount = cursor
      for (const effect of effectQueue) {
        const cleanup = effect()
        if (typeof cleanup === 'function') store.cleanups.push(cleanup)
      }
      return tree
    } finally {
      store = outer.store
      cursor = outer.cursor
      effectQueue = outer.effectQueue
    }
  }
  return { createElement, useState, useRef, useCallback, useEffect, settle, renderChild }
}

let currentReact = null

function collectText(node, parts = []) {
  if (node === null || node === undefined || node === false) return parts
  if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return parts }
  if (Array.isArray(node)) { for (const child of node) collectText(child, parts); return parts }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      try { collectText(currentReact.renderChild(node.type, node.props), parts) } catch { /* child owns hooks */ }
    }
    for (const [key, value] of Object.entries(node.props ?? {})) {
      if (key === 'children') continue
      if (typeof value === 'string') parts.push(value)
    }
    collectText(node.children, parts)
  }
  return parts
}

function nodesOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) nodesOf(child, out); return out }
  if (typeof node === 'object') {
    out.push(node)
    if (typeof node.type === 'function') {
      try { nodesOf(currentReact.renderChild(node.type, node.props), out) } catch { /* child owns hooks */ }
    }
    nodesOf(node.children, out)
  }
  return out
}

const findButtons = (tree, text) => nodesOf(tree).filter(node => node.type === 'button' && collectText(node).some(part => part.includes(text)))
const hasClass = (node, cls) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)

function boot(options = {}) {
  const react = createFakeReact()
  currentReact = react
  const registrations = []
  const requests = []
  const calls = []
  const env = {
    chains: options.chains ?? {
      chains: [{
        chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', cwd: 'D:/demo',
        featuresTotal: 3, featuresDone: 2, handoffCount: 1, maxHandoffs: 32, coveragePartial: 1,
        blocker: null, sessions: 1, currentSessionId: 'session-1',
        commandsPending: 1, waitingOn: ['commands'],
        sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
      }],
    },
    deleted: options.deleted ?? { chains: [] },
    detail: options.detail ?? null,
    docs: options.docs ?? null,
    audit: options.audit ?? [],
    recall: options.recall ?? null,
  }

  const activeChainView = {
    chain: { chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null },
    head: { goal: null, planMode: options.headPlanMode === true, goalHeld: false, goalPausedByRelay: false },
    self: {
      sessionId: 'session-1', role: 'worker', running: false, pressureRatio: 0.1, compactions: 0, planMode: true,
      goal: { phase: 'blocked', activation: 'disarmed', roundsStarted: 16, maxGoalRounds: 16, blockedCode: 'round-limit', blockedMessage: 'round cap reached' },
    },
    parent: { sessionId: 'session-parent', running: false },
    children: [],
    assignedFeatures: [{ id: 'F001', title: 'first', passes: false, evidence: null, verify: 'node test', coverage: 'full', acceptedBy: null }],
  }
  const planningChain = {
    chainId: 'chain-plan', status: 'planning', title: 'cluster demo', objective: 'ship it in parallel',
    featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    currentSessionId: 'session-plan', mode: 'cluster', launchPending: true, sessions: 1, cwd: 'D:/demo',
  }
  const planningChainView = {
    chain: planningChain,
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: { sessionId: 'session-plan', role: 'initializer', running: true, pressureRatio: 0.1, compactions: 0, planMode: false, goal: null },
    parent: null, children: [], assignedFeatures: [],
  }
  const planningDetail = {
    chain: planningChain,
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    maxClusterSessions: 4,
    features: [
      { id: 'F001', title: 'first', passes: false, assignedSessionId: null, files: [], dependsOn: [] },
      { id: 'F002', title: 'second', passes: false, assignedSessionId: null, files: [], dependsOn: [] },
      { id: 'F003', title: 'third', passes: false, assignedSessionId: null, files: [], dependsOn: [] },
    ],
    sessions: [{ sessionId: 'session-plan', role: 'initializer', running: true, loaded: true, pressureRatio: 0.1, peakRatio: 0.1 }],
    handoff: null,
    launchPlan: {
      proposedAt: '2026-11-23T00:00:00.000Z', proposedBy: 'session-plan', note: 'two groups', conflicts: [],
      groups: [
        { id: 'G1', title: 'Go API', features: ['F001', 'F002'], isolation: 'shared', reason: 'same router' },
        { id: 'G2', title: 'Linux', features: ['F003'], isolation: 'shared', reason: 'separate files' },
      ],
    },
  }
  const defaultDetail = {
    chain: { ...(env.chains.chains ?? [])[0] },
    features: [
      { id: 'F001', title: 'first', passes: true, evidence: 'ran it', verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['works'], verification: { command: 'npm test', exitCode: 0, at: '2026-11-24T00:00:00.000Z', head: 'abcdef1234', output: 'ok' } },
      { id: 'F002', title: 'second', passes: false, evidence: null, verify: 'npm run check', coverage: 'full', acceptedBy: null, acceptance: ['works too'], attempts: { reviews: 1, verifies: 0, replans: 0 } },
      { id: 'F003', title: 'third', passes: true, evidence: 'ran it', verify: 'npm run third', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-01T00:00:00.000Z', coverageNote: 'not tested on windows', rest: 'deferred to issue 9' },
    ],
    commands: [{ command: 'npm run check', features: ['F002'], approved: false }],
    sessions: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
    truthDir: 'D:/demo/.relay/chain-1',
    handoff: null,
  }

  let failedOnce = false
  const configStore = {
    config: options.config ?? {},
    revision: options.configRevision ?? 'r1',
    editable: options.configEditable === true,
  }
  const maskSecrets = (config) => {
    const masked = { ...config }
    for (const key of ['notifyWebhook', 'notifyCommand', 'feishuAppSecret']) {
      if (typeof masked[key] === 'string' && masked[key] !== '') masked[key] = '(set)'
    }
    return masked
  }
  const context = {
    connection: {
      rpc: {
        call: (_route, endpoint, payload) => {
          calls.push(endpoint)
          requests.push({ endpoint, args: payload?.args })
          if (options.failSessionViewOnce && endpoint === 'relay/sessionView' && !failedOnce) { failedOnce = true; return Promise.reject(new Error('transport down')) }
          if (endpoint === 'relay/sessionView') return Promise.resolve({ ok: true, value: options.planning === true ? planningChainView : activeChainView })
          // H18: the host answers its inbox beside the chains, as lib/remote.js listChains does (lib/inbox.js waitingItems).
          if (endpoint === 'relay/listChains') return Promise.resolve({ ok: true, value: { ...env.chains, inbox: env.chains.inbox ?? waitingItems(env.chains.chains ?? [], { detail: chainId => ((env.chains.chains ?? []).find(item => item.chainId === chainId)?.status === 'planning' || options.planning === true ? planningDetail : env.detail ?? defaultDetail) }).map(item => ({ ...item, buttons: [] })) } })
          if (endpoint === 'relay/listDeleted') return Promise.resolve({ ok: true, value: env.deleted })
          if (endpoint === 'relay/chainDetail') {
            const chain = (env.chains.chains ?? []).find(item => item.chainId === payload?.args?.chainId)
            if (options.planning === true || (chain && chain.status === 'planning')) return Promise.resolve({ ok: true, value: planningDetail })
            return Promise.resolve({ ok: true, value: env.detail ?? defaultDetail })
          }
          if (endpoint === 'relay/previewCluster') return Promise.resolve({ ok: true, value: { issues: [], conflicts: [], waiting: [] } })
          if (endpoint === 'relay/chainAudit') {
            const all = typeof env.audit === 'function' ? env.audit() : env.audit
            const limit = Number.isInteger(payload?.args?.limit) ? payload.args.limit : 100
            return Promise.resolve({ ok: true, value: Array.isArray(all) ? all.slice(-limit) : [] })
          }
          if (endpoint === 'relay/chainDoc') {
            const name = payload?.args?.name
            if (env.docs !== null && env.docs !== undefined) return Promise.resolve({ ok: true, value: { name, text: env.docs[name] ?? '', truncated: false } })
            return Promise.resolve({ ok: true, value: { name, text: 'doc text', truncated: false } })
          }
          if (endpoint === 'relay/recall') {
            const value = typeof env.recall === 'function' ? env.recall(payload?.args?.query ?? '') : env.recall
            return Promise.resolve({ ok: true, value: value ?? { total: 0, returned: 0, truncated: false, matches: [] } })
          }
          if (endpoint === 'relay/checkUpdate') return Promise.resolve({ ok: true, value: options.update ?? { available: false, currentVersion: '1.14.0' } })
          if (endpoint === 'relay/setStandingRulings') return Promise.resolve({ ok: true, value: { chainId: payload?.args?.chainId, standingRulings: { text: payload?.args?.text, by: 'human', at: '2026-12-23T00:00:00.000Z' } } })
          if (endpoint === 'relay/getConfig') return Promise.resolve({ ok: true, value: { config: maskSecrets(configStore.config), revision: configStore.revision, editable: configStore.editable } })
          if (endpoint === 'relay/saveConfig') {
            const sent = payload?.args?.config ?? {}
            configStore.config = sent
            configStore.revision = 'r2'
            return Promise.resolve({ ok: true, value: { config: maskSecrets(sent), revision: 'r2' } })
          }
          return Promise.resolve({ ok: true, value: { chainId: 'chain-1', status: 'active', results: [] } })
        },
      },
    },
    slots: {
      inject: (_owner, factory) => factory(),
      register: (registration, component) => { registrations.push({ options: registration, component }); return () => undefined },
    },
    locale: { register: () => undefined, bind: () => (key) => key },
    layout: { selectPanel: () => undefined, selectPanelKey: () => undefined },
    uiWorkspace: { openSession: sessionId => { env.opened = sessionId } },
    remote: undefined,
    get: () => undefined,
    effect: (fn) => { fn() },
    inject: (_deps, callback) => { callback(context) },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { const plugin = factory(name => { if (name === 'react') return react; throw new Error(`unexpected require(${name})`) }); plugin.apply(context) } }, confirm: () => false },
    console, setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout, navigator: { clipboard: { writeText: () => Promise.resolve() } },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return { registrations, requests, calls, react, env, configStore }
}

/* ───────── session tabs and the launch dock (unchanged surfaces) ───────── */
{
  const { registrations, react } = boot()
  const tabs = registrations.filter(entry => entry.options.name === 'conversation.view')
  assert.equal(tabs.length, 2, 'expected two session tabs')
  for (const tab of tabs) {
    await assert.doesNotReject(() => react.settle(tab.component, { sessionId: 'session-1' }), `the "${tab.options.id}" tab must keep its hook order`)
  }
  const tasks = registrations.find(entry => entry.options.id === 'relay-tasks')
  const tasksText = collectText(await react.settle(tasks.component, { sessionId: 'session-1' }))
  assert.ok(tasksText.includes('planModeChip'), 'the tasks tab must show the plan mode chip')
}
{
  const planning = boot({ planning: true })
  const dock = planning.registrations.find(entry => entry.options.id === 'relay-launch')
  const tree = await planning.react.settle(dock.component, { sessionId: 'session-plan' })
  const text = collectText(tree)
  assert.ok(text.includes('launchDockTitle'), 'the planning head must see the launch dock')
  const startButton = nodesOf(tree).find(node => node.type === 'button' && collectText(node).some(part => part.includes('launchGo')))
  assert.ok(startButton, 'the dock must offer the start action')
  startButton.props.onClick()
  let armed = await planning.react.settle(dock.component, { sessionId: 'session-plan' })
  const confirmButton = nodesOf(armed).find(node => node.type === 'button' && collectText(node).some(part => part.includes('launchConfirm')))
  assert.ok(confirmButton, 'the first click must arm a confirmation')
  confirmButton.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(planning.calls.includes('relay/launchCluster'), 'confirming the dock must launch the plan')
}

/* ───────── new panel: inbox cards and actions ───────── */
{
  const app = boot()
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpInbox'), 'the panel opens on the inbox')
  assert.ok(text.includes('rpCommandsQuestion'), 'a pending command renders a plain-language question card')
  assert.ok(text.includes('npm run check'), 'the card lists the actual command')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-rail')), 'the left rail renders')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-fp-grid')), `the overview progress grid is not on the inbox view (text starts: ${JSON.stringify(text.slice(0, 12))})`)
  const approve = findButtons(tree, 'rpApproveN')[0]
  assert.ok(approve, 'the inbox card offers one-click approval')
  approve.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  tree = await app.react.settle(panel.component, {})
  const approveCall = app.requests.find(request => request.endpoint === 'relay/approveCommands')
  assert.ok(approveCall, 'approving commands must reach the Host')
  assert.deepEqual(Array.from(approveCall.args.commands), ['npm run check'])
  assert.equal(approveCall.args.chainId, 'chain-1')
}

/* ───────── review of 1.15.0 (M27, V03b): the approval card names the files each approval seals ───────── */
{
  const detail = {
    chain: { chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', cwd: 'D:/demo', featuresTotal: 2, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1, currentSessionId: 'session-1', commandsPending: 2, waitingOn: ['commands'] },
    features: [{ id: 'F001', title: 'first', passes: false, verify: 'node scripts/check.mjs', coverage: 'full', acceptance: ['works'] }, { id: 'F002', title: 'second', passes: false, verify: 'grep -q x y', coverage: 'full', acceptance: ['works'] }],
    commands: [
      { command: 'node scripts/check.mjs', features: ['F001'], approved: false, sealedFiles: ['scripts/check.mjs', 'scripts/other.mjs'] },
      { command: 'grep -q x y', features: ['F002'], approved: false, sealedFiles: [] },
    ],
    sessions: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
    truthDir: 'D:/demo/.relay/chain-1',
    handoff: null,
  }
  const app = boot({ detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  const tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpCommandsQuestion'), 'the inbox shows the commands card')
  const sealed = text.filter(part => typeof part === 'string' && part.startsWith('commandSealed'))
  assert.ok(sealed.some(part => part.includes('scripts/check.mjs') && part.includes('scripts/other.mjs')), `the card names the sealed files of each command (saw ${JSON.stringify(sealed)})`)
  assert.ok(sealed.some(part => part.includes('commandSealedNone')), 'a command that seals nothing says so')
}

/* ───────── claude-longtask-relay #126, #127: the line of delegations, the check after a merge, a feature put off ───────── */
{
  const chain = {
    chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', cwd: 'D:/demo', mode: 'cluster', featuresTotal: 4, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1, currentSessionId: 'session-1',
    delegationQueue: [
      { id: 'q1', position: 1, features: ['F002'], group: 'G1', batch: true, wait: { kind: 'worker', ids: [], group: 'G1' } },
      { id: 'q2', position: 2, features: ['F003'], group: null, wait: { kind: 'dependencies', ids: ['F002'] } },
    ],
    mergeCheck: { groups: ['G2'], done: 1, total: 3, command: 'npm test', waiting: null },
    holds: [{ id: 'F004', until: { group: 'G1' }, why: 'its table' }],
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
  }
  const detail = {
    chain, commands: [], sessions: chain.sessionsDetail, truthDir: 'D:/demo/.relay/chain-1', handoff: null,
    features: ['F001', 'F002', 'F003', 'F004'].map(id => ({ id, title: id, passes: false, verify: 'npm test', coverage: 'full', acceptance: ['works'] })),
  }
  const app = boot({ detail, chains: { chains: [chain] } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree).join(' ')
  for (const key of ['queueTitle', 'queueWaitBatch', 'queueWaitDependencies', 'mergeCheckRunning']) assert.ok(text.includes(key), `the overview shows ${key}`)
  assert.ok(text.includes('1/3'), 'how far the check is')
  assert.equal(findButtons(tree, 'queueFirst').length, 1, 'only one not in front moves to the front')
  findButtons(tree, 'queueFirst')[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const moved = app.requests.find(request => request.endpoint === 'relay/changeQueue')
  assert.deepEqual([moved?.args.chainId, moved?.args.id], ['chain-1', 'q2'], JSON.stringify(moved))
  findButtons(tree, 'rpFeatures')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(collectText(tree).join(' ').includes('holdGroup'), 'the feature put off says what it waits for')
}

/* ───────── new panel: feature progress grid, features tab, drawer ───────── */
{
  const app = boot()
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  const chainButton = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
  assert.ok(chainButton, 'the rail lists the chain')
  chainButton.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpProgressTitle'), 'the overview shows the feature progress section')
  const cells = nodesOf(tree).filter(node => hasClass(node, 'rp-fp-cell'))
  assert.equal(cells.length, 3, 'one progress cell per feature')
  assert.ok(cells[0].props.className.includes('rp-fp-pass'), 'a full pass is a green cell')
  assert.ok(cells[1].props.className.includes('rp-fp-attn'), 'a feature sent back by review is marked for attention')
  assert.ok(cells[2].props.className.includes('rp-fp-partial'), 'a human-accepted partial feature is the accepted-partial state')
  assert.ok(text.includes('rpFpPass') && text.includes('rpFpPartial') && text.includes('rpFpAttn'), 'the legend names each state')
  // the feature tab renders rows and keeps the same data
  const featureTab = findButtons(tree, 'rpFeatures')[0]
  featureTab.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const rows = nodesOf(tree).filter(node => hasClass(node, 'rp-frow'))
  assert.equal(rows.length, 3, 'the features tab lists every feature')
  // typing in the search filters rows
  const input = nodesOf(tree).find(node => node.type === 'input' && node.props?.placeholder === 'rpSearchFeatures')
  assert.ok(input, 'the features tab has a search box')
  input.props.onChange({ target: { value: 'second' } })
  tree = await app.react.settle(panel.component, {})
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-frow')).length, 1, 'search narrows the feature rows')
  // click the remaining row to open the drawer
  const row = nodesOf(tree).find(node => hasClass(node, 'rp-frow'))
  row.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const drawerText = collectText(tree)
  assert.ok(drawerText.includes('rpAcceptanceItems') && drawerText.includes('rpVerifyWay') && drawerText.includes('rpCoverageScope'), 'the drawer shows acceptance items, verification and coverage')
  assert.ok(drawerText.includes('rpLastRun'), 'the drawer shows the plugin run section')
}

/* ───────── new panel: partial coverage inbox card sends only pending ids ───────── */
{
  const features = [
    { id: 'F001', title: 'review accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'review', acceptedAt: '2026-12-21T10:29:26.000Z' },
    { id: 'F002', title: 'human accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-21T10:00:00.000Z' },
    { id: 'F003', title: 'unstamped human', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: null },
    { id: 'F004', title: 'pending', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: null, acceptedAt: null },
  ]
  const app = boot({ detail: { chain: {}, features, commands: [], sessions: [], handoff: null } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpCoverageQuestion'), 'pending partial coverage gets its own inbox card')
  assert.ok(text.includes('F003') && text.includes('F004'), 'unstamped and pending features are listed')
  const acceptAll = findButtons(tree, 'rpAcceptN')[0]
  assert.ok(acceptAll, 'the coverage card offers batch acceptance')
  acceptAll.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await app.react.settle(panel.component, {})
  const batch = app.requests.find(request => request.endpoint === 'relay/acceptCoverageMany')
  assert.ok(batch, 'accepting coverage must reach the Host')
  assert.deepEqual(Array.from(batch.args.featureIds), ['F003', 'F004'], 'only features the Host still has to accept are sent')
}

/* ───────── new panel: acceptance tab, gates, confirmation modal ───────── */
{
  const awaiting = {
    chains: [{
      chainId: 'chain-1', status: 'awaiting_acceptance', title: 'demo', objective: 'ship it', cwd: 'D:/demo',
      featuresTotal: 2, featuresDone: 2, handoffCount: 2, maxHandoffs: 32, coveragePartial: 1, blocker: null, sessions: 1, currentSessionId: 'session-1',
      review: { round: 2, outcome: 'passed', summary: 'as designed', counts: { match: 2, mismatch: 0, missing: 0, uncovered: 0 }, submittedAt: '2026-12-23T00:00:00.000Z' },
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
    }],
  }
  const detail = {
    chain: awaiting.chains[0],
    features: [
      { id: 'F001', title: 'first', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['ok'] },
      { id: 'F002', title: 'second', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-01T00:00:00.000Z', coverageNote: 'windows untested', rest: 'later chain' },
    ],
    commands: [], sessions: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
    handoff: null, problems: [], defects: [],
  }
  const app = boot({ chains: awaiting, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  assert.ok(collectText(tree).includes('rpAcceptQuestion'), 'an awaiting chain shows the acceptance card in the inbox')
  const open = findButtons(tree, 'rpOpenAcceptance')[0]
  assert.ok(open, 'the card links to the acceptance tab')
  open.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  for (const key of ['rpGateDone', 'rpGateReview', 'rpGateFinal', 'rpHumanConfirm', 'rpNeedKnow', 'rpVerifySettings', 'acceptChain', 'rpRejectButton']) {
    assert.ok(text.includes(key), `the acceptance tab must show ${key}`)
  }
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-problems-card')), 'the acceptance page renders the redesigned report-problem / defect card')
  const confirm = findButtons(tree, 'acceptChain')[0]
  assert.ok(confirm, 'human confirmation offers accept')
  confirm.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const modalText = collectText(tree)
  assert.ok(modalText.includes('rpAcceptModalWarn'), 'accepting opens a confirmation layer that explains the consequences')
  const modal = nodesOf(tree).find(node => hasClass(node, 'rp-modal'))
  assert.ok(modal, 'the confirmation layer renders')
  const finalConfirm = nodesOf(modal).find(node => node.type === 'button' && collectText(node).some(part => part.includes('acceptChain')))
  assert.ok(finalConfirm, 'the modal has its own confirm button')
  finalConfirm.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await app.react.settle(panel.component, {})
  const acceptCall = app.requests.find(request => request.endpoint === 'relay/acceptChain')
  assert.ok(acceptCall, 'confirming must reach the Host')
  assert.equal(acceptCall.args.seen, '2026-12-23T00:00:00.000Z', 'acceptance carries the review snapshot seen by the human')
  assert.ok(app.calls.includes('relay/acceptChain'))
}

/* ───────── new panel: chain controls, menu, recycle bin, settings ───────── */
{
  const paused = {
    chains: [{
      chainId: 'chain-1', status: 'paused', pausedBy: 'human', title: 'demo', objective: 'ship it', cwd: 'D:/demo',
      featuresTotal: 3, featuresDone: 2, handoffCount: 1, maxHandoffs: 32, coveragePartial: 1, blocker: null, sessions: 1, currentSessionId: 'session-1',
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
    }],
  }
  const app = boot({ chains: paused })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpOverview') && text.includes('rpFeatures') && text.includes('rpAcceptance') && text.includes('rpRecords'), 'the chain workspace has four tabs')
  const resume = findButtons(tree, 'resume')[0]
  assert.ok(resume, 'a paused chain offers resume')
  resume.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await app.react.settle(panel.component, {})
  const pauseCall = app.requests.find(request => request.endpoint === 'relay/setPaused')
  assert.ok(pauseCall && pauseCall.args.paused === false, 'resume calls setPaused(false)')

  // menu items follow the chain state: a paused chain can be deleted
  const menu = nodesOf(tree).find(node => String(node.props?.className ?? '').includes('rp-ws-menu'))
  assert.ok(menu, 'the chain header has an overflow menu')
  const deleteButton = nodesOf(menu).find(node => node.type === 'button' && collectText(node).some(part => part.includes('rpDeleteChain')))
  assert.ok(deleteButton, 'a paused chain can be deleted from the menu')
  assert.ok(!nodesOf(menu).some(node => node.type === 'button' && collectText(node).some(part => part.includes('rpHandoffNow'))), 'a paused chain is not offered an immediate handoff')

  // recycle bin restores and purges
  const trashApp = boot({ deleted: { chains: [{ chainId: 'chain-gone', title: 'gone task', status: 'paused', deletedAt: '2026-12-20T00:00:00.000Z', featuresDone: 1, featuresTotal: 3 }] } })
  const trashPanel = trashApp.registrations.find(entry => entry.options.name === 'main')
  let trashTree = await trashApp.react.settle(trashPanel.component, {})
  findButtons(trashTree, 'rpTrash')[0].props.onClick()
  trashTree = await trashApp.react.settle(trashPanel.component, {})
  assert.ok(collectText(trashTree).includes('gone task'), 'the recycle bin lists deleted chains')
  const restore = findButtons(trashTree, 'restore')[0]
  assert.ok(restore, 'a deleted chain can be restored')
  restore.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await trashApp.react.settle(trashPanel.component, {})
  assert.ok(trashApp.calls.includes('relay/restoreChain'), 'restore reaches the Host')

  // settings hosts the configuration editor in the new grouped layout
  let settingsTree = await app.react.settle(panel.component, {})
  findButtons(settingsTree, 'rpSettings')[0].props.onClick()
  settingsTree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(settingsTree).some(node => typeof node.type === 'function' && node.type.name === 'RpSettingsForm'), 'the settings page embeds the redesigned configuration editor')
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
  settingsTree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(settingsTree).filter(node => hasClass(node, 'rp-sg')).length > 0, 'the settings editor renders grouped settings cards')
}

const flush = async (rounds = 5) => { for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve)) }
const openRecordsTab = async (app, panel) => {
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpRecords')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  return tree
}

/* ───────── new panel: records pages are separate, rendered markdown, search and rulings ───────── */
{
  const docs = {
    progress: '# 当前进度\n\n- 完成了 **登录** 修复\n- 下一步：`实现导出`\n\n> 注意回归\n\n```\nconst a = 1\n```\n',
    handoff: '## 交接说明\n\n1. 继续做导出\n2. 然后验收\n',
    history: '## 交接历史\n\n- 第一棒交接\n',
    plan: '## 计划\n\n计划内容',
    decisions: '### 决定\n\n- 决定内容',
    traps: '## 踩坑\n\n- 坑内容',
  }
  const recall = (query) => (query.includes('导出')
    ? { total: 2, returned: 2, truncated: false, matches: [{ file: 'PLAN.md', line: 3, text: '计划里提到导出' }, { file: 'audit.jsonl', line: null, text: '审计里提到导出' }] }
    : { total: 0, returned: 0, truncated: false, matches: [] })
  const app = boot({ docs, recall })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await openRecordsTab(app, panel)
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  let text = collectText(tree).join('')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-rec-group')).length, 4, 'the records directory has four groups')
  assert.equal(nodesOf(tree).filter(node => node.type === 'button' && hasClass(node, 'rp-rec-item')).length, 9, 'the records directory has one item per category page')
  for (const key of ['rpRecGroupProgress', 'rpRecGroupPlan', 'rpRecGroupAudit', 'rpRecGroupSessions', 'rpRecProgress', 'rpRecHandoff', 'rpRecHistory', 'rpRecPlan', 'rpRecDecisions', 'rpRecTraps', 'rpRecRulings', 'rpRecAudit', 'rpRecSessions']) {
    assert.ok(text.includes(key), `records directory shows ${key}`)
  }
  assert.ok(findButtons(tree, 'rpRecProgress')[0].props.className.includes('rp-active'), 'records opens on the progress page')
  assert.ok(app.requests.some(request => request.endpoint === 'relay/chainDoc' && request.args?.name === 'progress'), 'the progress page loads PROGRESS.md from chainDoc')
  assert.ok(text.includes('当前进度') && text.includes('完成') && text.includes('登录') && text.includes('实现导出') && text.includes('const a = 1'), 'progress markdown content is rendered')
  const tagNames = nodesOf(tree).map(node => node.type)
  for (const tag of ['h1', 'strong', 'code', 'blockquote', 'pre', 'ul', 'li']) assert.ok(tagNames.includes(tag), `the markdown reader renders <${tag}>`)
  assert.ok(text.includes('D:/demo/.relay/chain-1') && findButtons(tree, 'rpCopyPath').length > 0, 'the truth-source directory is shown with a copy control')

  findButtons(tree, 'rpRecHandoff')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  assert.ok(findButtons(tree, 'rpRecHandoff')[0].props.className.includes('rp-active'), 'handoff is its own active page')
  assert.ok(app.requests.some(request => request.endpoint === 'relay/chainDoc' && request.args?.name === 'handoff'), 'the handoff page loads HANDOFF.md')
  assert.ok(text.includes('交接说明') && text.includes('继续做导出') && text.includes('然后验收'), 'handoff markdown content is rendered')
  assert.ok(nodesOf(tree).some(node => node.type === 'ol'), 'ordered markdown lists render as <ol>')
  assert.ok(!text.includes('当前进度'), 'the previous category page is not left mounted underneath')

  for (const [entry, name, needle] of [['rpRecHistory', 'history', '第一棒交接'], ['rpRecPlan', 'plan', '计划内容'], ['rpRecDecisions', 'decisions', '决定内容'], ['rpRecTraps', 'traps', '坑内容']]) {
    findButtons(tree, entry)[0].props.onClick()
    tree = await app.react.settle(panel.component, {})
    collectText(tree)
    await flush()
    tree = await app.react.settle(panel.component, {})
    text = collectText(tree).join('')
    assert.ok(findButtons(tree, entry)[0].props.className.includes('rp-active'), `${entry} is its own active page`)
    assert.ok(app.requests.some(request => request.endpoint === 'relay/chainDoc' && request.args?.name === name), `${entry} loads ${name} from chainDoc`)
    assert.ok(text.includes(needle), `${entry} renders its own document content`)
  }

  findButtons(tree, 'rpRecRulings')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  assert.ok(findButtons(tree, 'rpRecRulings')[0].props.className.includes('rp-active'), 'standing rulings is its own active page')
  assert.ok(text.includes('rpRecRulingsNote') && text.includes('rpRecRulingsNone'), 'standing rulings shows its note and empty state')
  const textarea = nodesOf(tree).find(node => node.type === 'textarea')
  assert.ok(textarea, 'standing rulings has an editable textarea')
  textarea.props.onChange({ target: { value: '测试全绿可直接推 main' } })
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  const rulingsForm = nodesOf(tree).find(node => node.type === 'form' && node.props?.className === 'rp-rulings-form')
  assert.ok(rulingsForm, 'standing rulings has a save form')
  rulingsForm.props.onSubmit({ preventDefault: () => undefined })
  await flush(8)
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  const save = app.requests.find(request => request.endpoint === 'relay/setStandingRulings')
  assert.ok(save, 'saving standing rulings reaches the Host')
  assert.equal(save.args.text, '测试全绿可直接推 main')
  assert.equal(save.args.seen, 'null', 'saving sends the seen snapshot for optimistic concurrency')
  assert.ok(text.includes('rpRecRulingsSaved'), 'a successful save is confirmed on the page')

  const searchInput = nodesOf(tree).find(node => node.type === 'input' && node.props?.['aria-label'] === 'rpRecSearchPlaceholder')
  assert.ok(searchInput, 'the records content top has a cross-document search box')
  searchInput.props.onChange({ target: { value: '导出' } })
  tree = await app.react.settle(panel.component, {})
  const searchForm = nodesOf(tree).find(node => node.type === 'form' && node.props?.role === 'search')
  assert.ok(searchForm, 'the search box is a form')
  searchForm.props.onSubmit({ preventDefault: () => undefined })
  await flush()
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  const recallRequest = app.requests.find(request => request.endpoint === 'relay/recall')
  assert.ok(recallRequest && recallRequest.args.query === '导出', 'search uses relay/recall with the typed query')
  assert.ok(text.includes('rpRecSearchResults') && text.includes('rpRecSearchCount'), 'search results replace the page body')
  assert.ok(text.includes('PLAN.md:3') && text.includes('计划里提到导出') && text.includes('审计里提到导出'), 'hits show their source file, line and text')
  assert.ok(text.includes('rpRecPlan') && text.includes('rpRecAudit'), 'hits name their source document')
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-hit')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  assert.ok(findButtons(tree, 'rpRecPlan')[0].props.className.includes('rp-active'), 'a search hit jumps to its source document page')
  assert.ok(text.includes('计划内容'), 'the jumped-to document is rendered')
}

/* ───────── new panel: audit timeline, filter, raw detail fold and paging ───────── */
{
  const baseAudit = [
    { at: '2026-12-23T10:00:00.000Z', kind: 'chain.started', actor: 'session-s1', detail: { maxHandoffs: 32 } },
    { at: '2026-12-23T10:01:00.000Z', kind: 'feature.passed', actor: 'session-s1', detail: { id: 'F001', coverage: 'full' } },
    { at: '2026-12-23T10:02:00.000Z', kind: 'feature-review.failed', actor: 'session-rev', detail: { id: 'F002', verdict: 'mismatch', findings: ['missing tests'] } },
    { at: '2026-12-23T10:03:00.000Z', kind: 'verify.ran', actor: 'host', detail: { features: ['F001'], runs: [1, 2] } },
    { at: '2026-12-23T10:04:00.000Z', kind: 'rulings.set', actor: 'human', detail: { text: '全绿可推' } },
  ]
  const filler = Array.from({ length: 100 }, (_, index) => ({ at: new Date(Date.UTC(2026, 11, 20, 0, index)).toISOString(), kind: 'verify.ran', actor: 'system', detail: { features: ['F001'], runs: [index] } }))
  const app = boot({ audit: [...filler, ...baseAudit] })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await openRecordsTab(app, panel)
  findButtons(tree, 'rpRecAudit')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  let text = collectText(tree).join('')
  assert.ok(app.requests.some(request => request.endpoint === 'relay/chainAudit' && request.args?.limit === 100), 'audit first loads 100 records')
  let rows = nodesOf(tree).filter(node => hasClass(node, 'rp-audit-line'))
  assert.equal(rows.length, 100, 'the audit timeline lists the records returned by chainAudit')
  assert.ok(text.includes('rpAudit_feature_review_failed') && text.includes('missing tests'), 'audit events are labelled in plain language and include their detail')
  assert.ok(text.includes('rpAudit_rulings_set') && text.includes('rpAudit_verify_ran'), 'new and common audit kinds are translated')
  assert.ok(text.includes('feature-review.failed') && text.includes('rpRecAuditRawKind'), 'the raw kind stays available in the expandable detail')
  assert.ok(text.includes('rpActorHuman') && text.includes('rpActorHost'), 'actor roles are shown in plain language')
  const expandable = nodesOf(tree).filter(node => node.type === 'details' && hasClass(node, 'rp-audit-detail'))
  assert.equal(expandable.length, 100, 'every audit row has its raw detail folded')

  findButtons(tree, 'rpRecAuditKey')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  rows = nodesOf(tree).filter(node => hasClass(node, 'rp-audit-line'))
  assert.equal(rows.length, 3, 'the key filter keeps only key events')
  assert.ok(rows.every(row => row.props.className.includes('is-key')), 'filtered key rows are marked')
  findButtons(tree, 'rpRecAuditIssues')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  rows = nodesOf(tree).filter(node => hasClass(node, 'rp-audit-line'))
  assert.equal(rows.length, 1, 'the issues filter keeps failed events')
  assert.ok(rows[0].props.className.includes('is-error'), 'failed events are marked as errors')
  findButtons(tree, 'rpRecAuditAll')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-audit-line')).length, 100, 'the all filter restores every loaded record')

  const more = nodesOf(tree).find(node => node.type === 'button' && collectText(node).some(part => part.includes('rpRecAuditLoadMore')))
  assert.ok(more, 'more audit records can be loaded')
  more.props.onClick()
  await flush()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  assert.ok(app.requests.some(request => request.endpoint === 'relay/chainAudit' && request.args?.limit === 200), 'load more asks chainAudit for a larger window')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-audit-line')).length, 105, 'load more appends the older records')
  text = collectText(tree).join('')
  assert.ok(text.includes('rpRecAuditNoMore'), 'the footer says when the oldest record is reached')
}

/* ───────── new panel: session track includes reviewers, context, compactions, retire reason and goal phase ───────── */
{
  const sessions = [
    { sessionId: 'session-1', role: 'head', loaded: true, running: false, pressureRatio: 0.42, peakRatio: 0.61, compactions: 2, retiredAt: null, joinedAt: '2026-12-23T01:00:00.000Z', goal: { phase: 'active', roundsStarted: 3, maxGoalRounds: 10 } },
    { sessionId: 'session-worker-2', role: 'worker', parentSessionId: 'session-1', loaded: true, running: true, pressureRatio: 0.55, peakRatio: 0.7, compactions: 0, retiredAt: null, goal: { phase: 'paused', roundsStarted: 1, maxGoalRounds: 5 } },
    { sessionId: 'session-reviewer-3', role: 'reviewer', loaded: false, running: false, pressureRatio: 0, peakRatio: 0.35, compactions: 1, retiredAt: '2026-12-23T02:00:00.000Z', retireReason: 'manual', goal: null },
  ]
  const detail = {
    chain: { chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', currentSessionId: 'session-1', handoffCount: 1 },
    features: [], commands: [], sessions, handoff: null, truthDir: 'D:/demo/.relay/chain-1', head: { goal: null },
  }
  const app = boot({ detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await openRecordsTab(app, panel)
  findButtons(tree, 'rpRecSessions')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree).join('')
  assert.ok(findButtons(tree, 'rpRecSessions')[0].props.className.includes('rp-active'), 'session track is its own active page')
  const cards = nodesOf(tree).filter(node => hasClass(node, 'rp-session-card'))
  assert.equal(cards.length, 3, 'the session track lists every leg, worker and reviewer')
  assert.ok(text.includes('role_head') && text.includes('role_worker') && text.includes('role_reviewer'), 'each session shows its role')
  assert.ok(text.includes('state_running') && text.includes('state_idle') && text.includes('state_unloaded') && text.includes('state_retired'), 'each session shows its live state')
  const values = nodesOf(tree).filter(node => hasClass(node, 'rp-session-stat-v')).map(node => collectText(node).join(''))
  for (const expected of ['42%', '61%', '55%', '70%', '35%', 'goal_active', 'goal_paused', 'rpGoalNone', 'reason_manual', '2', '1', '0']) {
    assert.ok(values.some(value => value.includes(expected)), `session stat values include ${expected}`)
  }
  const firstStats = nodesOf(cards[0]).filter(node => hasClass(node, 'rp-session-stat-v')).map(node => collectText(node.children).join(''))
  assert.equal(firstStats[3], '2', 'compaction count is shown as a number on its own')
  assert.ok(firstStats[4].includes('durHour') && !firstStats[4].includes('·'), 'session lifetime is shown in its own stat, not appended to compactions')
  const openButtons = nodesOf(tree).filter(node => node.type === 'button' && hasClass(node, 'rp-session-open'))
  assert.equal(openButtons.length, 3, 'every session offers an open action')
  openButtons[0].props.onClick()
  assert.equal(app.env.opened, 'session-1', 'opening a session calls the workspace opener')
}

/* ───────── new panel: default landing, update placement, feature attention filter and inline accept ───────── */
{
  const chain = {
    chainId: 'chain-idle', status: 'active', title: 'idle task', objective: 'ship it', cwd: 'D:/idle',
    featuresTotal: 0, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 0, currentSessionId: null, waitingOn: [], commandsPending: 0,
  }
  const detail = { chain, features: [], commands: [], sessions: [], handoff: null, truthDir: 'D:/idle/.relay/chain-idle', head: { goal: null } }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  const tree = await app.react.settle(panel.component, {})
  assert.ok(findButtons(tree, 'rpOverview')[0].props.className.includes('rp-active'), 'with nothing to handle the panel lands on the most recent active chain overview')
  assert.ok(collectText(tree).join('').includes('rpNowTitle'), 'the landed overview shows the current-progress block')
}
{
  const app = boot({ update: { available: true, currentVersion: '1.14.0', latestVersion: '9.9.9' } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  assert.ok(findButtons(tree, 'rpRailUpdate').length > 0, 'an available update is offered beside the rail version')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-update')), 'the update notice stays out of the inbox page')
  findButtons(tree, 'rpSettings')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree).join('')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-update')), 'the update notice lives at the top of settings')
  assert.ok(text.includes('updateNow') && text.includes('v1.14.0'), 'settings shows the version and update action')
}
{
  const chain = {
    chainId: 'chain-f', status: 'active', title: 'feature demo', objective: 'ship it', cwd: 'D:/f',
    featuresTotal: 4, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 1, currentSessionId: 'session-1', waitingOn: [], commandsPending: 0,
  }
  const features = [
    { id: 'F001', title: 'pending partial', passes: true, coverage: 'partial', acceptedBy: null, rest: 'later', verify: 'npm test', acceptance: ['a'] },
    { id: 'F002', title: 'text only', passes: false, verifyTextOnly: true, coverage: null, acceptance: [] },
    { id: 'F003', title: 'reviewing', passes: false, reviewPending: true, coverage: null, acceptance: [] },
    { id: 'F004', title: 'verifies failed', passes: false, attempts: { reviews: 0, verifies: 2, replans: 0 }, coverage: null, acceptance: [] },
  ]
  const detail = { chain, features, commands: [], sessions: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true }], handoff: null, truthDir: 'D:/f/.relay/chain-f', head: { goal: null } }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpFeatures')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const inline = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-finline-accept'))
  assert.ok(inline, 'a pending partial feature offers inline acceptance in its row')
  inline.props.onClick()
  await flush()
  const accept = app.requests.find(request => request.endpoint === 'relay/acceptCoverage')
  assert.ok(accept && accept.args.featureId === 'F001' && accept.args.accepted === true, 'inline accept calls acceptCoverage for the row feature')
  findButtons(tree, 'rpFilterWatch')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const rows = nodesOf(tree).filter(node => hasClass(node, 'rp-frow'))
  assert.equal(rows.length, 3, 'the watch filter includes verify-failed, reviewing and text-only features')
  const rowText = collectText(tree).join('')
  assert.ok(rowText.includes('F002') && rowText.includes('F003') && rowText.includes('F004') && !rowText.includes('pending partial'), 'watch filtering keeps the attention features only')
}
{
  const planning = {
    chains: [{
      chainId: 'chain-plan', status: 'planning', title: 'cluster demo', objective: 'ship it in parallel',
      featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
      currentSessionId: 'session-plan', mode: 'cluster', launchPending: true, sessions: 1, cwd: 'D:/demo',
    }],
  }
  const app = boot({ planning: true, chains: planning })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  await flush()
  tree = await app.react.settle(panel.component, {})
  collectText(tree)
  const cards = nodesOf(tree).filter(node => hasClass(node, 'rp-group-card'))
  assert.equal(cards.length, 2, 'the planning workspace renders one new-style group card per proposed group')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-plan-workspace')), 'the planning workspace uses the new layout')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'relay-launch-card')), 'the legacy launch card is no longer rendered by the new panel')
}

/* ───────── settings page: grouped config, inline validation, secrets, save and discard ───────── */
{
  const SECRET_FIELDS = ['notifyWebhook', 'notifyCommand', 'feishuAppSecret']
  const maskStored = config => Object.fromEntries(Object.entries(config).map(([key, value]) => [key, SECRET_FIELDS.includes(key) && typeof value === 'string' && value !== '' ? '(set)' : value]))
  const initial = maskStored({ ...DEFAULT_CONFIG, notifyWebhook: 'https://old.example.test/hook', notifyCommand: 'echo hi', feishuAppSecret: 'old-secret' })
  const app = boot({ config: initial, configEditable: true })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpSettings')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(!findButtons(tree, 'openPluginPage').length && !findButtons(tree, '插件设置').length, 'the settings page no longer jumps to the plugin settings page')
  const formNode = nodesOf(tree).find(node => typeof node.type === 'function' && node.type.name === 'RpSettingsForm')
  assert.ok(formNode, 'the settings page renders the shared config editor')
  let formTree = await app.react.settle(formNode.type, formNode.props)
  let text = collectText(formTree).join('|')
  assert.ok(text.includes('cfg_group_trigger_title') && text.includes('cfg_group_notify_title'), 'all intent groups render')
  assert.ok(text.includes('cfg_wrapupRatio_label'), 'common fields show by label')
  assert.ok(!text.includes('cfg_handoffAfterCompactions_label'), 'less common fields start collapsed under more options')
  assert.ok(text.includes('cfg_unit_minutes') && text.includes('rpSecretSet'), 'units and stored-credential state are shown without the secret value')
  assert.ok(!text.includes('old.example.test') && !text.includes('old-secret') && !text.includes('(set)'), 'stored credentials are not rendered as input values')

  // Expanding "more options" reveals the rest of the group.
  const more = nodesOf(formTree).filter(node => node.type === 'button' && hasClass(node, 'rp-sg-more'))
  assert.equal(more.length, 4, 'groups with extra fields offer more options')
  more[0].props.onClick()
  formTree = await app.react.settle(formNode.type, formNode.props)
  text = collectText(formTree).join('|')
  assert.ok(text.includes('cfg_handoffAfterCompactions_label') && text.includes('cfg_compactedRatioFloor_label'), 'expanding shows the advanced fields')

  // Editing a number keeps raw text, shows the unsaved bar and saves with the revision.
  const fieldInput = (name) => nodesOf(formTree).find(node => node.type === 'input' && node.props.id === `rp-set-field-${name}`)
  fieldInput('wrapupRatio').props.onChange({ target: { value: '0.4' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  fieldInput('wrapupRatio').props.onChange({ target: { value: '0.4.' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.equal(fieldInput('wrapupRatio').props.value, '0.4.', 'decimal input keeps the raw text while typing')
  assert.ok(collectText(formTree).join('|').includes('rpUnsavedCount'), 'the save bar reports unsaved changes')
  let saveButton = findButtons(formTree, 'rpSaveApply')[0]
  assert.ok(saveButton && saveButton.props.disabled === false, 'a valid change can be saved')
  saveButton.props.onClick()
  await flush(8)
  formTree = await app.react.settle(formNode.type, formNode.props)
  let saves = app.requests.filter(request => request.endpoint === 'relay/saveConfig')
  assert.equal(saves.length, 1, 'saving reaches the Host once')
  assert.equal(saves[0].args.revision, 'r1', 'the save carries the revision read from the Host')
  assert.equal(saves[0].args.config.wrapupRatio, 0.4, 'the parsed number is saved')
  assert.equal(saves[0].args.config.notifyWebhook, '(set)', 'an untouched stored credential stays masked and is kept')
  assert.ok(collectText(formTree).join('|').includes('saved'), 'the saved status is shown')

  // The pair constraint is explained inline and blocks saving before it reaches the Host.
  fieldInput('wrapupRatio').props.onChange({ target: { value: '0.8' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.ok(collectText(formTree).join('|').includes('ratioOrder'), 'wrap-up ratio must stay below forced handoff')
  saveButton = findButtons(formTree, 'rpSaveApply')[0]
  assert.ok(saveButton.props.disabled === true, 'an invalid ratio cannot be saved')
  findButtons(formTree, 'rpDiscardChanges')[0].props.onClick()
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.equal(fieldInput('wrapupRatio').props.value, 0.4, 'discard restores the saved value')
  assert.equal(nodesOf(formTree).filter(node => hasClass(node, 'rp-set-bar')).length, 0, 'the save bar leaves after discard')

  // A stored credential never shows its value; changing it sends the new value and keeps other secrets masked.
  const secretButtons = findButtons(formTree, 'rpSecretChange')
  assert.equal(secretButtons.length, 2, 'only stored credentials offer change')
  secretButtons[0].props.onClick()
  formTree = await app.react.settle(formNode.type, formNode.props)
  const webhook = nodesOf(formTree).find(node => node.type === 'input' && node.props.id === 'rp-set-field-notifyWebhook')
  assert.ok(webhook && webhook.props.type === 'password' && webhook.props.value === '', 'changing a stored credential starts from a blank password field')
  webhook.props.onChange({ target: { value: 'https://new.example.test/hook' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  findButtons(formTree, 'rpSaveApply')[0].props.onClick()
  await flush(8)
  formTree = await app.react.settle(formNode.type, formNode.props)
  saves = app.requests.filter(request => request.endpoint === 'relay/saveConfig')
  assert.equal(saves.length, 2)
  assert.equal(saves[1].args.config.notifyWebhook, 'https://new.example.test/hook', 'a new credential value is sent')
  assert.equal(saves[1].args.config.notifyCommand, '(set)', 'another stored credential stays masked')
  assert.equal(saves[1].args.config.feishuAppSecret, '(set)', 'another stored credential stays masked')
  assert.equal(nodesOf(formTree).find(node => node.type === 'input' && node.props.id === 'rp-set-field-notifyWebhook'), undefined, 'the editor closes after saving')

  // Clearing a stored credential sends an empty string.
  const clearButtons = findButtons(formTree, 'rpSecretClear')
  assert.equal(clearButtons.length, 2, 'stored credentials offer clear')
  clearButtons[0].props.onClick()
  formTree = await app.react.settle(formNode.type, formNode.props)
  findButtons(formTree, 'rpSaveApply')[0].props.onClick()
  await flush(8)
  formTree = await app.react.settle(formNode.type, formNode.props)
  saves = app.requests.filter(request => request.endpoint === 'relay/saveConfig')
  assert.equal(saves.length, 3)
  assert.equal(saves[2].args.config.notifyWebhook, '', 'clearing a credential sends an empty string')
  assert.equal(saves[2].args.config.notifyCommand, '(set)', 'other credentials stay set')

  // A list (verifyPassEnv) is edited as text and saved as names.
  const moreOf = key => nodesOf(formTree).filter(node => node.type === 'section').find(node => collectText(node).join('|').includes(key))
  nodesOf(moreOf('cfg_group_gates_title')).find(node => node.type === 'button' && hasClass(node, 'rp-sg-more')).props.onClick()
  formTree = await app.react.settle(formNode.type, formNode.props)
  fieldInput('verifyPassEnv').props.onChange({ target: { value: 'NPM_TOKEN, GH_TOKEN' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.equal(fieldInput('verifyPassEnv').props.value, 'NPM_TOKEN, GH_TOKEN')
  findButtons(formTree, 'rpSaveApply')[0].props.onClick()
  await flush(8)
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.deepEqual([...app.requests.filter(request => request.endpoint === 'relay/saveConfig').at(-1).args.config.verifyPassEnv], ['NPM_TOKEN', 'GH_TOKEN'])

  // Follow-up sessions require a prompt file; the rule is checked before saving.
  fieldInput('aftercareEnabled').props.onChange({ target: { checked: true } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  text = collectText(formTree).join('|')
  assert.ok(text.includes('cfgErrAftercarePrompt'), 'enabling follow-up sessions without a prompt file is explained inline')
  assert.ok(findButtons(formTree, 'rpSaveApply')[0].props.disabled === true, 'the missing prompt file blocks saving')

  // X10: settings nothing reads any more are neither shown nor written back.
  assert.ok(!text.includes('autoContinue') && !text.includes('headMode'), 'retired settings are not shown')

  assert.ok(findButtons(formTree, 'rpFeishuTest').length === 1, 'the Feishu test card stays on the page')

  // The Plugins page card shares the same editor, labels and validation.
  const card = app.registrations.find(entry => entry.options.name === 'plugins.bundle.config')
  let cardTree = await app.react.settle(card.component, { view: 'page' })
  const cardText = collectText(cardTree).join('|')
  assert.ok(cardText.includes('cfg_group_gates_title') && cardText.includes('cfg_requireCommandApproval_label'), 'the host plugin page card uses the same translated settings')
  assert.ok(cardText.includes('rpSecretSet'), 'the host card also shows stored credentials as set')
  assert.ok(nodesOf(cardTree).some(node => node.type === 'input' && node.props.id === 'relay-field-wrapupRatio'), 'the host card keeps its own field ids')
  findButtons(cardTree, 'rpSecretChange')[0].props.onClick()
  cardTree = await app.react.settle(card.component, { view: 'page' })
  const cardSecret = nodesOf(cardTree).find(node => node.type === 'input' && node.props.type === 'password')
  assert.ok(cardSecret && cardSecret.props.value === '' && String(cardSecret.props.id).startsWith('relay-field-'), 'changing a stored credential on the host card also starts blank')
  findButtons(cardTree, 'rpSecretCancel')[0].props.onClick()
  cardTree = await app.react.settle(card.component, { view: 'page' })
  assert.equal(nodesOf(cardTree).filter(node => node.type === 'input' && node.props.type === 'password').length, 0, 'cancelling closes the host card credential editor')
}

console.log('render check passed: tabs and launch dock still work; the new panel shows inbox cards, default landing, update placement, the 「做到哪了」 progress grid, feature attention filter and inline acceptance, feature drawer, acceptance gates and confirmation, recycle bin, settings (grouped config, inline validation, credentials, save and discard) and the records directory with separate markdown, rulings, audit and session pages; actions reach the Host with the right arguments')
