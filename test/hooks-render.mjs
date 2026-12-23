/**
 * Render-level guard for the session tabs, the launch dock, and the panel.
 *
 * `client-boot.mjs` only proves the bundle registers; it never renders a
 * component. That hid a real crash: `ChildrenTab` called `usePendingDecisions`
 * after three early returns, so the second render (when `relay/sessionView`
 * finally answers) called more hooks than the first and React threw
 * "Rendered more hooks than during the previous render", blanking the
 * conversation view.
 *
 * This file runs the registered `conversation.view` and
 * `conversation.input.dock` components against a minimal React stand-in that
 * enforces the hook-count invariant across renders, drives the async load
 * effects, and then requires each surface to render with its data.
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

/**
 * Build a React stand-in that keeps hook cells across renders and fails the
 * same way React does when the hook count grows or shrinks.
 */
function createFakeReact() {
  /** Per-component hook storage, so two tabs never share a hook chain. */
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
    if (store.cells[index] === undefined) {
      store.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    }
    return [store.cells[index].value, (next) => write(index, next)]
  }

  function useRef(initial) {
    const index = cursor++
    if (store.cells[index] === undefined) store.cells[index] = { value: { current: initial } }
    return store.cells[index].value
  }

  function useCallback(fn) {
    cursor++
    return fn
  }

  function useEffect(fn, deps) {
    const index = cursor++
    const previous = store.cells[index]
    const nextDeps = Array.isArray(deps) ? deps : null
    const changed = previous === undefined
      || previous.deps === null
      || nextDeps === null
      || previous.deps.length !== nextDeps.length
      || previous.deps.some((value, position) => value !== nextDeps[position])
    store.cells[index] = { deps: nextDeps, fn }
    if (changed) effectQueue.push(fn)
  }

  const createElement = (type, props, ...children) => {
    const merged = { ...props }
    if (!('children' in merged) && children.length > 0) {
      merged.children = children.length === 1 ? children[0] : children
    }
    return { type, props: merged, children }
  }

  function render(component, props) {
    store = storeFor(component)
    cursor = 0
    effectQueue = []
    for (const cleanup of store.cleanups) cleanup()
    store.cleanups = []
    const tree = component(props)
    if (store.previousCount >= 0 && cursor > store.previousCount) {
      throw new Error(`Rendered more hooks than during the previous render (${cursor} > ${store.previousCount})`)
    }
    if (store.previousCount >= 0 && cursor < store.previousCount) {
      throw new Error(`Rendered fewer hooks than expected (${cursor} < ${store.previousCount})`)
    }
    store.previousCount = cursor
    for (const effect of effectQueue) {
      const cleanup = effect()
      if (typeof cleanup === 'function') store.cleanups.push(cleanup)
    }
    return tree
  }

  /** Render until no state change is pending, so async effects settle. */
  async function settle(component, props) {
    let tree = render(component, props)
    const target = storeFor(component)
    for (let round = 0; round < 10 && target.pending; round += 1) {
      target.pending = false
      await new Promise(resolve => setImmediate(resolve))
      tree = render(component, props)
    }
    for (const cleanup of storeFor(component).cleanups) cleanup()
    storeFor(component).cleanups = []
    return tree
  }

  return { createElement, useState, useRef, useCallback, useEffect, settle }
}

/**
 * Boot the browser bundle against a stub context and return its registered
 * components plus the RPC stub.
 * @returns {{ registrations: object[], calls: object[] }}
 */
function boot({ failSessionViewOnce = false, failList = false, initializing = false, headPlanMode = true, chains = null, onOpenSession = null, planning = false, preview = null, launchResults = [], clusterChildren = false, mainline = false, deleted = null, deletedSessionView = null, runningSession = false, pausedChain = false, gates = null, account = null, reviewers = false } = {}) {
  const react = createFakeReact()
  const registrations = []
  const calls = []
  const requests = []
  let failedOnce = false

  const activeChainView = {
    chain: { chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null },
    head: { goal: null, planMode: headPlanMode, goalHeld: false, goalPausedByRelay: false },
    self: {
      sessionId: 'session-1',
      role: 'worker',
      running: false,
      pressureRatio: 0.1,
      compactions: 0,
      planMode: true,
      goal: { phase: 'blocked', activation: 'disarmed', roundsStarted: 16, maxGoalRounds: 16, blockedCode: 'round-limit', blockedMessage: 'round cap reached' },
    },
    parent: { sessionId: 'session-parent', running: false },
    children: [],
    assignedFeatures: [{ id: 'F001', title: 'first', passes: false, evidence: null, verify: 'node test', coverage: 'full', acceptedBy: null }],
  }
  if (clusterChildren) {
    // A cluster head whose workers were launched by the previous head: the Host
    // now reports them as this session's children.
    Object.assign(activeChainView.chain, { mode: 'cluster', currentSessionId: 'session-1' })
    activeChainView.children = [{ sessionId: 'session-kid', role: 'worker', parentSessionId: 'session-old', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.1 }]
  }
  if (mainline) {
    // A mainline session: no parent, and the Host sends the mainline list
    // separately from the oldest open-feature field.
    activeChainView.parent = null
    activeChainView.mainlineFeatures = [{
      id: 'F009', title: 'inherited', passes: true, evidence: 'ran true', verify: 'true',
      coverage: 'full', acceptedBy: null, assignedSessionId: 'session-old',
    }]
  }
  const planningChain = {
    chainId: 'chain-plan', status: 'planning', title: 'cluster demo', objective: 'ship it in parallel',
    featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    currentSessionId: 'session-plan', mode: 'cluster', launchPending: true, sessions: 1,
  }
  const planningChainView = {
    chain: planningChain,
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: { sessionId: 'session-plan', role: 'initializer', running: true, pressureRatio: 0.1, compactions: 0, planMode: false, goal: null },
    parent: null,
    children: [],
    assignedFeatures: [],
  }
  const chainView = planning ? planningChainView : activeChainView

  const chainSummary = { chainId: 'chain-1', status: initializing ? 'initializing' : (runningSession || pausedChain ? 'paused' : 'active'), title: 'demo', objective: 'ship it', featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1 }
  const panelChains = chains ?? {
    chains: [{
      ...chainSummary,
      blocker: { kind: 'external', who: 'human', action: 'grant access' },
      // The same text lands in lastError; the panel must not show it twice.
      lastError: 'external blocker: grant access',
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, peakRatio: 0.4, pressureRatio: 0.23 }],
      head: { goal: { phase: 'active', activation: 'armed', roundsStarted: 3, maxGoalRounds: 10, blockedCode: null, blockedMessage: null }, planMode: true, goalHeld: false, goalPausedByRelay: false },
    }],
  }
  const panelDetail = {
    chain: chainSummary,
    head: {
      goal: { phase: 'active', activation: 'disarmed', roundsStarted: 3, maxGoalRounds: 10, blockedCode: null, blockedMessage: null },
      planMode: true,
      goalHeld: true,
      goalPausedByRelay: false,
    },
    features: [],
    truthDir: 'D:/demo/.relay/chain-1',
    sessions: [{ sessionId: 'session-1', role: 'initializer', running: runningSession, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
    handoff: null,
  }
  if (gates !== null) {
    // The gate cards read the chain summary and the detail; both carry the same state.
    panelDetail.chain = { ...chainSummary, ...gates.chain }
    Object.assign(panelDetail, gates.detail)
    panelChains.chains[0] = { ...panelChains.chains[0], blocker: null, lastError: null, ...gates.chain, ...(gates.list ?? {}) }
    Object.assign(chainView.chain, gates.chain)
  }
  if (reviewers) {
    // A handoff leg plus two reviewer sessions (parent-less by construction) and one worker child.
    panelDetail.sessions = [
      { sessionId: 'session-old', role: 'initializer', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.4, parentSessionId: null, retiredAt: '2026-12-19T01:00:00.000Z', retireReason: 'checkpoint', index: 0 },
      { sessionId: 'session-new', role: 'worker', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.5, parentSessionId: null, index: 1 },
      { sessionId: 'session-rev-1', role: 'reviewer', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.2, parentSessionId: null, index: 2 },
      { sessionId: 'session-rev-2', role: 'reviewer', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.2, parentSessionId: null, index: 3 },
      { sessionId: 'session-kid', role: 'worker', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.2, parentSessionId: 'session-old', index: 4 },
    ]
    panelDetail.chain = { ...panelDetail.chain, currentSessionId: 'session-new', handoffCount: 1, maxHandoffs: 32, sessions: 5 }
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
      proposedAt: '2026-11-23T00:00:00.000Z',
      proposedBy: 'session-plan',
      note: 'two groups',
      conflicts: [],
      groups: [
        { id: 'G1', title: 'Go API', features: ['F001', 'F002'], isolation: 'shared', reason: 'same router' },
        { id: 'G2', title: 'Linux', features: ['F003'], isolation: 'shared', reason: 'separate files' },
      ],
    },
  }

  const context = {
    connection: {
      rpc: {
        call: (_route, endpoint, options) => {
          calls.push(endpoint)
          requests.push({ endpoint, args: options?.args })
          if (endpoint === 'relay/sessionView') {
            if (failSessionViewOnce && !failedOnce) {
              failedOnce = true
              return Promise.reject(new Error('transport down'))
            }
            if (deletedSessionView !== null) {
              return Promise.resolve({ ok: true, value: { chain: null, deleted: deletedSessionView } })
            }
            return Promise.resolve({ ok: true, value: chainView })
          }
          if (endpoint === 'relay/listChains') {
            if (failList) return Promise.reject(new Error('transport down'))
            return Promise.resolve({ ok: true, value: panelChains })
          }
          if (endpoint === 'relay/listDeleted') return Promise.resolve({ ok: true, value: deleted ?? { chains: [] } })
          if (endpoint === 'relay/deleteChain') {
            return Promise.resolve({ ok: true, value: { chainId: 'chain-1', status: 'paused', title: 'demo', sessions: ['session-1'], deletedAt: '2026-11-23T11:11:55.928Z' } })
          }
          if (endpoint === 'relay/restoreChain') return Promise.resolve({ ok: true, value: { chainId: 'chain-1', status: 'paused', title: 'demo', sessions: ['session-1'] } })
          if (endpoint === 'relay/purgeChain') return Promise.resolve({ ok: true, value: { chainId: 'chain-1', purged: true, title: 'demo' } })
          if (endpoint === 'relay/chainDetail') return Promise.resolve({ ok: true, value: planning ? planningDetail : panelDetail })
          if (endpoint === 'relay/previewCluster') return Promise.resolve({ ok: true, value: preview ?? { issues: [], conflicts: [], waiting: [] } })
          if (endpoint === 'relay/launchCluster') return Promise.resolve({ ok: true, value: { chainId: 'chain-plan', status: 'active', results: launchResults } })
          if (endpoint === 'relay/chainAudit') return Promise.resolve({ ok: true, value: [] })
          return Promise.resolve({ ok: true, value: {} })
        },
      },
    },
    slots: {
      inject: (_owner, factory) => factory(),
      register: (registration, component) => {
        registrations.push({ options: registration, component })
        return () => undefined
      },
    },
    locale: {
      register: () => undefined,
      bind: () => (key) => key,
    },
    layout: { selectPanel: () => undefined },
    uiWorkspace: { openSession: (sessionId) => { if (onOpenSession !== null) onOpenSession(sessionId) } },
    remote: account !== null ? { account } : undefined,
    accountUi: {
      clientMetadata: (locale) => ({ version: '0.3.0-rc.4', locale, timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }),
    },
    inject: (_deps, callback) => { callback(context) },
    effect: (fn) => { const cleanup = fn(); return typeof cleanup === 'function' ? cleanup : () => undefined },
    get: (name) => (name === 'remote.account' && account !== null ? account : undefined),
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          const plugin = factory(name => {
            if (name === 'react') return react
            throw new Error(`unexpected require(${name})`)
          })
          plugin.apply(context)
        },
      },
      confirm: () => false,
    },
    console,
    setInterval: () => 1,
    clearInterval: () => undefined,
    setTimeout,
    clearTimeout,
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
  }

  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return { registrations, calls, requests, react }
}

const { registrations, calls, react } = boot()
const tabs = registrations.filter(entry => entry.options.name === 'conversation.view')
assert.equal(tabs.length, 2, 'expected the two session tabs')

for (const tab of tabs) {
  const label = tab.options.id
  await assert.doesNotReject(
    () => react.settle(tab.component, { sessionId: 'session-1' }),
    `the "${label}" tab must keep its hook order while its data loads`,
  )
  assert.ok(calls.includes('relay/sessionView'), `the "${label}" tab must request relay/sessionView`)
}

// A cluster head must explain that the downstream workers include the ones a
// previous head launched; otherwise the inherited sessions look unexplained.
const clusterChildrenBoot = boot({ clusterChildren: true })
const clusterChildrenTab = clusterChildrenBoot.registrations.find(entry => entry.options.id === 'relay-children')
const clusterChildrenText = collectText(await clusterChildrenBoot.react.settle(clusterChildrenTab.component, { sessionId: 'session-1' }))
assert.ok(clusterChildrenText.includes('childrenClusterNote'), 'a cluster head must explain the inherited workers')

// A mainline session lists the Host's mainlineFeatures, which include features a
// retired mainline leg still owns; the old openFeatures field does not.
const mainlineBoot = boot({ mainline: true })
const mainlineTab = mainlineBoot.registrations.find(entry => entry.options.id === 'relay-tasks')
const mainlineText = collectText(await mainlineBoot.react.settle(mainlineTab.component, { sessionId: 'session-1' }))
assert.ok(mainlineText.includes('F009'), 'the mainline tab must use view.mainlineFeatures')
assert.ok(mainlineText.includes('inherited'))

// The cluster launch dock: only the chain head that is still planning gets it,
// and confirming it launches the plan on record without opening the panel.
const planningBoot = boot({ planning: true })
const launchDock = planningBoot.registrations.find(entry => entry.options.name === 'conversation.input.dock')
assert.ok(launchDock, 'the launch dock must be registered in conversation.input.dock')
const dockTree = await planningBoot.react.settle(launchDock.component, { sessionId: 'session-plan' })
const dockText = collectText(dockTree)
assert.ok(dockText.includes('launchDockTitle'), 'the planning head must see the launch dock')
assert.ok(dockText.some(text => text.includes('launchGo')), 'the dock must offer the start action')
assert.ok(
  planningBoot.calls.includes('relay/chainDetail') && planningBoot.calls.includes('relay/previewCluster'),
  'the dock must ask the Host for the plan and its refusals',
)
const startButton = nodesOf(dockTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta'))
assert.ok(startButton, 'the start action must be a primary button')
startButton.props.onClick()
const armedTree = await planningBoot.react.settle(launchDock.component, { sessionId: 'session-plan' })
assert.ok(collectText(armedTree).includes('launchConfirm'), 'the first click must arm a confirmation')
const confirmButton = nodesOf(armedTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta'))
assert.ok(confirmButton, 'the armed state must keep a primary confirm button')
confirmButton.props.onClick()
await new Promise(resolve => setImmediate(resolve))
assert.ok(planningBoot.calls.includes('relay/launchCluster'), 'confirming the dock must launch the plan')

// A finished launch reports what happened and stops offering the action; the
// session view can keep calling the chain planning for a few seconds after the
// Host has already moved it to active.
const doneTree = await planningBoot.react.settle(launchDock.component, { sessionId: 'session-plan' })
const doneText = collectText(doneTree)
assert.ok(doneText.some(text => text.includes('launchDone')), 'a finished launch must report its outcome')
assert.ok(
  !nodesOf(doneTree).some(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta')),
  'a finished launch must not offer the start action again',
)

// A partial launch resolve is not a full success: the dock names the groups the
// Host could not open, so the human does not have to find the chain error later.
const partialBoot = boot({
  planning: true,
  launchResults: [
    { id: 'G1', launched: true, sessionId: 'session-g1' },
    { id: 'G2', launched: false, reason: 'the session could not be opened' },
    { id: 'G3', launched: false, waiting: true, waitsFor: ['F001'] },
  ],
})
const partialDock = partialBoot.registrations.find(entry => entry.options.name === 'conversation.input.dock')
await partialBoot.react.settle(partialDock.component, { sessionId: 'session-plan' })
const partialTree = await partialBoot.react.settle(partialDock.component, { sessionId: 'session-plan' })
const partialStart = nodesOf(partialTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta'))
assert.ok(partialStart, 'the partial launch boot starts from an enabled dock')
partialStart.props.onClick()
const partialArmed = await partialBoot.react.settle(partialDock.component, { sessionId: 'session-plan' })
const partialConfirm = nodesOf(partialArmed).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta'))
partialConfirm.props.onClick()
await new Promise(resolve => setImmediate(resolve))
const partialDoneTree = await partialBoot.react.settle(partialDock.component, { sessionId: 'session-plan' })
const partialDoneText = collectText(partialDoneTree)
assert.ok(partialDoneText.some(text => text.includes('launchDone')), 'a partial launch still reports how many sessions opened')
assert.ok(partialDoneText.includes('launchFailedGroups'), 'a partial launch must name the groups that did not open')
assert.ok(partialDoneText.some(text => text.includes('the session could not be opened')), 'a partial launch keeps the Host reason')
assert.ok(partialDoneText.includes('launchWaitingTitle'), 'a waiting group must be named, not folded into a failure')

// A refusal disables the start action and says why; it never offers a launch that
// the Host would reject.
const blockedBoot = boot({ planning: true, preview: { issues: [{ code: 'blocker', action: 'clear it' }], conflicts: [], waiting: [] } })
const blockedDock = blockedBoot.registrations.find(entry => entry.options.name === 'conversation.input.dock')
const blockedTree = await blockedBoot.react.settle(blockedDock.component, { sessionId: 'session-plan' })
assert.ok(collectText(blockedTree).some(text => text.includes('issueBlocker')), 'a refused launch must name the reason')
const blockedStart = nodesOf(blockedTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta'))
assert.ok(blockedStart, 'the dock keeps its start button while refused')
assert.equal(blockedStart.props.disabled, true, 'a refused launch must not be clickable')

// An active chain, and a worker session of a planning chain, get no dock.
const idleBoot = boot()
const idleDock = idleBoot.registrations.find(entry => entry.options.name === 'conversation.input.dock')
const idleTree = await idleBoot.react.settle(idleDock.component, { sessionId: 'session-1' })
assert.equal(idleTree, null, 'an active chain must not show the launch dock')
const workerTree = await planningBoot.react.settle(launchDock.component, { sessionId: 'session-worker' })
assert.equal(workerTree, null, 'only the chain head gets the launch dock')

// The panel keeps the same action at the top of the launch card, not below the groups.
const planningSummary = {
  chainId: 'chain-plan', status: 'planning', title: 'cluster demo', objective: 'ship it in parallel',
  featuresTotal: 3, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
  currentSessionId: 'session-plan', mode: 'cluster', launchPending: true, sessions: 1,
  sessionsDetail: [{ sessionId: 'session-plan', role: 'initializer', running: true, loaded: true, pressureRatio: 0.1, peakRatio: 0.1 }],
  head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
}
const panelPlanning = boot({ planning: true, chains: { chains: [planningSummary] } })
const planningPanelEntry = panelPlanning.registrations.find(entry => entry.options.name === 'main')
const planningPanelTree = await panelPlanning.react.settle(planningPanelEntry.component, {})
const planningPanelText = collectText(planningPanelTree)
assert.ok(planningPanelText.includes('launchTitle'), 'a planning chain must show its launch card')
assert.ok(planningPanelText.some(text => text.includes('launchGo')), 'the launch card must show the start action')
assert.ok(
  nodesOf(planningPanelTree).some(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-cta')),
  'the launch card must render a primary start button',
)
const planningRows = nodesOf(planningPanelTree).filter(node => typeof node.props?.className === 'string' && /^relay-row( |$)/.test(node.props.className))
assert.equal(planningRows.length, 1, 'the planning chain must have a row')
const planningRowText = collectText(planningRows[0])
assert.ok(planningRowText.includes('modeCluster'), 'a planning cluster must be marked as a cluster on its row')
assert.ok(planningRowText.includes('attnLaunch'), 'a planning cluster waiting for launch must say so on its row')

/** Flatten the strings a rendered tree would show. */
function collectText(node, parts = []) {
  if (node === null || node === undefined || node === false) return parts
  if (typeof node === 'string' || typeof node === 'number') {
    parts.push(String(node))
    return parts
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, parts)
    return parts
  }
  if (typeof node === 'object') {
    // Child components render their own trees; hook-using ones are left to the
    // top-level render, so a throw here only means "not collectable".
    if (typeof node.type === 'function') {
      try {
        collectText(node.type(node.props), parts)
      } catch {
        /* the child owns hooks and is rendered by the component under test */
      }
    }
    for (const [key, value] of Object.entries(node.props ?? {})) {
      // `children` is mirrored into props by this stand-in; counting it again
      // would collect every text node twice.
      if (key === 'children') continue
      if (typeof value === 'string') parts.push(value)
    }
    collectText(node.children, parts)
  }
  return parts
}

// Plan mode must be visible on the tab: a planning session has no feature list
// and would otherwise look stuck.
const tasksTab = tabs.find(entry => entry.options.id === 'relay-tasks')
const tasksText = collectText(await react.settle(tasksTab.component, { sessionId: 'session-1' }))
assert.ok(tasksText.includes('planModeChip'), 'the tasks tab must show the plan mode chip')
// With the head quiet, only the position card (self) can still show the chip.
const selfOnly = boot({ headPlanMode: false })
const selfOnlyEntry = selfOnly.registrations.find(entry => entry.options.id === 'relay-tasks')
const selfOnlyText = collectText(await selfOnly.react.settle(selfOnlyEntry.component, { sessionId: 'session-1' }))
assert.ok(selfOnlyText.includes('planModeChip'), 'the position card must show the plan mode chip of its own session')

// A transient RPC failure must not pin the tab on its error state: the next
// poll succeeds and the tab has to render the recovered data.
for (const tab of tabs) {
  const flaky = boot({ failSessionViewOnce: true })
  const entry = flaky.registrations.find(candidate => candidate.options.id === tab.options.id)
  const failed = await flaky.react.settle(entry.component, { sessionId: 'session-a' })
  assert.ok(collectText(failed).includes('failed'), 'the first load should render the failure')
  const recovered = await flaky.react.settle(entry.component, { sessionId: 'session-b' })
  assert.ok(
    !collectText(recovered).includes('failed'),
    `the "${tab.options.id}" tab kept a stale read error after a successful load`,
  )
}

// The panel's "peak context" KPI must read the field the Host actually sends;
// it used to read a name `status()` never returned and always showed 0%.
const panel = registrations.find(entry => entry.options.name === 'main')
const panelTree = await react.settle(panel.component, {})
const panelText = collectText(panelTree)
assert.ok(panelText.includes('40%'), 'the chain card must show the peak context ratio')
assert.ok(!panelText.includes('23%'), 'the chain row must show the peak, not the current reading')
// The attention row itself is the action: a repeated text button per row made
// the text column narrow and pushed the card tall.
const attentionCard = nodesOf(panelTree).find(node => String(node.props?.className ?? '').includes('is-attn'))
assert.ok(attentionCard, 'the panel must render the attention card')
const attentionButtons = nodesOf(attentionCard).filter(node => node.type === 'button')
assert.equal(attentionButtons.length, 1, 'a blocker echoed in lastError must produce one attention row, not two')
assert.ok(String(attentionButtons[0].props?.className ?? '').includes('relay-attn-row'), 'the attention row must be the clickable control')
assert.ok(!nodesOf(attentionCard).some(node => String(node.props?.className ?? '') === 'relay-btn'), 'the attention card must not repeat a text button per row')
// The summary tiles already carry the progress; the second bar under them only
// repeated it and read like the tile border.
assert.ok(!nodesOf(panelTree).some(node => String(node.props?.className ?? '') === 'relay-progress-line'), 'the summary must not repeat the progress bar')
assert.ok(panelText.includes('planModeChip'), 'the panel must show the plan mode chip')
assert.ok(panelText.includes('goalRow'), 'the panel must show the goal row')
assert.ok(panelText.includes('goalBudget'), 'the chain detail must label the goal rounds as a chain-wide budget')
assert.ok(panelText.includes('goalHeld'), 'the chain detail must explain a held goal')
// The cap is fixed when the chain starts, so the control has to be there before
// the chain hits the limit — otherwise the only way to raise it never appears.
const raiseCapButton = nodesOf(panelTree).find(node => node.type === 'button'
  && collectText(node).some(text => text.includes('raiseHandoffLimit')))
assert.ok(raiseCapButton, 'the detail must offer raising the handoff cap before the limit is reached')
assert.equal(raiseCapButton.props.disabled, false, 'a chain below the cap ceiling can be raised')

// Reviewer sessions have no parentSessionId, so they used to land in the track's mainline:
// every feature/final review became another numbered leg even though the chain handed off once.
const reviewBoot = boot({ reviewers: true })
const reviewPanel = reviewBoot.registrations.find(entry => entry.options.name === 'main')
const reviewTree = await reviewBoot.react.settle(reviewPanel.component, {})
const reviewTrack = nodesOf(reviewTree).find(node => node.props?.className === 'relay-track')
assert.ok(reviewTrack, 'the chain detail must render the relay track')
const reviewLegs = nodesOf(reviewTrack).filter(node => node.type === 'li' && String(node.props?.className ?? '').split(' ').includes('relay-leg'))
assert.equal(reviewLegs.length, 2, 'only the initializer and the handed-off head are mainline legs; reviewers are not')
assert.ok(reviewLegs.every(node => !collectText(node).includes('role_reviewer')), 'reviewer sessions must not be rendered as mainline legs')
assert.equal(nodesOf(reviewTrack).filter(node => String(node.props?.className ?? '') === 'relay-kid-row').length, 1, 'the worker child stays under its parent leg')

// The chain / trash switch belongs to the title row. As a block of its own it
// cost a full row above the first card on every visit, which is why it moved.
const content = nodesOf(panelTree).find(node => node.props?.className === 'relay-content')
assert.ok(content, 'the panel must render its content column')
const contentBlocks = (Array.isArray(content.children) ? content.children : [content.children])
  .filter(child => child !== null && child !== undefined && child !== false)
  .map(child => (typeof child.props?.className === 'string' ? child.props.className : ''))
assert.equal(contentBlocks[0], 'relay-head', 'the header row must be the first block')
assert.ok(!contentBlocks.includes('relay-panel-tabs'), 'the chain / trash switch must not be a block of its own')
const headRow = nodesOf(panelTree).find(node => node.props?.className === 'relay-head')
const headRowText = collectText(headRow)
assert.ok(
  headRowText.includes('chains') && headRowText.includes('recentlyDeleted'),
  'the chain / trash switch must render inside the header row',
)
// The title and the switch share the left group; the right side is the version
// plus icon controls, so the row never grows a third text button.
const headMain = nodesOf(panelTree).find(node => node.props?.className === 'relay-head-main')
assert.ok(headMain, 'the title and the switch must share a left group')
assert.ok(nodesOf(headMain).some(node => node.props?.className === 'relay-panel-tabs'), 'the switch must live in that left group')
const headActions = nodesOf(panelTree).find(node => node.props?.className === 'relay-head-actions')
assert.ok(headActions, 'the header must keep a right-hand action group')
const actionButtons = nodesOf(headActions).filter(node => node.type === 'button')
assert.equal(actionButtons.length, 2, 'the header keeps exactly two actions')
for (const button of actionButtons) {
  assert.ok(String(button.props?.className ?? '').includes('relay-icon-btn'), 'a header action must be an icon control')
  assert.ok(String(button.props?.['aria-label'] ?? '').length > 0, 'an icon control needs an accessible name')
}
// A manual refresh finishes in milliseconds, so the control has to report the
// press itself: it disables and raises aria-busy until the read settles.
const refreshButton = actionButtons.find(button => button.props?.['aria-label'] === 'refresh')
assert.ok(refreshButton, 'the header must render a refresh control')
refreshButton.props.onClick()
const busyTree = await react.settle(panel.component, {})
const busyRefresh = nodesOf(busyTree).find(node => node.type === 'button' && node.props?.['aria-label'] === 'refresh')
assert.equal(busyRefresh?.props?.['aria-busy'], 'true', 'the refresh control must report that it is working')
assert.equal(busyRefresh?.props?.disabled, true, 'a running refresh must not be pressed twice')

// A failed read leaves no chains to show, but the Host never said the list is
// empty: the first-run guide must stay behind the error strip.
const listFailBoot = boot({ failList: true })
const listFailPanel = listFailBoot.registrations.find(entry => entry.options.name === 'main')
const listFailText = collectText(await listFailBoot.react.settle(listFailPanel.component, {}))
assert.ok(listFailText.some(text => text.includes('failed')), 'a failed chain read must be reported')
assert.ok(!listFailText.includes('emptyTitle'), 'a failed chain read must not show the first-run guide')

// While the selected chain's detail is still in flight, the placeholder card
// says what it waits for instead of leaving an empty card under a bare title.
const mismatchBoot = boot({ chains: { chains: [{ chainId: 'chain-x', status: 'paused', title: 'other', objective: 'x', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, sessions: 0, sessionsDetail: [] }] } })
const mismatchPanel = mismatchBoot.registrations.find(entry => entry.options.name === 'main')
const mismatchText = collectText(await mismatchBoot.react.settle(mismatchPanel.component, {}))
assert.ok(mismatchText.includes('loadingDetail'), 'the detail placeholder must say what it is waiting for')

// "Initializing" alone reads like a stuck chain: the detail has to say that the
// list is still unfrozen and what changes that.
const initBoot = boot({ initializing: true })
const initPanel = initBoot.registrations.find(entry => entry.options.name === 'main')
const initText = collectText(await initBoot.react.settle(initPanel.component, {}))
assert.ok(initText.some(text => text.includes('initializingHint')), 'an initializing chain must explain what it is waiting for')

/**
 * Every element of a rendered tree, rendering child components where possible.
 * Hook-owning components throw here and are skipped: the top-level settle has
 * already rendered them.
 */
function nodesOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, out)
    return out
  }
  if (typeof node === 'object') {
    out.push(node)
    if (typeof node.type === 'function') {
      try { nodesOf(node.type(node.props), out) } catch { /* the child owns hooks */ }
    }
    nodesOf(node.children, out)
  }
  return out
}

// Several chains can be active at once, and chain status alone cannot tell them
// apart. The row has to say which one is generating, how many sessions run in
// it, and open the conversation it lives in.
const opened = []
const twoActive = boot({
  onOpenSession: id => opened.push(id),
  chains: {
    chains: [
      {
        chainId: 'chain-a', status: 'active', title: 'alpha', objective: 'alpha', featuresTotal: 4, featuresDone: 1,
        handoffCount: 0, maxHandoffs: 32, sessions: 2, currentSessionId: 'session-alpha', mode: 'cluster',
        sessionsDetail: [
          { sessionId: 'session-alpha', role: 'initializer', running: true, loaded: true, pressureRatio: 0.1, peakRatio: 0.2 },
          { sessionId: 'session-kid', role: 'worker', parentSessionId: 'session-alpha', running: true, loaded: true, pressureRatio: 0.1, peakRatio: 0.1 },
        ],
        head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
        // A head stuck in one long command still says `running`; this is the only
        // field that tells the reader it has not written anything for a while.
        stall: { minutes: 23 },
      },
      {
        chainId: 'chain-b', status: 'active', title: 'beta', objective: 'beta', featuresTotal: 4, featuresDone: 2,
        handoffCount: 0, maxHandoffs: 32, sessions: 1, currentSessionId: 'session-beta', mode: 'relay',
        sessionsDetail: [{ sessionId: 'session-beta', role: 'initializer', running: false, loaded: true, pressureRatio: 0.05, peakRatio: 0.3 }],
        head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
        // The other chain in this workspace is building one of the same files.
        conflicts: [{ chainId: 'chain-a', title: 'alpha', paths: ['src/a'], features: { mine: ['F003'], other: ['F001'] } }],
      },
      {
        chainId: 'chain-c', status: 'active', title: 'gamma', objective: 'gamma', featuresTotal: 3, featuresDone: 0,
        handoffCount: 0, maxHandoffs: 32, sessions: 1, currentSessionId: 'session-gamma',
        sessionsDetail: [{ sessionId: 'session-gamma', role: 'initializer', running: false, loaded: true, pressureRatio: 0.02, peakRatio: 0.1 }],
        head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
        // Its turn ended while its own long command keeps running in a job.
        jobs: { running: 1, labels: ['pwsh: full rig'] },
      },
    ],
  },
})
const panelEntry = twoActive.registrations.find(entry => entry.options.name === 'main')
const twoActiveTree = await twoActive.react.settle(panelEntry.component, {})
const twoActiveText = collectText(twoActiveTree)
assert.ok(twoActiveText.includes('rowRunning'), 'a chain with a generating session must say it is running')
assert.ok(twoActiveText.includes('rowIdle'), 'a second active chain that is not generating must read as idle')
assert.ok(twoActiveText.includes('rowBusy'), 'a head whose background job still runs must not read as idle')
assert.ok(twoActiveText.includes('jobChip'), 'the row must name how many background jobs run')
assert.ok(twoActiveText.includes('rowParallel'), 'a chain with two live sessions must show the parallel count')
assert.ok(twoActiveText.includes('stallChip'), 'a running head with no progress must be called out instead of looking alive')
assert.ok(twoActiveText.includes('conflictChip'), 'a chain sharing files with another chain must say so')
const liveMarkers = nodesOf(twoActiveTree).filter(node => typeof node.props?.className === 'string' && node.props.className.includes('is-live'))
// alpha generates, gamma waits on its own job: both are live. beta is idle.
assert.equal(liveMarkers.length, 2, 'only chains with live work (a running session or a running job) get the marker')

const openButtons = nodesOf(twoActiveTree).filter(node => typeof node.props?.className === 'string' && node.props.className.includes('relay-row-open'))
assert.equal(openButtons.length, 3, 'every chain row must offer a way into its conversation')
for (const button of openButtons) button.props.onClick({ stopPropagation: () => undefined })
assert.deepEqual(opened, ['session-alpha', 'session-beta', 'session-gamma'], 'a row must open the chain head session it shows')

// The list card itself must say which shape the chain is; opening it is too late.
const rows = nodesOf(twoActiveTree).filter(node => typeof node.props?.className === 'string' && /^relay-row( |$)/.test(node.props.className))
assert.equal(rows.length, 3, 'the rail must render one row per chain')
const rowTexts = rows.map(row => collectText(row))
assert.ok(rowTexts[0].includes('modeCluster'), 'a cluster chain must be marked on its row')
assert.ok(rowTexts[1].includes('modeRelay'), 'a single-task chain must be marked on its row')

// A session whose chain was moved to the trash must say so, not look like a
// fresh session that should call relay_start again.
const deletedBoot = boot({
  deletedSessionView: {
    chainId: 'chain-gone',
    title: 'gone task',
    deletedAt: '2026-11-23T11:11:55.928Z',
    status: 'paused',
    featuresDone: 1,
    featuresTotal: 3,
  },
})
for (const tab of deletedBoot.registrations.filter(entry => entry.options.name === 'conversation.view')) {
  const deletedText = collectText(await deletedBoot.react.settle(tab.component, { sessionId: 'session-1' }))
  assert.ok(deletedText.includes('deletedChainTitle'), 'a deleted chain tab must use the tombstone title')
  assert.ok(deletedText.includes('deletedChainBody'), 'the tombstone must explain the deletion')
  assert.ok(deletedText.includes('openPanel'), 'the tombstone must offer the way to the panel')
  assert.ok(!deletedText.includes('noChainBody'), 'a deleted chain must not tell the reader to start a new chain')
}

// The panel lists deleted chains separately and can restore one.
const trash = {
  chains: [{
    chainId: 'chain-gone', title: 'gone task', objective: 'gone', status: 'paused',
    deletedAt: '2026-11-23T11:11:55.928Z', sessions: ['session-gone'], featuresDone: 1, featuresTotal: 3,
  }],
}
const trashBoot = boot({ deleted: trash })
const trashPanel = trashBoot.registrations.find(entry => entry.options.name === 'main')
let trashTree = await trashBoot.react.settle(trashPanel.component, {})
const trashText = collectText(trashTree)
assert.ok(trashText.some(text => text.includes('recentlyDeleted')), 'the panel must expose the deleted entry')
const openTrash = nodesOf(trashTree).find(node => node.type === 'button'
  && collectText(node).some(text => text.includes('recentlyDeleted')))
assert.ok(openTrash, 'the recycle-bin entry must be clickable')
openTrash.props.onClick()
trashTree = await trashBoot.react.settle(trashPanel.component, {})
const trashPageText = collectText(trashTree)
assert.ok(trashPageText.includes('restore'), 'a deleted chain needs a restore action')
assert.ok(trashPageText.includes('purge'), 'a deleted chain needs a permanent-delete action')
// The recycle bin is a card like any other: it uses the shared title component
// instead of a header block of its own, which had a different type scale.
const trashCard = nodesOf(trashTree).find(node => typeof node.props?.className === 'string'
  && node.props.className.split(' ').includes('relay-trash'))
assert.ok(trashCard, 'the recycle bin must render its card')
assert.ok(nodesOf(trashCard).some(node => node.props?.className === 'relay-card-title'), 'the recycle bin must use the shared card title')
assert.ok(!nodesOf(trashCard).some(node => node.props?.className === 'relay-trash-head'), 'the recycle bin must not carry a header layout of its own')
const restoreButton = nodesOf(trashTree).find(node => node.type === 'button' && collectText(node).includes('restore'))
assert.ok(restoreButton, 'the restore action must be clickable')
restoreButton.props.onClick()
await new Promise(resolve => setImmediate(resolve))
assert.ok(trashBoot.calls.includes('relay/restoreChain'), 'restoring must call the Host')

// The entry exists even when nothing has been deleted, so the feature is discoverable.
const emptyTrashBoot = boot()
const emptyTrashPanel = emptyTrashBoot.registrations.find(entry => entry.options.name === 'main')
let emptyTrashTree = await emptyTrashBoot.react.settle(emptyTrashPanel.component, {})
assert.ok(collectText(emptyTrashTree).some(text => text.includes('recentlyDeleted')), 'the recycle-bin entry must exist before the first delete')
const openEmptyTrash = nodesOf(emptyTrashTree).find(node => node.type === 'button'
  && collectText(node).some(text => text.includes('recentlyDeleted')))
openEmptyTrash.props.onClick()
emptyTrashTree = await emptyTrashBoot.react.settle(emptyTrashPanel.component, {})
const emptyTrashText = collectText(emptyTrashTree)
assert.ok(emptyTrashText.includes('emptyTrashTitle'), 'an empty recycle bin must explain itself')
assert.ok(emptyTrashText.includes('emptyTrashBody'), 'an empty recycle bin must explain what deletion does')

// Deleting a chain first shows what survives, then reports the move and offers undo.
const deleteBoot = boot({ pausedChain: true })
const deletePanel = deleteBoot.registrations.find(entry => entry.options.name === 'main')
let deleteTree = await deleteBoot.react.settle(deletePanel.component, {})
const deleteButton = nodesOf(deleteTree).find(node => node.type === 'button' && collectText(node).includes('delete'))
assert.ok(deleteButton, 'the chain detail must offer delete')
deleteButton.props.onClick()
deleteTree = await deleteBoot.react.settle(deletePanel.component, {})
const armedText = collectText(deleteTree)
assert.ok(armedText.includes('deleteConfirmTitle'), 'delete must open a confirmation panel')
assert.ok(armedText.includes('deleteKeepsSessions'), 'the confirmation must say the sessions survive')
assert.ok(armedText.includes('deleteTrashNote'), 'the confirmation must say it can be restored')
const confirmDelete = nodesOf(deleteTree).find(node => node.type === 'button' && String(node.props?.className ?? '').includes('is-danger'))
assert.ok(confirmDelete, 'the confirmation must have a confirm button')
confirmDelete.props.onClick()
await new Promise(resolve => setImmediate(resolve))
deleteTree = await deleteBoot.react.settle(deletePanel.component, {})
assert.ok(deleteBoot.calls.includes('relay/deleteChain'), `confirming must call the Host: ${deleteBoot.calls.join(',')}`)
const deleteNoticeText = collectText(deleteTree)
assert.ok(deleteNoticeText.includes('deletedNotice'), 'a delete must report what was moved')
assert.ok(deleteNoticeText.includes('undo'), 'a delete must offer undo')
assert.ok(deleteNoticeText.includes('viewTrash'), 'a delete must link to the recycle bin')
const undoButton = nodesOf(deleteTree).find(node => node.type === 'button' && collectText(node).includes('undo'))
undoButton.props.onClick()
await new Promise(resolve => setImmediate(resolve))
assert.ok(deleteBoot.calls.includes('relay/restoreChain'), 'undo must restore the chain')

// A running session blocks the delete before the Host has to refuse it.
const runningBoot = boot({ runningSession: true })
const runningPanel = runningBoot.registrations.find(entry => entry.options.name === 'main')
const runningTree = await runningBoot.react.settle(runningPanel.component, {})
const runningDelete = nodesOf(runningTree).find(node => node.type === 'button' && collectText(node).includes('delete'))
assert.equal(runningDelete.props.disabled, true, 'a running chain must not be deletable')
assert.equal(runningDelete.props.title, 'deleteRunning', 'the disabled delete must say why')

// The gates: a tampered truth source, commands to approve, and a delivery waiting for the human.
const gateBoot = boot({
  gates: {
    chain: {
      status: 'awaiting_acceptance',
      featuresDone: 2,
      tamper: { detectedAt: '2026-11-24T00:00:00.000Z', files: ['features.json'] },
      review: { round: 1, outcome: 'passed', summary: 'built as designed', counts: { match: 2, mismatch: 0, missing: 0, uncovered: 0 }, sessionId: 'session-review' },
    },
    list: { commandsPending: 1 },
    detail: {
      tamperDetail: { detectedAt: '2026-11-24T00:00:00.000Z', files: [{ file: 'features.json', sealed: '{"passes": false}', disk: '{"passes": true}' }] },
      commands: [
        { command: 'npm test', features: ['F001'], full: false, approved: true },
        { command: 'node e2e.mjs', features: ['F002'], full: true, approved: false },
      ],
      missingVerify: [],
      projectDefaultsPending: { file: '.relay/defaults.json', defaults: { standingRulings: 'tests green -> push', planChecks: ['node check.mjs'] } },
      sourcesView: { file: '.relay/sets/s.json', set: 's', total: 1, needsConfirm: 'start', seen: 'hash:hash', items: [{ id: 'A1', title: 'item', bar: 'bar' }], excluded: [] },
      verifyFull: 'npm run full',
      verifyProposals: [
        { id: 'F001', label: 'F001', command: 'npm run check', previous: 'npm test', drops: [], by: 'session-1', at: '' },
        { id: 'F002', label: 'F002', command: 'npm run check2', previous: 'npm test', drops: [], by: 'session-1', at: '' },
      ],
      rulings: [{ id: 'R1', summary: 'use option A', status: 'pending', userVisible: true }],
      features: [{ id: 'F001', title: 'first', passes: true, evidence: null, verify: 'npm test', coverage: 'full', acceptedBy: null, verification: { command: 'npm test', exitCode: 0, at: '2026-11-24T00:00:00.000Z', head: 'abcdef1234' } }],
      sessions: [
        { sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 },
        { sessionId: 'session-review', role: 'reviewer', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.1, retiredAt: '2026-11-24T00:00:00.000Z' },
        { sessionId: 'session-w1', role: 'worker', running: false, loaded: true, pressureRatio: 0.1, peakRatio: 0.1, blocker: { kind: 'decision', action: 'choose A or B', options: ['A', 'B'], recommend: { index: 0, why: 'faster' } } },
      ],
    },
  },
})
const gatePanel = gateBoot.registrations.find(entry => entry.options.name === 'main')
let gateTree = await gateBoot.react.settle(gatePanel.component, {})
const gateText = collectText(gateTree)
for (const key of ['tamperTitle', 'tamperSealed', 'tamperDisk', 'tamperRestore', 'tamperAdopt', 'commandsTitle', 'commandPending', 'commandApproved', 'acceptTitle', 'reviewPassed', 'acceptChain', 'rejectChain', 'attnTamper', 'attnAccept', 'attnCommands', 'attnCommandsCount', 'status_awaiting_acceptance', 'sourcesTitle', 'sourcesConfirm', 'defaultsTitle', 'defaultsApprove', 'proposalsTitle', 'verifyProposalApprove', 'verifyProposalApproveAll', 'rulingsTitle', 'rulingsConfirmAll', 'workerBlockersTitle', 'answerOption', 'recommended', 'standingTitle', 'waiverButton']) {
  assert.ok(gateText.some(text => text.includes(key)), `the gate panel must show ${key}`)
}
// One click approves every pending verify proposal with the commands the panel showed.
const approveAllProposals = nodesOf(gateTree).find(node => node.type === 'button' && collectText(node).includes('verifyProposalApproveAll'))
assert.ok(approveAllProposals, 'several verify proposals must offer one batch approval button')
approveAllProposals.props.onClick()
await new Promise(resolve => setImmediate(resolve))
const batchCall = gateBoot.requests.find(entry => entry.endpoint === 'relay/approveVerifyProposals')
assert.ok(batchCall, 'batch approval must reach the Host')
assert.equal(JSON.stringify(batchCall.args.items), JSON.stringify([
  { id: 'F001', seen: 'npm run check' },
  { id: 'F002', seen: 'npm run check2' },
]))
// A code blocker that merely points at a pending proposal is not counted twice.
const guidanceCountBoot = boot({
  gates: {
    list: {
      verifyProposalsPending: 1,
      sessionsDetail: [
        { sessionId: 'session-1', role: 'initializer', running: false, loaded: true, peakRatio: 0.4, pressureRatio: 0.2 },
        { sessionId: 'session-w1', role: 'worker', running: false, loaded: true, peakRatio: 0.2, pressureRatio: 0.1, blocker: { kind: 'external', action: '请批准 F001 的提案' }, blockerGuidance: true },
      ],
    },
  },
})
const guidancePanel = guidanceCountBoot.registrations.find(entry => entry.options.name === 'main')
const guidanceText = collectText(await guidanceCountBoot.react.settle(guidancePanel.component, {}))
assert.ok(guidanceText.some(text => text.includes('attnVerifyProposal')), 'the proposal itself stays in the attention list')
assert.ok(!guidanceText.some(text => text.includes('attnWorkerBlocker')), 'a worker blocker that only points at the proposal is deduplicated')
assert.ok(gateText.some(text => text.includes('verifiedByPlugin')), 'a feature verified by the plugin must say so')
// The command row is a chip plus the command, not the three-column feature grid: borrowing that
// grid squashed the chip into its 16px cell and wrapped the command one word per line.
const commandRow = nodesOf(gateTree).find(node => node.type === 'li' && collectText(node).includes('npm test'))
assert.equal(commandRow.props.className, 'relay-command', 'a verify command row must not use the feature grid')
assert.ok(!gateText.includes('finishChain'), 'a delivered chain must not offer finishing again')
/**
 * Fire a two-step confirm button's confirmation by its label. This stand-in keeps no
 * state for nested components, so the arming click is not replayed; what is checked
 * is that the button is a confirm button and that confirming reaches the Host.
 */
const confirmAction = async (labelKey, endpoint) => {
  const button = nodesOf(gateTree).find(node => typeof node.type === 'function' && node.type.name === 'ConfirmButton'
    && collectText(node.props.children).some(text => text.includes(labelKey)))
  assert.ok(button, `${labelKey} must be a confirm button`)
  assert.notEqual(button.props.disabled, true, `${labelKey} must be enabled`)
  button.props.onConfirm()
  await new Promise(resolve => setImmediate(resolve))
  gateTree = await gateBoot.react.settle(gatePanel.component, {})
  assert.ok(gateBoot.calls.includes(endpoint), `${labelKey} must call ${endpoint}: ${gateBoot.calls.join(',')}`)
}
await confirmAction('tamperRestore', 'relay/resolveTamper')
await confirmAction('commandsApprove', 'relay/approveCommands')
await confirmAction('acceptChain', 'relay/acceptChain')
const adoptButton = nodesOf(gateTree).find(node => node.type === 'button' && collectText(node).includes('tamperAdopt'))
assert.equal(adoptButton.props.disabled, true, 'adopting needs a reason first')
const rejectButton = nodesOf(gateTree).find(node => node.type === 'button' && collectText(node).includes('rejectChain'))
assert.equal(rejectButton.props.disabled, true, 'rejecting needs a reason first')

// DSH port additions: continuity/evidence gaps, origin documents, rest and
// review evidence, remote gate/CI gaps, and the composer status strip.
const portBoot = boot({
  gates: {
    chain: { tokens: 12345, estimatedCnyNano: 2800000000 },
    detail: {
      continuity: { revision: 2, corrections: 'keep the CLI flags', decisions: 'reuse events', risks: 'prod untested', next: 'run the tests' },
      evidenceGaps: { passed: 1, total: 1, limited: { count: 1, ids: ['F001'] }, missingEvidence: { count: 0, ids: [] }, withoutSuccessfulRun: { count: 0, ids: [] } },
      noBaselinePending: { documents: ['docs/design.md'] },
      originGapsPending: { items: [{ section: 'Pay', requirement: 'refund within 7 days' }], more: 0 },
      commands: [{ command: 'npm test', features: ['F001'], full: false, remote: true, approved: false, deferred: false, ref: 'ref-1' }],
      remoteGate: 'gh run watch',
      ciGaps: [{ workflow: 'ci.yml', job: 'test', step: 'e2e' }],
      features: [
        { id: 'F001', title: 'first', passes: true, evidence: 'ran it: exit 0', verify: 'npm test', coverage: 'partial', acceptedBy: null, rest: { what: 'real deployment', kind: 'deferred', ref: 'issue #12' }, reviewEvidence: { readScope: 'full', reran: true, unchecked: ['production deploy'] } },
      ],
    },
  },
})
const portPanel = portBoot.registrations.find(entry => entry.options.name === 'main')
const portTree = await portBoot.react.settle(portPanel.component, {})
const portText = collectText(portTree)
for (const key of ['continuityTitle', 'continuityCorrections', 'continuityNext', 'evidenceGapsTitle', 'originTitle', 'noBaselineConfirm', 'originGapsHand', 'originGapsDismiss', 'restLabel', 'reviewEvidenceLabel', 'remoteGateLabel', 'tokensLabel', 'estimatedCostLabel']) {
  assert.ok(portText.some(text => text.includes(key)), `the ported panel must show ${key}`)
}
const noBaselineButton = nodesOf(portTree).find(node => typeof node.type === 'function' && node.type.name === 'ConfirmButton'
  && collectText(node.props.children).some(text => text.includes('noBaselineConfirm')))
assert.ok(noBaselineButton, 'confirming no baseline must be an explicit confirmation')
noBaselineButton.props.onConfirm()
await new Promise(resolve => setImmediate(resolve))
assert.ok(portBoot.calls.includes('relay/confirmNoBaseline'), 'confirming no baseline must reach the Host')

const statusDock = portBoot.registrations.find(entry => entry.options.id === 'relay-status')
assert.ok(statusDock, 'the composer status strip must be registered')
const statusTree = await portBoot.react.settle(statusDock.component, { sessionId: 'session-1' })
const statusText = collectText(statusTree)
assert.ok(statusText.some(text => text.includes('statusDockOpen')), 'the status strip must offer opening the panel')
assert.ok(statusText.some(text => text.includes('tokensLabel')), 'the status strip must show token usage when present')

// Chain-level blockers: owner is null (the chain), while the words go to the
// current head session. Sending the head id as the owner breaks the engine.
const actionBoot = boot({
  gates: {
    chain: { status: 'paused', pausedBy: 'blocker', currentSessionId: 'session-1', blocker: { kind: 'external', who: 'human', action: 'grant access' } },
    detail: {},
  },
})
const actionPanel = actionBoot.registrations.find(entry => entry.options.name === 'main')
const actionTree = await actionBoot.react.settle(actionPanel.component, {})
await new Promise(resolve => setTimeout(resolve, 30))
const clearActions = nodesOf(actionTree).find(node => typeof node.type === 'function' && node.type.name === 'BlockerActions')
assert.ok(clearActions, 'the chain-level blocker actions must render')
const clearActCalls = []
const clearActionsTree = await actionBoot.react.settle(clearActions.type, {
  chainId: 'chain-1',
  sessionId: null,
  targetSessionId: 'session-1',
  blocker: { kind: 'external', who: 'human', action: 'grant access' },
  busy: false,
  onAct: async (...args) => { clearActCalls.push(args) },
})
const clearForm = nodesOf(clearActionsTree).find(node => node.type === 'form')
assert.ok(clearForm, 'a plain chain-level blocker renders the clear form')
clearForm.props.onSubmit({ preventDefault() {} })
await new Promise(resolve => setImmediate(resolve))
const clearCall = clearActCalls.find(args => args[0] === 'relay/clearBlocker')
assert.ok(clearCall, 'clearing a chain-level blocker must reach the Host')
assert.equal(clearCall[1].sessionId, undefined, 'a chain-level blocker must not name the head session as its owner')
assert.equal(clearCall[1].chainId, 'chain-1')

let wordsTree = await actionBoot.react.settle(clearActions.type, {
  chainId: 'chain-1',
  sessionId: null,
  targetSessionId: 'session-1',
  blocker: { kind: 'decision', who: 'human', action: 'authorize', userWords: 'I authorize this' },
  busy: false,
  onAct: async (...args) => { clearActCalls.push(args) },
})
const wordsInput = nodesOf(wordsTree).find(node => node.type === 'input')
assert.ok(wordsInput, 'the words form must have an input')
wordsInput.props.onChange({ target: { value: 'I authorize this' } })
wordsTree = await actionBoot.react.settle(clearActions.type, {
  chainId: 'chain-1',
  sessionId: null,
  targetSessionId: 'session-1',
  blocker: { kind: 'decision', who: 'human', action: 'authorize', userWords: 'I authorize this' },
  busy: false,
  onAct: async (...args) => { clearActCalls.push(args) },
})
const wordsForm = nodesOf(wordsTree).find(node => node.type === 'form')
wordsForm.props.onSubmit({ preventDefault() {} })
await new Promise(resolve => setImmediate(resolve))
const wordsCall = clearActCalls.find(args => args[0] === 'relay/sayToSession')
assert.ok(wordsCall, 'sending the user words must reach the Host')
assert.equal(wordsCall[1].sessionId, null, 'a chain-level userWords blocker has no worker owner')
assert.equal(wordsCall[1].target, 'session-1', 'the words go to the current head session')
assert.match(wordsCall[1].seen, /I authorize this/)

// The panel header shows the account balance (recharge + bonus wallets) and
// the selected chain's estimated cost when the Host supplies them.
let balanceRequest = null
const balanceBoot = boot({
  gates: { chain: { estimatedCnyNano: 2800000000 } },
  account: {
    async getBalance(metadata) {
      balanceRequest = metadata
      return { ok: true, value: { status: 'ready', value: [{ currency: 'CNY', balance: '178.84' }], bonusWallets: [{ currency: 'CNY', balance: '0' }] } }
    },
  },
})
const balancePanel = balanceBoot.registrations.find(entry => entry.options.name === 'main')
await balanceBoot.react.settle(balancePanel.component, {})
await new Promise(resolve => setImmediate(resolve))
const balanceTree = await balanceBoot.react.settle(balancePanel.component, {})
const balanceText = collectText(balanceTree)
assert.ok(balanceText.some(text => text.includes('balanceLabel')), 'the panel header must label the account balance')
assert.ok(balanceText.some(text => text.includes('¥178.84')), 'the panel header must show the summed CNY balance')
assert.ok(balanceText.some(text => text.includes('chainCostLabel')), 'the panel header must label the selected chain cost')
assert.ok(balanceText.some(text => text.includes('¥2.80')), 'the panel header must show the selected chain estimated cost converted to RMB')
assert.ok(balanceRequest !== null && typeof balanceRequest.timezoneOffsetSeconds === 'number', 'the balance call carries the client metadata')
const nullBalanceBoot = boot({ account: { async getBalance() { return { ok: true, value: null } } } })
const nullBalancePanel = nullBalanceBoot.registrations.find(entry => entry.options.name === 'main')
let nullBalanceTree = await nullBalanceBoot.react.settle(nullBalancePanel.component, {})
await new Promise(resolve => setImmediate(resolve))
nullBalanceTree = await nullBalanceBoot.react.settle(nullBalancePanel.component, {})
assert.ok(!collectText(nullBalanceTree).some(text => text.includes('balanceLabel')), 'a signed-out account shows no balance chip')

// The sidebar relay row shows a count bubble whenever the panel has items
// waiting for the human (here the chain's external blocker).
const badgeBoot = boot()
const badge = badgeBoot.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
assert.ok(badge, 'the sidebar trailing count must be registered')
await badgeBoot.react.settle(badge.component, { wide: true })
await new Promise(resolve => setImmediate(resolve))
const badgeTree = await badgeBoot.react.settle(badge.component, { wide: true })
const badgeText = collectText(badgeTree)
assert.ok(badgeText.includes('navAttentionAria'), 'the badge must describe the pending items for assistive technology')
assert.ok(badgeText.includes('1'), 'the badge must show the number of pending items')
const badgeQuietBoot = boot({ chains: { chains: [] } })
const badgeQuiet = badgeQuietBoot.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
await badgeQuietBoot.react.settle(badgeQuiet.component, { wide: false })
await new Promise(resolve => setImmediate(resolve))
const badgeQuietTree = await badgeQuietBoot.react.settle(badgeQuiet.component, { wide: false })
assert.deepEqual(collectText(badgeQuietTree), [], 'nothing renders when no item waits for the human')

// A partial coverage a feature review accepted is already signed off: the panel
// must not count it as waiting for the human, and "accept all" must send only
// the features the Host's acceptCoverageMany will actually accept.
const acceptanceFeatures = [
  { id: 'F001', title: 'review accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'review', acceptedAt: '2026-12-21T10:29:26.000Z' },
  { id: 'F002', title: 'human accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-21T10:00:00.000Z' },
  { id: 'F003', title: 'unstamped human', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: null },
  { id: 'F004', title: 'pending', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: null, acceptedAt: null },
]
const acceptanceBoot = boot({ gates: { chain: { coveragePartial: 2 }, detail: { features: acceptanceFeatures } } })
const acceptancePanel = acceptanceBoot.registrations.find(entry => entry.options.name === 'main')
const acceptanceTree = await acceptanceBoot.react.settle(acceptancePanel.component, {})
const featureRowNodes = nodesOf(acceptanceTree).filter(node => node.type === 'li' && /^relay-feature( |$)/.test(String(node.props?.className ?? '')))
const rowText = id => {
  const row = featureRowNodes.find(node => collectText(node).includes(id))
  assert.ok(row, `the ${id} feature row must render`)
  return collectText(row).join('|')
}
assert.ok(rowText('F001').includes('acceptedByReview'), 'a review-accepted feature shows it was accepted by review')
assert.ok(!rowText('F001').includes('acceptedByHuman'), 'a review-accepted feature is not labelled as human accepted')
assert.ok(rowText('F001').includes('acceptCoverage'), 'the human may still countersign a review-accepted feature')
assert.ok(rowText('F002').includes('acceptedByHuman'), 'a human-accepted feature shows it was accepted by human')
assert.ok(rowText('F002').includes('revokeCoverage'), 'a human-accepted feature can be revoked')
assert.ok(!rowText('F003').includes('acceptedByHuman'), 'an unstamped hand edit does not count as accepted')
assert.ok(rowText('F003').includes('acceptCoverage'), 'an unstamped hand edit must be acceptable from the panel')
const acceptAll = nodesOf(acceptanceTree).find(node => node.type === 'button' && collectText(node).some(text => text.includes('acceptAllPartial')))
assert.ok(acceptAll, 'pending partial features still offer accept-all')
acceptAll.props.onClick()
await new Promise(resolve => setImmediate(resolve))
await acceptanceBoot.react.settle(acceptancePanel.component, {})
const batchCalls = acceptanceBoot.requests.filter(request => request.endpoint === 'relay/acceptCoverageMany')
assert.equal(batchCalls.length, 1, 'accept-all must call the batch acceptance endpoint once')
assert.equal(batchCalls[0].args.chainId, 'chain-1')
assert.deepEqual(Array.from(batchCalls[0].args.featureIds), ['F003', 'F004'], 'accept-all sends only the features the Host still has to accept')
const reviewedOnlyBoot = boot({ gates: { detail: { features: [acceptanceFeatures[0]] } } })
const reviewedOnlyPanel = reviewedOnlyBoot.registrations.find(entry => entry.options.name === 'main')
const reviewedOnlyTree = await reviewedOnlyBoot.react.settle(reviewedOnlyPanel.component, {})
assert.ok(!nodesOf(reviewedOnlyTree).some(node => node.type === 'button' && collectText(node).some(text => text.includes('acceptAllPartial'))), 'a review-accepted feature alone must not offer accept-all')

// #120: reported problems on the chain page, the report form, feature failure counts, and the acceptance card.
const problemsBoot = boot({
  gates: {
    chain: { status: 'active' },
    detail: {
      problems: [
        { id: 'P1', what: 'average off by one', where: 'src/util.js average', evidence: 'n=3 returns 1', status: 'open', role: 'worker' },
        { id: 'P2', what: 'old bug', where: '', evidence: '', status: 'decided', verdict: 'not_real', reason: 'checked' },
      ],
      features: [
        { id: 'F001', title: 'first', passes: false, evidence: null, verify: 'npm test', coverage: 'full', acceptedBy: null,
          attempts: { reviews: 2, verifies: 1, replans: 1, hold: 'replan' } },
      ],
    },
  },
})
const problemsPanel = problemsBoot.registrations.find(entry => entry.options.name === 'main')
let problemsTree = await problemsBoot.react.settle(problemsPanel.component, {})
const problemsText = collectText(problemsTree)
for (const key of ['problemsTitle', 'problemsNote', 'problemOpen', 'problemDecided', 'attemptsReplan']) {
  assert.ok(problemsText.some(text => text.includes(key)), `the problems card must show ${key}`)
}
assert.ok(problemsText.some(text => text.includes('average off by one')), 'the open problem is listed with what is wrong')
assert.ok(problemsText.some(text => text.includes('reviews 2') || text.includes('attemptsReviews')), 'the feature row shows its review send-backs')
const reportInput = nodesOf(problemsTree).find(node => node.type === 'input' && node.props?.placeholder === 'reportProblemPlaceholder')
assert.ok(reportInput, 'the chain page offers a problem report input')
const reportForm = nodesOf(problemsTree).find(node => node.type === 'form' && collectText(node).includes('reportProblemButton'))
assert.ok(reportForm, 'the report form renders a submit button')
const reportButton = nodesOf(problemsTree).find(node => node.type === 'button' && collectText(node).includes('reportProblemButton'))
assert.equal(reportButton.props.disabled, true, 'an empty problem is not submitted')
reportForm.props.onSubmit({ preventDefault() {} })
await new Promise(resolve => setImmediate(resolve))
assert.equal(problemsBoot.requests.filter(request => request.endpoint === 'relay/reportProblem').length, 0, 'an empty report sends nothing')

const acceptProblemsBoot = boot({
  gates: {
    chain: { status: 'awaiting_acceptance', featuresDone: 2, review: { round: 1, outcome: 'passed', summary: 'built as designed', submittedAt: '2026-12-23T00:00:00.000Z' } },
    detail: { problems: [{ id: 'P9', what: 'still unverified', where: '', evidence: '', status: 'open', role: 'human' }] },
  },
})
const acceptProblemsTree = await acceptProblemsBoot.react.settle(acceptProblemsBoot.registrations.find(entry => entry.options.name === 'main').component, {})
const acceptProblemsText = collectText(acceptProblemsTree)
assert.ok(acceptProblemsText.some(text => text.includes('openProblemsTitle')), 'the acceptance page lists unverified problems')
assert.ok(acceptProblemsText.some(text => text.includes('P9 still unverified')), 'the unverified problem is named at acceptance')

const doneProblemsBoot = boot({
  gates: {
    chain: { status: 'done', featuresDone: 2 },
    detail: {
      problems: [{ id: 'P1', what: 'old', where: '', evidence: '', status: 'decided', verdict: 'elsewhere', ref: 'issue-1' }],
      defects: [{ id: 'D1', feature: 'F001', what: 'export loses the last row' }],
    },
  },
})
const doneProblemsTree = await doneProblemsBoot.react.settle(doneProblemsBoot.registrations.find(entry => entry.options.name === 'main').component, {})
const doneProblemsText = collectText(doneProblemsTree)
assert.ok(!nodesOf(doneProblemsTree).some(node => node.type === 'input' && node.props?.placeholder === 'reportProblemPlaceholder'), 'a finished chain has no ordinary problem report input')
assert.ok(nodesOf(doneProblemsTree).some(node => node.type === 'input' && node.props?.placeholder === 'defectPlaceholder'), 'a finished chain takes defects found after acceptance')
assert.ok(doneProblemsText.some(text => text.includes('defectsTitle')), 'the pane lists defects found after acceptance')
assert.ok(doneProblemsText.some(text => text.includes('D1 · F001 · export loses the last row')), 'the defect is shown with its number and feature')
const failedProblemsBoot = boot({ gates: { chain: { status: 'failed' }, detail: {} } })
const failedProblemsTree = await failedProblemsBoot.react.settle(failedProblemsBoot.registrations.find(entry => entry.options.name === 'main').component, {})
assert.ok(!nodesOf(failedProblemsTree).some(node => node.type === 'input' && node.props?.placeholder === 'defectPlaceholder'), 'a failed chain takes no defect')

const verifyingBoot = boot({
  gates: {
    chain: { status: 'reviewing', review: { round: 1, outcome: 'passed', summary: 'as designed' } },
    detail: { finishProgress: { done: 1, total: 3, command: 'npm test', failed: [{ features: ['F001'], exitCode: 1 }] } },
  },
})
const verifyingText = collectText(await verifyingBoot.react.settle(verifyingBoot.registrations.find(entry => entry.options.name === 'main').component, {}))
assert.ok(verifyingText.some(text => text.includes('finishVerifying')), 'the panel says it is running the final commands after the review')
assert.ok(verifyingText.some(text => text.includes('1/3')), 'the panel shows how far the final run has got')
assert.ok(verifyingText.some(text => text.includes('finishFailed')), 'the panel shows what failed so far in the final run')

console.log('session tab render check passed: hook order holds, a read error clears after recovery, the launch dock starts the plan on record, deleted chains keep their tombstone, the panel shows the peak ratio, the account balance and chain cost, the sidebar attention bubble counts pending items, the gate cards render and act, the DSH port cards/status strip render, and partial acceptance follows the Host sign-off rules')
