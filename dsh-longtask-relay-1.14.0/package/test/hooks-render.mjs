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
  const schedule = () => { store.pending = true }
  const write = (index, next) => {
    const cell = store.cells[index]
    cell.value = typeof next === 'function' ? next(cell.value) : next
    schedule()
  }
  function useState(initial) {
    const index = cursor++
    if (store.cells[index] === undefined) store.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    return [store.cells[index].value, (next) => write(index, next)]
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
  return { createElement, useState, useRef, useCallback, useEffect, settle }
}

function collectText(node, parts = []) {
  if (node === null || node === undefined || node === false) return parts
  if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return parts }
  if (Array.isArray(node)) { for (const child of node) collectText(child, parts); return parts }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      try { collectText(node.type(node.props), parts) } catch { /* child owns hooks */ }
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
      try { nodesOf(node.type(node.props), out) } catch { /* child owns hooks */ }
    }
    nodesOf(node.children, out)
  }
  return out
}

const findButtons = (tree, text) => nodesOf(tree).filter(node => node.type === 'button' && collectText(node).some(part => part.includes(text)))
const hasClass = (node, cls) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)

function boot(options = {}) {
  const react = createFakeReact()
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
  const context = {
    connection: {
      rpc: {
        call: (_route, endpoint, payload) => {
          calls.push(endpoint)
          requests.push({ endpoint, args: payload?.args })
          if (options.failSessionViewOnce && endpoint === 'relay/sessionView' && !failedOnce) { failedOnce = true; return Promise.reject(new Error('transport down')) }
          if (endpoint === 'relay/sessionView') return Promise.resolve({ ok: true, value: options.planning === true ? planningChainView : activeChainView })
          if (endpoint === 'relay/listChains') return Promise.resolve({ ok: true, value: env.chains })
          if (endpoint === 'relay/listDeleted') return Promise.resolve({ ok: true, value: env.deleted })
          if (endpoint === 'relay/chainDetail') {
            const chain = (env.chains.chains ?? []).find(item => item.chainId === payload?.args?.chainId)
            if (options.planning === true || (chain && chain.status === 'planning')) return Promise.resolve({ ok: true, value: planningDetail })
            return Promise.resolve({ ok: true, value: env.detail ?? defaultDetail })
          }
          if (endpoint === 'relay/previewCluster') return Promise.resolve({ ok: true, value: { issues: [], conflicts: [], waiting: [] } })
          if (endpoint === 'relay/chainAudit') return Promise.resolve({ ok: true, value: [] })
          if (endpoint === 'relay/chainDoc') return Promise.resolve({ ok: true, value: { text: 'doc text' } })
          if (endpoint === 'relay/getConfig') return Promise.resolve({ ok: true, value: { config: {}, revision: 'r1', editable: false } })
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
    inject: (_deps, callback) => { callback(context) },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { const plugin = factory(name => { if (name === 'react') return react; throw new Error(`unexpected require(${name})`) }); plugin.apply(context) } }, confirm: () => false },
    console, setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout, navigator: { clipboard: { writeText: () => Promise.resolve() } },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return { registrations, requests, calls, react, env }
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

  // settings hosts the existing configuration editor
  let settingsTree = await app.react.settle(panel.component, {})
  findButtons(settingsTree, 'rpSettings')[0].props.onClick()
  settingsTree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(settingsTree).some(node => typeof node.type === 'function' && node.type.name === 'PluginConfigCard'), 'the settings page embeds the configuration editor')
}

/* ───────── new panel: records tab categories ───────── */
{
  const app = boot()
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpRecords')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-records-layout')), 'the records tab renders its category layout')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-search')), 'the records tab opens on the docs category')
  findButtons(tree, 'rpRecAudit')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(findButtons(tree, 'rpRecAudit')[0].props.className.includes('rp-active'), 'the audit category becomes the active records category')
  findButtons(tree, 'rpRecSessions')[0].props.onClick()
  let sessionsTree = null
  await assert.doesNotReject(async () => { sessionsTree = await app.react.settle(panel.component, {}) }, 'the session-track category must render without throwing')
  tree = sessionsTree
  assert.ok(findButtons(tree, 'rpRecSessions')[0].props.className.includes('rp-active'), 'the session-track category becomes the active records category')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-track')), 'the session-track category lists the relay track')
  assert.ok(collectText(tree).includes('session-1'), 'the session-track category shows the chain sessions')
}

console.log('render check passed: tabs and launch dock still work; the new panel shows inbox cards, the 「做到哪了」 progress grid, feature drawer, acceptance gates and confirmation, recycle bin, settings and all records categories; actions reach the Host with the right arguments')
